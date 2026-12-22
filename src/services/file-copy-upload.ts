import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { backendService, parseBackendWorkspaceId } from '@/services/backend'
import { currentBackendProfile } from '@/services/backend-profile'
import type { UploadItem } from '@/services/dropped-files'
import { newUploadId, uploadRanges } from '@/services/file-upload-jobs'
import { ingestCopiedBlob, rememberUploadedCopy } from '@/services/files'
import { fileRootForSource } from '@/services/link-runtime'
import type { WorkspaceFileResource } from '@/services/storage/blobs'
import {
  asUint8Array,
  extensionOf,
  MAX_INGEST_BYTES,
  newWorkspaceFileId,
  storedOriginalName,
} from '@/services/storage/blobs-path'
import { fileMetaToJson, normalizeFileMeta } from '@/services/storage/file-meta'
import type { StorageSource } from '@/types'

function desktop() {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
}

function directObjectStore(source: StorageSource) {
  return source.id.startsWith('backend-s3:') || source.id.startsWith('s3:') || source.kind === 's3'
}

async function readRange(item: UploadItem, offset: number, length: number) {
  if (length <= 0) return new Uint8Array()
  if (item.file) return new Uint8Array(await item.file.slice(offset, offset + length).arrayBuffer())
  if (!item.nativePath || !desktop()) throw new Error('没有可读取的文件数据')
  return asUint8Array(await invoke('read_native_file_range', { path: item.nativePath, offset, length }))
}

async function fileForWholeUpload(item: UploadItem) {
  if (item.file) {
    const name = item.name || item.file.name || '文件'
    return item.file.name === name ? item.file : new File([item.file], name, { type: item.file.type, lastModified: item.file.lastModified })
  }
  if (!item.nativePath || !desktop()) throw new Error('没有可读取的文件数据')
  const bytes = asUint8Array(await invoke('read_native_file_bytes', { path: item.nativePath }))
  return new File([bytes], item.name || '文件', { type: 'application/octet-stream' })
}

async function copyToBackend(
  source: StorageSource,
  item: UploadItem,
  title: string,
  onProgress?: (loaded: number, total: number) => void,
) {
  const profile = currentBackendProfile()
  if (!profile.accessToken) throw new Error('请先连接自定义后台')
  const id = newWorkspaceFileId()
  const ext = extensionOf(item.name)
  const blobName = storedOriginalName(ext)
  const stored = `.tie/files/${id}/${blobName}`
  const workspaceId = parseBackendWorkspaceId(source.id)
  let loaded = 0
  for (const range of uploadRanges(item.size)) {
    const bytes = await readRange(item, range.offset, range.length)
    await backendService.uploadWorkspaceFileBlob(profile, workspaceId, id, blobName, bytes, {
      offset: range.offset,
      total: item.size,
    })
    loaded += bytes.byteLength
    onProgress?.(loaded, item.size)
  }
  const now = new Date().toISOString()
  const meta = normalizeFileMeta({
    id,
    title,
    kind: 'file',
    mode: 'copy',
    ext,
    mime: item.file?.type || 'application/octet-stream',
    size: item.size,
    sourcePath: item.name,
    storedPath: stored,
    createdAt: now,
    updatedAt: now,
    locator: { type: 'display', displayPath: item.name },
  }, { sourceId: source.id, now })
  return backendService.upsertWorkspaceFile(profile, workspaceId, {
    ...fileMetaToJson(meta),
    openPath: stored,
    exists: true,
  } as WorkspaceFileResource)
}

async function copyNativePath(
  source: StorageSource,
  item: UploadItem,
  title: string,
  onProgress?: (loaded: number, total: number) => void,
) {
  const root = fileRootForSource(source)
  if (!root || !item.nativePath) throw new Error('当前页面的存储源不支持文件上传')
  const uploadId = newUploadId()
  const unlisten = await listen<{ id: string; loaded: number; total: number }>('file-upload-progress', (event) => {
    if (event.payload.id !== uploadId) return
    onProgress?.(event.payload.loaded, event.payload.total)
  })
  try {
    const resource = await invoke<WorkspaceFileResource>('import_workspace_copy', {
      root,
      path: item.nativePath,
      title,
      sourceId: source.id,
      uploadId,
    })
    rememberUploadedCopy(source.id, resource)
    return resource
  } finally {
    unlisten()
  }
}

async function copyDesktopFile(
  source: StorageSource,
  item: UploadItem,
  title: string,
  onProgress?: (loaded: number, total: number) => void,
) {
  const root = fileRootForSource(source)
  if (!root || !item.file) throw new Error('当前页面的存储源不支持文件上传')
  const fileId = await invoke<string>('begin_workspace_upload', {
    root,
    ext: extensionOf(item.name),
    sourceId: source.id,
  })
  let loaded = 0
  for (const range of uploadRanges(item.size)) {
    if (!range.length) continue
    const bytes = await readRange(item, range.offset, range.length)
    await invoke('write_workspace_upload_chunk', {
      root,
      fileId,
      offset: range.offset,
      data: Array.from(bytes),
    })
    loaded += bytes.byteLength
    onProgress?.(loaded, item.size)
  }
  const resource = await invoke<WorkspaceFileResource>('finish_workspace_upload', {
    root,
    fileId,
    title,
    sourceName: item.name,
    sourceId: source.id,
  })
  rememberUploadedCopy(source.id, resource)
  return resource
}

export async function copyUploadedFile(
  source: StorageSource,
  item: UploadItem,
  title: string,
  onProgress?: (loaded: number, total: number) => void,
) {
  onProgress?.(0, item.size)
  const resource = source.id.startsWith('backend:')
    ? await copyToBackend(source, item, title, onProgress)
    : directObjectStore(source)
      ? await copyObjectStore(source, item)
      : await copyLocal(source, item, title, onProgress)
  onProgress?.(item.size, item.size)
  return resource
}

async function copyObjectStore(source: StorageSource, item: UploadItem) {
  if (item.size > MAX_INGEST_BYTES) throw new Error('直连对象存储暂不能上传超过 20 MB 的文件')
  return ingestCopiedBlob(source, await fileForWholeUpload(item))
}

async function copyLocal(
  source: StorageSource,
  item: UploadItem,
  title: string,
  onProgress?: (loaded: number, total: number) => void,
) {
  const root = fileRootForSource(source)
  if (desktop() && root && item.nativePath && !item.file) return copyNativePath(source, item, title, onProgress)
  if (desktop() && root && item.file) return copyDesktopFile(source, item, title, onProgress)
  return ingestCopiedBlob(source, await fileForWholeUpload(item))
}
