import { invoke } from '@tauri-apps/api/core'
import { fileUrlToLocalPath } from '@/services/local-path'
import { asUint8Array, basenameOf } from '@/services/storage/blobs-path'

type FileDropTransfer = Pick<DataTransfer, 'files' | 'types' | 'getData'>

export interface DroppedFilesSnapshot {
  files: File[]
  nativePaths: string[]
}

const URI_LIST = 'text/uri-list'
const GNOME_FILES = 'x-special/gnome-copied-files'

function transferData(transfer: FileDropTransfer, type: string) {
  // Dragover's protected data store may expose types while withholding their contents.
  try { return transfer.getData(type) } catch { return '' }
}

function listedLines(value: string) {
  return value.split(/\0|\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
}

function pathsFromFileUris(lines: string[]) {
  if (!lines.length || !lines.every((line) => /^file:\/\//i.test(line))) return null
  try {
    const paths = lines.map(fileUrlToLocalPath)
    return paths.every((path): path is string => Boolean(path)) ? paths : null
  } catch { return null }
}

/** A whole drag line that is only a filesystem path, not a sentence that mentions one. */
function isAbsoluteDroppedPath(value: string) {
  const path = value.replace(/^"(.*)"$/, '$1').trim()
  if (!path || /:\/\//.test(path) || /[<>"|?*]/.test(path)) return false
  const windows = /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path)
  const posix = path.startsWith('/') && path.length > 1
  if (!windows && !posix) return false
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? ''
  return !/\s/.test(path) || /\.[A-Za-z0-9]{1,8}$/.test(name)
}

function pathsFromAbsolute(lines: string[]) {
  const paths = lines.map((line) => line.replace(/^"(.*)"$/, '$1').trim())
  return paths.length && paths.every(isAbsoluteDroppedPath) ? paths : null
}

function pathsFromHtml(html: string) {
  if (!html || /\bdata-pm-slice\s*=/i.test(html)) return null
  const hrefs = [...html.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((match) => (match[1] || match[2] || '').replaceAll('&amp;', '&').trim())
    .filter(Boolean)
  if (!hrefs.length || hrefs.some((href) => !/^file:\/\//i.test(href))) return null
  return pathsFromFileUris(hrefs)
}

function nativePaths(transfer: FileDropTransfer): string[] {
  const groups = [GNOME_FILES, URI_LIST, 'text/plain'].flatMap((type) => {
    const lines = listedLines(transferData(transfer, type))
    if (type === GNOME_FILES && /^(copy|cut)$/i.test(lines[0] ?? '')) lines.shift()
    return lines.length ? [lines] : []
  })
  for (const lines of groups) {
    const uris = pathsFromFileUris(lines)
    if (uris?.length) return [...new Set(uris)]
  }
  for (const lines of groups) {
    const absolute = pathsFromAbsolute(lines)
    if (absolute?.length) return [...new Set(absolute)]
  }
  return [...new Set(pathsFromHtml(transferData(transfer, 'text/html')) ?? [])]
}

/** File drags are identifiable from types alone. Do not call getData for this check. */
export function externalFileDrag(transfer: FileDropTransfer | null): boolean {
  if (!transfer) return false
  const types = new Set([...transfer.types])
  return types.has('Files') || types.has(URI_LIST) || types.has(GNOME_FILES)
}

/** Capture during the drop event, before any await clears WebKit's DataTransfer contents. */
export function captureDroppedFiles(transfer: FileDropTransfer | null): DroppedFilesSnapshot | null {
  if (!transfer) return null
  const files = [...transfer.files]
  if (files.length) return { files, nativePaths: [] }
  if (/\bdata-pm-slice\s*=/i.test(transferData(transfer, 'text/html'))) return null
  const paths = nativePaths(transfer)
  // An empty Files hint is only a dragover signal. Returning it here would cancel the drop
  // before the target element can read the path or file list.
  return paths.length ? { files, nativePaths: paths } : null
}

export function isFileDrop(transfer: FileDropTransfer | null): boolean {
  if (!transfer) return false
  if (captureDroppedFiles(transfer)) return true
  if (/\bdata-pm-slice\s*=/i.test(transferData(transfer, 'text/html'))) return false
  if ([URI_LIST, GNOME_FILES, 'text/plain'].some((type) => transferData(transfer, type).trim())) return false
  if (transfer.types.includes('Files')) return true
  return [URI_LIST, GNOME_FILES].some((type) => transfer.types.includes(type) && !transferData(transfer, type).trim())
}

export interface UploadItem {
  name: string
  size: number
  file?: File
  nativePath?: string
}

function desktopRuntime() {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
}

export async function describeUploadItems(selection: File[] | DroppedFilesSnapshot): Promise<UploadItem[]> {
  const files = Array.isArray(selection) ? selection : selection.files
  if (files.length) return files.map((file) => ({ name: basenameOf(file.name) || '文件', size: file.size, file }))
  const paths = Array.isArray(selection) ? [] : selection.nativePaths
  if (!paths.length) throw new Error('拖入的文件没有可读取的数据，请点击“上传文件”重新选择。')
  if (!desktopRuntime()) throw new Error('浏览器无法从本机路径读取文件，请点击“上传文件”选择实际文件。')
  const items: UploadItem[] = []
  for (const path of paths) {
    const name = basenameOf(path)
    try {
      const stat = await invoke<{ exists: boolean; isDirectory: boolean; size: number }>('native_path_stat', { path })
      if (!stat.exists) throw new Error('文件不存在')
      if (stat.isDirectory) throw new Error('暂不支持拖入目录，请先打包为单个文件')
      items.push({ name, size: stat.size, nativePath: path })
    } catch (error) {
      throw new Error(`无法读取拖入的文件“${name}”：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return items
}

export async function resolveDroppedFiles(snapshot: DroppedFilesSnapshot): Promise<File[]> {
  if (snapshot.files.length) return snapshot.files
  if (!snapshot.nativePaths.length) throw new Error('拖入的文件没有可读取的数据，请点击“上传文件”重新选择。')
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window || '__TAURI__' in window)) {
    throw new Error('浏览器无法从本机路径读取文件，请点击“上传文件”选择实际文件。')
  }
  const files: File[] = []
  for (const path of snapshot.nativePaths) {
    const name = basenameOf(path)
    try {
      const stat = await invoke<{ exists: boolean; isDirectory: boolean; size: number }>('native_path_stat', { path })
      if (!stat.exists) throw new Error('文件不存在')
      if (stat.isDirectory) throw new Error('暂不支持拖入目录，请先打包为单个文件')
      const bytes = asUint8Array(await invoke<unknown>('read_native_file_bytes', { path }))
      files.push(new File([bytes], name, { type: 'application/octet-stream' }))
    } catch (error) {
      throw new Error(`无法读取拖入的文件“${name}”：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return files
}
