export const FILE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024
export const FILE_UPLOAD_EVENT = 'tie:file-upload'

export interface FileUploadJob {
  id: string
  loaded: number
  total: number
  error: string
}

const jobs = new Map<string, FileUploadJob>()

export function newUploadId() {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return `upl_${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export function uploadHref(id: string) {
  return `tie://upload/${id}`
}

export function uploadIdFromHref(href: string) {
  const match = String(href || '').match(/^tie:\/\/upload\/(upl_[0-9a-f]+)$/i)
  return match?.[1] ?? null
}

export function fileUploadJob(id: string) {
  return jobs.get(id)
}

export function uploadRanges(total: number, chunk = FILE_UPLOAD_CHUNK_BYTES) {
  if (!Number.isFinite(total) || total < 0) throw new Error('文件大小无效')
  if (total === 0) return [{ offset: 0, length: 0 }]
  const ranges: { offset: number; length: number }[] = []
  for (let offset = 0; offset < total; offset += chunk) {
    ranges.push({ offset, length: Math.min(chunk, total - offset) })
  }
  return ranges
}

function publish(job: FileUploadJob) {
  jobs.set(job.id, job)
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(FILE_UPLOAD_EVENT, { detail: job }))
}

export function startFileUpload(id: string, total: number) {
  publish({ id, loaded: 0, total, error: '' })
}

export function updateFileUpload(id: string, loaded: number, total: number) {
  const current = jobs.get(id)
  if (!current || current.error) return
  publish({ ...current, loaded, total })
}

export function failFileUpload(id: string, message: string) {
  const current = jobs.get(id) ?? { id, loaded: 0, total: 0, error: '' }
  publish({ ...current, error: message })
}

export function clearFileUpload(id: string) {
  jobs.delete(id)
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(FILE_UPLOAD_EVENT, { detail: { id } }))
}
