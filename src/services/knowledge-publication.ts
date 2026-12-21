import { backendRequest, BackendRequestError, type BackendProfile } from './backend'
import { knowledgeScope } from './knowledge-catalog'
import { isEncryptedMarkdown } from './encrypted-markdown'

import { containsCredential, containsDeviceValue } from './knowledge-safety'
export { containsDeviceValue }

export function publicationProblem(title: string, markdown: string) {
  if (!title.trim() || title.length > 200 || !markdown.trim() || markdown.length > 256000) return '请填写标题和正文，正文不超过 256000 字符。'
  if (containsCredential(title + '\n' + markdown)) return '请先移除疑似凭据。'
  const heading = markdown.replace(/^\uFEFF/, '').split(/\r?\n/).find(line => line.startsWith('# '))?.slice(2).trim()
  if (heading && heading !== title.trim()) return '请让标题与正文的第一个一级标题保持一致。'
  if (isEncryptedMarkdown(markdown) || markdown.includes('-----BEGIN TIE ENCRYPTED MARKDOWN-----') || /(?:!\[|<(?:a|img|video|source|audio|iframe|script|object|embed|svg)\b|(?:tie|asset|file|content|data|blob|javascript):|(?:^|\s)(?:\.{1,2}\/)?assets\/|\]\s*[(\[]|\[\[|^\s*\[[^\]]+\]:)/im.test(markdown)) return '请先移除加密内容、链接和附件，只发布整理好的文本。'
  return ''
}
type Source = { storageSourceId: string; id: string }
function reminderKey(profile: BackendProfile, page: Source) {
  return 'tie-publish-later:' + JSON.stringify([knowledgeScope(profile), page.storageSourceId, page.id])
}
export function publicationMarked(profile: BackendProfile, page: Source) {
  return localStorage.getItem(reminderKey(profile, page)) === '1'
}
export function markForPublication(profile: BackendProfile, page: Source, mark: boolean) {
  const key = reminderKey(profile, page)
  if (mark) localStorage.setItem(key, '1')
  else localStorage.removeItem(key)
}

export function portableTag(tag: string) {
  return typeof tag === 'string' && tag.trim() === tag && /^[\p{L}\p{N}_ .@:-]{1,80}$/u.test(tag) &&
    !/^(?:op|run):/i.test(tag) && !containsCredential(tag)
}
export function privateTagValue(tag: string) {
  return /^(?:device|account):/i.test(tag) || containsDeviceValue(tag)
}

interface Publication { title: string; markdown: string; includeDeviceValues: boolean; tags?: string[] }
export interface PublicationReceipt { status: 'pending' | 'saved'; opId: string; pageId: string; updatedAt?: string }

// Keep a device-local recovery handle, never the source text, path or credentials.
export async function publishText(profile: BackendProfile, workspaceId: string, sourceId: string, input: Publication,
  check: () => void, request = backendRequest) {
  const error = publicationProblem(input.title, input.markdown)
  if (error) throw new Error(error)
  const tags = input.tags ?? []
  if (!Array.isArray(tags) || tags.length > 30 || !tags.every(portableTag)) throw new Error('请只选择可公开的普通标签，最多 30 项')
  if (!input.includeDeviceValues && (containsDeviceValue(input.title + '\n' + input.markdown) || tags.some(privateTagValue)))
    throw new Error('请先核对设备或账号信息')
  const payload = { title: input.title, markdown: input.markdown, includeDeviceValues: input.includeDeviceValues,
    ...(tags.length ? { tags: [...new Set(tags)].sort() } : {}) }
  const bytes = new TextEncoder().encode(JSON.stringify([knowledgeScope(profile), workspaceId, sourceId, payload]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const key = 'tie-publication:' + Array.from(digest, n => n.toString(16).padStart(2, '0')).join('')
  const root = '/api/v1/workspaces/' + encodeURIComponent(workspaceId) + '/knowledge/'
  const path = root + 'publications'
  check()
  const capabilities = await request<{ version: number; publications: number; workspaceId: string; userId: string }>(
    profile, root + 'capabilities', {}, false)
  check()
  if (!profile.user?.id || !profile.accessToken || capabilities?.version !== 1 || capabilities.workspaceId !== workspaceId ||
      capabilities.userId !== profile.user.id || capabilities.publications !== 1) {
    throw new Error('所选工作区未启用发布或当前账号无编辑权限，未发送正文')
  }
  const pending = localStorage.getItem(key)
  if (pending && !/^[a-f0-9-]{36}$/.test(pending)) throw new Error('原发布回执格式无效，请先核对')
  const opId = pending || crypto.randomUUID()
  const confirmed = (result: PublicationReceipt) => {
    check()
    if (result?.opId !== opId || !/^pg_[\w-]{1,76}$/.test(result.pageId) || result.status !== 'saved') throw new Error('服务器尚未确认，请稍后核对原回执')
    return result
  }
  if (pending) {
    try {
      const result = await request<PublicationReceipt>(profile, path + '/' + opId, {}, false)
      check()
      if (result.status === 'saved') return confirmed(result)
    } catch (error) {
      if (!(error instanceof BackendRequestError && error.status === 404)) throw error
    }
  }
  check()
  localStorage.setItem(key, opId)
  const result = await request<PublicationReceipt>(profile, path, {
    method: 'POST', body: JSON.stringify({ ...payload, opId }),
  }, false)
  return confirmed(result)
}
