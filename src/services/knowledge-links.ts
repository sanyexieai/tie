import type { Page } from '@/types'
import { backendRequest, type BackendProfile } from './backend'
import { knowledgeScope } from './knowledge-catalog'
import { isPrivateSourceId } from './storage-identity'
import { containsDeviceValue, publicationProblem, type PublicationReceipt } from './knowledge-publication'
import { mergeBase, mergeText, sameText, type MergeBase, type TextPair } from './knowledge-merge'

interface LinkTarget { workspaceId: string; pageId: string; opId: string }
interface Link extends LinkTarget { version: 1; audience: string; base: MergeBase; paused: boolean; synced: string }
interface RemoteText extends TextPair {
  version: number; userId: string; workspaceId: string; pageId: string; audience: string; revision: string
}
export type LinkedPage = Pick<Page, 'id' | 'storageSourceId' | 'title' | 'markdown' | 'updatedAt' | 'deletedAt'>
export interface LinkRun {
  profile: BackendProfile; page: LinkedPage
  check: () => void
  request?: typeof backendRequest
  apply: (text: TextPair) => Promise<void>
}
export interface LinkReview { revision: string; local: TextPair; remote: TextPair }
export interface Resolution { review: LinkReview; value: TextPair }
export interface LinkResult { state: 'saved' | 'paused' | 'conflict' | 'review' | 'idle'; review?: LinkReview; action?: 'pull'|'push'|'merge'|'same' }
const digest = /^[a-f0-9]{64}$/
const running = new Set<string>()
function key(profile: BackendProfile, page: LinkedPage) {
  return 'tie-link-v1:' + JSON.stringify([knowledgeScope(profile), page.storageSourceId, page.id])
}
function parse(raw: string | null): Link | null {
  if (!raw) return null
  const link = JSON.parse(raw) as Link
  if (link.version !== 1 || !digest.test(link.audience) || !digest.test(link.base?.title) ||
      !digest.test(link.base.body) || !Array.isArray(link.base.lines) || link.base.lines.length > 1500 ||
      !link.base.lines.every(line => digest.test(line)) || typeof link.base.salt !== 'string' ||
      typeof link.paused !== 'boolean') throw new Error('持续同步记录异常，请核对后解除关联')
  return link
}
export function linkedCopy(profile: BackendProfile, page: LinkedPage) {
  if (!profile.accessToken || !profile.user?.id || !isPrivateSourceId(page.storageSourceId)) return null
  return parse(localStorage.getItem(key(profile, page)))
}
export function setLinkState(profile: BackendProfile, page: LinkedPage, state: 'pause' | 'resume' | 'remove') {
  const id = key(profile, page)
  if (state === 'remove') { localStorage.removeItem(id); return }
  const link = linkedCopy(profile, page)
  if (link) localStorage.setItem(id, JSON.stringify({ ...link, paused: state === 'pause' }))
}

export function linkProblem(value: TextPair) {
  return publicationProblem(value.title, value.markdown) ||
    (value.title !== value.title.trim() || /[\r\n\0]/.test(value.title) || value.markdown.includes('\0') ? '请先整理标题和正文。' : '') ||
    (containsDeviceValue(value.title + '\n' + value.markdown) ? '设备路径和地址只支持逐次确认发布。' : '')
}

function pair(value: TextPair) { return { title: value.title, markdown: value.markdown } }
function checkedRemote(remote: RemoteText, profile: BackendProfile, target: LinkTarget) {
  if (remote?.version !== 1 || remote.userId !== profile.user?.id || remote.workspaceId !== target.workspaceId ||
      remote.pageId !== target.pageId || typeof remote.title !== 'string' || typeof remote.markdown !== 'string' ||
      !digest.test(remote.audience) || !digest.test(remote.revision) || linkProblem(remote)) throw new Error('云端页面已变化或不适合持续同步')
}

async function runLink(run: LinkRun, activation?: LinkTarget, resolution?: Resolution, inspect = false): Promise<LinkResult> {
  const { profile, page, request = backendRequest } = run
  if (!profile.accessToken || !profile.user?.id || !isPrivateSourceId(page.storageSourceId) || page.deletedAt)
    throw new Error('请先确认本地原件和当前账号')
  const id = key(profile, page)
  const raw = localStorage.getItem(id)
  const link = parse(raw)
  if (activation && link) throw new Error('已有持续同步目标，请先核对并解除旧关联')
  const target = activation ?? link
  if (!target) return { state: 'idle' }
  if (link?.paused) return { state: 'paused' }
  if (!/^[\w-]{1,128}$/.test(target.workspaceId) || !/^pg_[\w-]{1,76}$/.test(target.pageId) || !/^[a-f0-9-]{36}$/.test(target.opId))
    throw new Error('无效的同步目标')
  const url = '/api/v1/workspaces/' + target.workspaceId + '/knowledge/links/' + target.opId
  const check = () => {
    run.check()
    if (raw !== localStorage.getItem(id)) throw new Error('同步设置已变化，已停止')
  }
  if (running.has(id)) throw new Error('正在核对远端版本，请稍候')
  running.add(id)
  try {
    check()
    const local = pair(page)
    const problem = linkProblem(local)
    if (problem) throw new Error(problem)
    let remote = await request<RemoteText>(profile, url, {}, false)
    check()
    checkedRemote(remote, profile, target)
    if (link && link.audience !== remote.audience) throw new Error('读者范围已变化，请暂停并重新确认发布目标')
    let value: TextPair
    if (activation) {
      if (!sameText(remote, local)) throw new Error('副本与原件不同，不能自动上传删减过的内容')
      value = local
    } else if (resolution) {
      if (remote.revision !== resolution.review.revision || !sameText(local, resolution.review.local) ||
        !sameText(remote, resolution.review.remote)) throw new Error('对照期间内容已变化，请重新核对')
      value = pair(resolution.value)
    } else {
      const merged = sameText(local, remote) ? local : await mergeText(link!.base, local, remote)
      check()
      if (!merged || inspect) return { state: !merged ? 'conflict' : 'review', review: { revision: remote.revision, local, remote: pair(remote) } }
      value = merged
    }
    const block = linkProblem(value)
    if (block) throw new Error(block)
    const push = !sameText(remote, value), pull = !sameText(local, value)
    const base = await mergeBase(value, link?.base.salt)
    check()
    if (push) {
      const audience = remote.audience
      remote = await request<RemoteText>(profile, url, { method: 'PUT', signal: AbortSignal.timeout(20000), headers: { 'If-Match': JSON.stringify(remote.revision) },
        body: JSON.stringify(pair(value)) }, false)
      check()
      checkedRemote(remote, profile, target)
      if (remote.audience !== audience || !sameText(remote, value)) throw new Error('云端回执与预期不符，请重新核对')
    }
    if (pull) await run.apply(value)
    check()
    const next: Link = { version: 1, opId: target.opId, workspaceId: target.workspaceId, pageId: target.pageId,
      audience: remote.audience, base, paused: false, synced: new Date().toISOString() }
    localStorage.setItem(id, JSON.stringify(next))
    return { state: 'saved', action: push ? (pull ? 'merge' : 'push') : pull ? 'pull' : 'same' }
  } finally { running.delete(id) }
}

export function connectPublication(run: LinkRun, workspaceId: string, receipt: PublicationReceipt) {
  if (receipt.status !== 'saved') throw new Error('尚未收到保存回执')
  return runLink(run, { workspaceId, pageId: receipt.pageId, opId: receipt.opId })
}
export function synchronizePublication(run: LinkRun, resolution?: Resolution, inspect = false) {
  return runLink(run, undefined, resolution, inspect)
}
