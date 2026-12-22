import { invoke } from '@tauri-apps/api/core'
import type { Page, StorageSource } from '@/types'
import { trackExitWrite } from '@/services/windows-exit'
import { embedImageFile, isImageFile, normalizeImageFile } from '@/services/attachments'
import type { UploadItem } from '@/services/dropped-files'
import { copyUploadedFile } from '@/services/file-copy-upload'
import { buildFileUrl } from '@/services/files'
import { buildPathUrl } from '@/services/link-runtime'
import { pageCloudSourceIds, pageSourceIds } from '@/services/page-sources'
import { protectedImageDataUrl } from '@/services/protected-images'
import { blobStoreFor } from '@/services/storage/blobs'
import { asUint8Array, assertIngestSize, basenameOf } from '@/services/storage/blobs-path'

export interface UploadedPageFile {
  title: string
  href: string
  image: boolean
}

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i

export function isUploadImage(item: UploadItem) {
  return Boolean(item.file?.type.startsWith('image/')) || IMAGE_NAME.test(item.name)
}

function asUploadItem(input: File | UploadItem): UploadItem {
  if (input instanceof File) return { name: basenameOf(input.name || '') || '文件', size: input.size, file: input }
  return input
}

async function imageFile(item: UploadItem, title: string) {
  assertIngestSize(item.size)
  let file = item.file
  if (!file) {
    if (!item.nativePath) throw new Error('没有可读取的文件数据')
    const bytes = asUint8Array(await invoke('read_native_file_bytes', { path: item.nativePath }))
    assertIngestSize(bytes.byteLength)
    file = new File([bytes], title, { type: 'application/octet-stream' })
  }
  const named = title === file.name ? file : new File([file], title, { type: file.type, lastModified: file.lastModified })
  if (!isImageFile(named)) throw new Error('不是图片文件')
  return named
}

export function uploadPageFile(...args: Parameters<typeof performUpload>) {
  return trackExitWrite(() => performUpload(...args))
}

async function performUpload(
  page: Page | null,
  sources: StorageSource[],
  input: File | UploadItem,
  privateDocument = false,
  onProgress?: (loaded: number, total: number) => void,
): Promise<UploadedPageFile> {
  const item = asUploadItem(input)
  const title = basenameOf(item.name || '') || '文件'
  if (isUploadImage(item)) {
    const normalized = normalizeImageFile(await imageFile(item, title))
    if (privateDocument) return { title, href: await protectedImageDataUrl(normalized), image: true }
    if (!page) throw new Error('请先打开一个页面')
    return { title, href: await embedImageFile(page, normalized), image: true }
  }
  if (privateDocument) throw new Error('加密页面暂不支持普通文件附件，可以上传图片')
  if (!page) throw new Error('请先打开一个页面')
  const cloudIds = pageCloudSourceIds(page)
  // 有云绑定时将副本直接上传协作源，避免正文同步后其他设备读不到文件。
  const targetIds = cloudIds.length ? cloudIds : pageSourceIds(page)
  const target = targetIds.map((id) => sources.find((source) => source.id === id)).find((source) =>
    source && !source.temporary && source.available !== false && blobStoreFor(source).ingestBytes,
  )
  if (!target) throw new Error('当前页面的存储源不支持文件上传')
  const resource = await copyUploadedFile(target, { ...item, name: title }, title, onProgress)
  return {
    title: resource.title || title,
    href: resource.storedPath ? buildPathUrl(resource.storedPath, target.id === page.storageSourceId ? undefined : target.id) : buildFileUrl(resource.id, target.id),
    image: false,
  }
}

export function pageFileMarkdown(file: UploadedPageFile): string {
  const title = file.title.replace(/[\r\n]+/g, ' ').replaceAll('&', '&amp;').replace(/[\\`*_[\]<>~]/g, '\\$&')
  return `${file.image ? '!' : ''}[${title}](${file.href})`
}
