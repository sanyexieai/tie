import crypto from 'node:crypto'
import { newId, nowIso } from './accounts.js'
import { allows, higherRole, workspaceKind } from './access.js'
import { store } from './store.js'
import { getWorkspacePage } from './workspace-pages.js'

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
  const share = { id: newId('sh'), ownerId, workspaceId: workspace.id, rootPageId: pageId, createdAt: nowIso(), members: [], link: newLink('reader') }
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
  return { ...summary, members, ...(summary.mine ? { link: share.link ? { token: share.link.token, role: share.link.role } : null } : {}) }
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
  const roots = {}
  for (const share of sharesInWorkspaceFor(workspaceId, userId)) {
    const page = readPage(workspaceId, share.rootPageId)
    if (!page || page.deletedAt) continue
    roots[share.rootPageId] = higherRole(roots[share.rootPageId], memberOf(share, userId).role)
  }
  return Object.keys(roots).length ? { roots } : null
}

export function sharedRootIds(workspaceId, userId) {
  return new Set(sharesInWorkspaceFor(workspaceId, userId).map((share) => share.rootPageId))
}

export function shareRoleForChain(workspaceId, startPageId, userId) {
  const shares = sharesInWorkspaceFor(workspaceId, userId)
  if (!shares.length || !startPageId) return null
  const byRoot = new Map()
  for (const share of shares) byRoot.set(share.rootPageId, higherRole(byRoot.get(share.rootPageId), memberOf(share, userId).role))
  let role = null
  let current = startPageId
  const seen = new Set()
  for (let depth = 0; current && depth < MAX_DEPTH && !seen.has(current); depth += 1) {
    seen.add(current)
    const page = readPage(workspaceId, current)
    if (!page) break
    if (byRoot.has(current)) {
      if (page.deletedAt) return role
      role = higherRole(role, byRoot.get(current))
    }
    current = page.parentId ?? null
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

export function assertSharedWrite(workspaceId, userId, pageId, existing, next) {
  const parentId = typeof next?.parentId === 'string' && next.parentId ? next.parentId : null
  if (existing) {
    if (!allows(shareRoleForChain(workspaceId, pageId, userId), 'editor')) throw fail('没有编辑这一页的权限', 403)
    const moved = parentId !== (existing.parentId ?? null)
    const trashed = (next?.deletedAt ?? null) !== (existing.deletedAt ?? null)
    if (sharedRootIds(workspaceId, userId).has(pageId) && (moved || trashed)) throw fail('分享给你的起始页面不能移动或删除', 403)
    if (!moved) return
  }
  if (!parentId || !allows(shareRoleForChain(workspaceId, parentId, userId), 'editor')) {
    throw fail('只能在有编辑权限的分享页面下面新建或移入页面', 403)
  }
  if (existing && chainIncludes(workspaceId, parentId, pageId)) throw fail('不能把页面移到它自己的子页面下')
}

export function assertSharedDelete(workspaceId, userId, pageIds) {
  const roots = sharedRootIds(workspaceId, userId)
  for (const pageId of pageIds) {
    if (roots.has(pageId)) throw fail('分享给你的起始页面不能删除', 403)
    if (!allows(shareRoleForChain(workspaceId, pageId, userId), 'editor')) throw fail('没有删除这一页的权限', 403)
  }
}

export function sharedPagesFor(workspaceId, userId, pages) {
  const shares = sharesInWorkspaceFor(workspaceId, userId)
  if (!shares.length) return []
  const children = new Map()
  for (const page of pages) {
    const key = page.parentId ?? null
    if (!children.has(key)) children.set(key, [])
    children.get(key).push(page)
  }
  const byId = new Map(pages.map((page) => [page.id, page]))
  const access = new Map()
  const visit = (page, role) => {
    const merged = higherRole(access.get(page.id), role)
    if (merged === access.get(page.id)) return
    access.set(page.id, merged)
    for (const child of children.get(page.id) ?? []) visit(child, merged)
  }
  for (const share of shares) {
    const root = byId.get(share.rootPageId)
    if (root && !root.deletedAt) visit(root, memberOf(share, userId).role)
  }
  const roots = new Set(shares.map((share) => share.rootPageId))
  return pages.filter((page) => access.has(page.id)).map((page) => ({
    ...page,
    access: access.get(page.id),
    ...(roots.has(page.id) ? { shareRoot: true } : {}),
  }))
}
