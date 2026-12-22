import crypto from 'node:crypto'
import { newId, nowIso } from './accounts.js'
import { allows, higherRole, workspaceKind } from './access.js'
import { store } from './store.js'
import { isEncryptedMarkdown } from './page-format.js'
import { getWorkspacePage, listWorkspacePages } from './workspace-pages.js'
import { resolveViewMembers } from '../../shared/view-members.js'

export const SHARE_ROLES = ['editor', 'commenter', 'reader']
const MAX_DEPTH = 256

function fail(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

function load() {
  return store.loadShares().filter((share) => share && share.rootPageId && share.workspaceId)
}

function save(shares) {
  store.saveShares(shares)
}

function readPage(workspaceId, pageId) {
  try { return getWorkspacePage(workspaceId, pageId) } catch { return null }
}

function pageTitle(workspaceId, pageId) {
  return readPage(workspaceId, pageId)?.title || '无标题'
}

function memberOf(share, userId) {
  return (share.members ?? []).find((item) => item.accountId === userId) ?? null
}

export function getShare(shareId) {
  const share = load().find((item) => item.id === shareId)
  if (!share) throw fail('分享不存在或已收回', 404)
  return share
}

export function shareForPage(ownerId, workspace, pageId) {
  if (!workspace || workspace.ownerId !== ownerId || workspaceKind(workspace) === 'team') throw fail('只能分享自己的页面', 403)
  const page = readPage(workspace.id, pageId)
  if (!page) throw fail('页面还没有同步到服务器，稍后再试', 404)
  if (page.deletedAt) throw fail('回收站里的页面不能分享')
  const shares = store.loadShares()
  const existing = shares.find((item) => item.workspaceId === workspace.id && item.rootPageId === pageId)
  if (existing) {
    if (existing.link === undefined) {
      existing.link = newLink('reader')
      save(shares)
    }
    return existing
  }
  const share = {
    id: newId('sh'), ownerId, workspaceId: workspace.id, rootPageId: pageId, createdAt: nowIso(), members: [], link: newLink('reader'),
    view: viewFor({ rootPageId: pageId }),
  }
  save([...shares, share])
  return share
}

function newLink(role) {
  return { token: crypto.randomBytes(24).toString('base64url'), role, createdAt: nowIso() }
}

function sameToken(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

export function updateShareLink(shareId, ownerId, { role, reset = false, enabled = true }) {
  return updateShare(shareId, (share) => {
    if (share.ownerId !== ownerId) throw fail('分享不存在', 404)
    if (!enabled) {
      share.link = null
      return
    }
    const nextRole = role ?? share.link?.role ?? 'reader'
    if (!SHARE_ROLES.includes(nextRole)) throw fail('权限无效')
    share.link = reset || !share.link ? newLink(nextRole) : { ...share.link, role: nextRole }
  })
}

export function shareByLinkToken(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 128) return null
  return load().find((share) => share.link?.token && sameToken(share.link.token, token)) ?? null
}

function viewFor(share) {
  const stored = share.view && typeof share.view === 'object' ? share.view : {}
  const depth = Number(stored.linkDepth)
  return {
    anchors: Array.isArray(stored.anchors) && stored.anchors.length ? stored.anchors : [share.rootPageId],
    includeSubtree: stored.includeSubtree === true,
    linkDepth: Number.isFinite(depth) ? Math.min(4, Math.max(0, Math.trunc(depth))) : 0,
    pins: Array.isArray(stored.pins) ? stored.pins : [],
    excludes: Array.isArray(stored.excludes) ? stored.excludes : [],
    excludedPages: Array.isArray(stored.excludedPages) ? stored.excludedPages : [],
    notes: stored.notes && typeof stored.notes === 'object' ? stored.notes : {},
  }
}

function workspacePages(workspaceId) {
  return listWorkspacePages(workspaceId)
}

function shareMembers(share, pages = workspacePages(share.workspaceId)) {
  return resolveViewMembers(pages, viewFor(share))
}

export function publicShareDocument(token, pageId) {
  const share = shareByLinkToken(token)
  if (!share) throw fail('分享不存在或已收回', 404)
  const pages = workspacePages(share.workspaceId)
  const members = shareMembers(share, pages)
  const root = pages.find((page) => page.id === share.rootPageId && !page.deletedAt)
  if (!root || !members.length) throw fail('分享不存在或已收回', 404)
  const visible = new Set(members.map((member) => member.id))
  if (!pageId) {
    return {
      title: root.title || '无标题',
      rootPageId: root.id,
      pages: members.map((member) => {
        const page = pages.find((item) => item.id === member.id)
        const parentId = page?.parentId && visible.has(page.parentId) ? page.parentId : null
        return { id: member.id, parentId, title: member.title || '无标题' }
      }),
    }
  }
  if (!visible.has(pageId)) throw fail('页面不存在', 404)
  const page = pages.find((item) => item.id === pageId)
  const title = page?.title || '无标题'
  if (!page || isEncryptedMarkdown(page.markdown)) return { id: pageId, title, encrypted: true }
  return { id: page.id, title, encrypted: false, markdown: page.markdown ?? '' }
}

export function shareSummary(share, userId) {
  const users = new Map(store.loadUsers().map((user) => [user.id, user]))
  const mine = share.ownerId === userId
  return {
    id: share.id,
    workspaceId: share.workspaceId,
    rootPageId: share.rootPageId,
    title: pageTitle(share.workspaceId, share.rootPageId),
    mine,
    role: mine ? 'owner' : memberOf(share, userId)?.role ?? null,
    ownerName: users.get(share.ownerId)?.name || '未命名',
    memberCount: (share.members ?? []).length,
    createdAt: share.createdAt,
  }
}

export function shareDetail(share, userId) {
  const summary = shareSummary(share, userId)
  const users = new Map(store.loadUsers().map((user) => [user.id, user]))
  const members = (share.members ?? []).filter((item) => users.has(item.accountId)).map((item) => ({
    accountId: item.accountId,
    name: users.get(item.accountId).name || '未命名',
    role: item.role,
    addedAt: item.addedAt,
    self: item.accountId === userId,
    ...(summary.mine ? { email: users.get(item.accountId).email } : {}),
  }))
  return { ...summary, view: viewFor(share), members, ...(summary.mine ? { link: share.link ? { token: share.link.token, role: share.link.role } : null } : {}) }
}

export function listSharesFor(userId) {
  return load()
    .filter((share) => share.ownerId === userId || memberOf(share, userId))
    .filter((share) => readPage(share.workspaceId, share.rootPageId))
    .map((share) => shareSummary(share, userId))
}

function updateShare(shareId, change) {
  const shares = store.loadShares()
  const share = shares.find((item) => item.id === shareId)
  if (!share) throw fail('分享不存在或已收回', 404)
  change(share)
  save(shares)
  return share
}

export function addShareMember(shareId, accountId, role) {
  if (!SHARE_ROLES.includes(role)) throw fail('权限无效')
  let added = false
  updateShare(shareId, (share) => {
    if (share.ownerId === accountId || memberOf(share, accountId)) return
    share.members = [...(share.members ?? []), { accountId, role, addedAt: nowIso() }]
    added = true
  })
  return added
}

export function setShareMemberRole(shareId, ownerId, accountId, role) {
  if (!SHARE_ROLES.includes(role)) throw fail('权限无效')
  updateShare(shareId, (share) => {
    if (share.ownerId !== ownerId) throw fail('只有页面主人可以修改权限', 403)
    if (!memberOf(share, accountId)) throw fail('成员不存在', 404)
    share.members = share.members.map((item) => item.accountId === accountId ? { ...item, role } : item)
  })
}

export function removeShareMember(shareId, actorId, accountId) {
  updateShare(shareId, (share) => {
    if (share.ownerId !== actorId && actorId !== accountId) throw fail('只有页面主人可以移除成员', 403)
    if (!memberOf(share, accountId)) throw fail('成员不存在', 404)
    share.members = share.members.filter((item) => item.accountId !== accountId)
  })
}

export function deleteShare(shareId, ownerId) {
  const shares = store.loadShares()
  const share = shares.find((item) => item.id === shareId)
  if (!share || share.ownerId !== ownerId) throw fail('分享不存在', 404)
  save(shares.filter((item) => item.id !== shareId))
}

export function deleteWorkspaceShares(workspaceId) {
  const shares = store.loadShares()
  const removed = shares.filter((item) => item.workspaceId === workspaceId).map((item) => item.id)
  if (removed.length) save(shares.filter((item) => item.workspaceId !== workspaceId))
  return removed
}

function sharesInWorkspaceFor(workspaceId, userId) {
  return load().filter((share) => share.workspaceId === workspaceId && memberOf(share, userId))
}

export function hasSharesIn(workspaceId, userId) {
  return sharesInWorkspaceFor(workspaceId, userId).length > 0
}

export function shareScopeFor(workspaceId, userId) {
  const views = []
  for (const share of sharesInWorkspaceFor(workspaceId, userId)) {
    const page = readPage(workspaceId, share.rootPageId)
    if (!page || page.deletedAt) continue
    views.push({ role: memberOf(share, userId).role, ...viewFor(share) })
  }
  return views.length ? { views } : null
}

export function updateShareView(shareId, ownerId, change) {
  return updateShare(shareId, (share) => {
    if (share.ownerId !== ownerId) throw fail('分享不存在', 404)
    const view = viewFor(share)
    if (change.includeSubtree !== undefined) view.includeSubtree = change.includeSubtree === true
    if (change.linkDepth !== undefined) {
      const depth = Number(change.linkDepth)
      if (!Number.isInteger(depth) || depth < 0 || depth > 4) throw fail('引用层数无效')
      view.linkDepth = depth
    }
    share.view = view
  })
}

export function sharedRootIds(workspaceId, userId) {
  return new Set(sharesInWorkspaceFor(workspaceId, userId).map((share) => share.rootPageId))
}

export function shareRoleFor(workspaceId, pageId, userId) {
  const shares = sharesInWorkspaceFor(workspaceId, userId)
  if (!shares.length || !pageId) return null
  const pages = workspacePages(workspaceId)
  let role = null
  for (const share of shares) {
    if (shareMembers(share, pages).some((member) => member.id === pageId)) role = higherRole(role, memberOf(share, userId).role)
  }
  return role
}

function chainIncludes(workspaceId, startPageId, targetId) {
  let current = startPageId
  const seen = new Set()
  for (let depth = 0; current && depth < MAX_DEPTH && !seen.has(current); depth += 1) {
    if (current === targetId) return true
    seen.add(current)
    current = readPage(workspaceId, current)?.parentId ?? null
  }
  return false
}

function chosenPage(share, pageId) {
  const view = viewFor(share)
  return view.anchors.includes(pageId) || view.pins.includes(pageId)
}

function visibleAfter(share, pages, pageId, parentId) {
  const next = pages.map((page) => page.id === pageId ? { ...page, parentId } : page)
  if (!next.some((page) => page.id === pageId)) next.push({ id: pageId, parentId, title: '', markdown: '', deletedAt: null, sortKey: 0 })
  return shareMembers(share, next).some((member) => member.id === pageId)
}

export function assertSharedWrite(workspaceId, userId, pageId, existing, next) {
  const shares = sharesInWorkspaceFor(workspaceId, userId).filter((share) => allows(memberOf(share, userId).role, 'editor'))
  const pages = workspacePages(workspaceId)
  const parentId = typeof next?.parentId === 'string' && next.parentId ? next.parentId : null
  if (existing) {
    if (!shares.some((share) => shareMembers(share, pages).some((member) => member.id === pageId))) throw fail('没有编辑这一页的权限', 403)
    const moved = parentId !== (existing.parentId ?? null)
    const trashed = (next?.deletedAt ?? null) !== (existing.deletedAt ?? null)
    if (shares.some((share) => chosenPage(share, pageId)) && (moved || trashed)) throw fail('分享给你的起始页面不能移动或删除', 403)
    if (!moved) return
  }
  if (!parentId || !shares.some((share) => visibleAfter(share, pages, pageId, parentId) && shareMembers(share, pages).some((member) => member.id === parentId))) {
    throw fail(existing ? '只能把页面移到有编辑权限的分享页面下面' : '只能在有编辑权限的分享页面下面新建或移入页面', 403)
  }
  if (existing && chainIncludes(workspaceId, parentId, pageId)) throw fail('不能把页面移到它自己的子页面下')
}

export function assertSharedDelete(workspaceId, userId, pageIds) {
  const shares = sharesInWorkspaceFor(workspaceId, userId)
  for (const pageId of pageIds) {
    if (shares.some((share) => chosenPage(share, pageId))) throw fail('分享给你的起始页面不能删除', 403)
    if (!allows(shareRoleFor(workspaceId, pageId, userId), 'editor')) throw fail('没有删除这一页的权限', 403)
  }
}

export function sharedPagesFor(workspaceId, userId, pages) {
  const shares = sharesInWorkspaceFor(workspaceId, userId)
  if (!shares.length) return []
  const access = new Map()
  const roots = new Set()
  for (const share of shares) {
    const role = memberOf(share, userId).role
    for (const member of shareMembers(share, pages)) {
      access.set(member.id, higherRole(access.get(member.id), role))
      if (chosenPage(share, member.id)) roots.add(member.id)
    }
  }
  return pages.filter((page) => access.has(page.id)).map((page) => ({
    ...page,
    access: access.get(page.id),
    ...(roots.has(page.id) ? { shareRoot: true } : {}),
  }))
}
