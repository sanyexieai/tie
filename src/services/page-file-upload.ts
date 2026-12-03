import type { Page, StorageSource } from '@/types'
import { embedImageFile, isImageFile, normalizeImageFile } from '@/services/attachments'
import { buildFileUrl, ingestCopiedBlob } from '@/services/files'
import { buildPathUrl } from '@/services/link-runtime'
import { pageCloudSourceIds, pageSourceIds } from '@/services/page-sources'
import { protectedImageDataUrl } from '@/services/protected-images'
import { blobStoreFor } from '@/services/storage/blobs'
import { assertIngestSize } from '@/services/storage/blobs-path'

export interface UploadedPageFile {
  title: string
  href: string
  image: boolean
}

export async function uploadPageFile(
  page: Page | null,
  sources: StorageSource[],
  file: File,
  privateDocument = false,
): Promise<UploadedPageFile> {
  assertIngestSize(file.size)
  const title = file.name || '文件'
  if (isImageFile(file)) {
    const normalized = normalizeImageFile(file)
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
  const resource = await ingestCopiedBlob(target, file)
  return {
    title: resource.title || title,
    href: resource.storedPath ? buildPathUrl(resource.storedPath, target.id) : buildFileUrl(resource.id, target.id),
    image: false,
  }
}

export function pageFileMarkdown(file: UploadedPageFile): string {
  const title = file.title.replace(/[\r\n]+/g, ' ').replaceAll('&', '&amp;').replace(/[\\`*_[\]<>~]/g, '\\$&')
  return `${file.image ? '!' : ''}[${title}](${file.href})`
}
