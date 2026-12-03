import { asUint8Array } from '@/services/storage/blobs-path'

export function downloadBytes(fileName: string, data: Uint8Array, mime = 'application/octet-stream') {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('当前环境不能下载文件')
  }
  const url = URL.createObjectURL(new Blob([asUint8Array(data)], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.click()
  URL.revokeObjectURL(url)
}
