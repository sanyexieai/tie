import fs from 'node:fs'
import path from 'node:path'
import { newId, nowIso } from './accounts.js'
import { allows, GRANTABLE_ROLES, memberRole, workspaceKind } from './access.js'
import { store } from './store.js'
import { ensureWorkspaceSolution, getWorkspacePage } from './workspace-pages.js'
import { watchWorkspace } from './live.js'

const LEASE_MS = 120_000

function fail(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

function saveWorkspace(workspace) {
  store.saveWorkspaces(store.loadWorkspaces().map((item) => item.id === workspace.id ? workspace : item))
}

export function createTeam(ownerId, input) {
  const name = String(input?.name ?? '').trim()
  if (!name || [...name].length > 80) throw fail('团队名称需要 1 到 80 个字符')
  const workspace = { id: newId('ws'), name, ownerId, createdAt: nowIso(), kind: 'team', members: [] }
  const workspaces = store.loadWorkspaces()
  workspaces.push(workspace)
  store.saveWorkspaces(workspaces)
  fs.mkdirSync(path.join(store.workspaceDir(workspace.id), 'pages'), { recursive: true })
  fs.mkdirSync(path.join(store.workspaceDir(workspace.id), '.tie'), { recursive: true })
  ensureWorkspaceSolution(workspace.id, workspace.name)
  watchWorkspace(workspace.id)
  return workspace
}

export function teamMembers(workspace, viewerId) {
  const viewer = memberRole(workspace, viewerId)
  if (!viewer) throw fail('团队不存在', 404)
  const showEmail = allows(viewer, 'admin')
  const users = new Map(store.loadUsers().map((user) => [user.id, user]))
  const rows = [
    { accountId: workspace.ownerId, role: 'owner', addedAt: workspace.createdAt },
    ...(workspace.members ?? []),
  ]
  return rows.filter((row) => users.has(row.accountId)).map((row) => {
    const user = users.get(row.accountId)
    return {
      accountId: row.accountId,
      name: user.name || '未命名',
      role: row.role,
      addedAt: row.addedAt,
      self: row.accountId === viewerId,
      ...(showEmail ? { email: user.email } : {}),
    }
  })
}

export function assertCanGrant(actorRole, role) {
  if (!GRANTABLE_ROLES.includes(role)) throw fail('角色无效')
  if (!allows(actorRole, 'admin')) throw fail('只有所有者和管理员可以邀请成员', 403)
  if (role === 'admin' && actorRole !== 'owner') throw fail('只有所有者可以设置管理员', 403)
}

function assertCanManage(workspace, actorId, accountId) {
  const actor = memberRole(workspace, actorId)
  const target = memberRole(workspace, accountId)
  if (!target) throw fail('成员不存在', 404)
  if (target === 'owner') throw fail('所有者不能被修改，请先转让', 403)
  if (actor === 'owner') return target
  if (actor === 'admin' && target !== 'admin') return target
  throw fail('没有权限管理这位成员', 403)
}

export function setMemberRole(workspace, actorId, accountId, role) {
  if (workspaceKind(workspace) !== 'team') throw fail('只有团队有成员')
  assertCanManage(workspace, actorId, accountId)
  assertCanGrant(memberRole(workspace, actorId), role)
  workspace.members = (workspace.members ?? []).map((item) => item.accountId === accountId ? { ...item, role } : item)
  saveWorkspace(workspace)
}

export function removeMember(workspace, actorId, accountId) {
  if (workspaceKind(workspace) !== 'team') throw fail('只有团队有成员')
  if (actorId === accountId) {
    if (workspace.ownerId === actorId) throw fail('所有者需要先转让团队才能退出')
    if (!memberRole(workspace, actorId)) throw fail('你不在这个团队里', 404)
  } else {
    assertCanManage(workspace, actorId, accountId)
  }
  workspace.members = (workspace.members ?? []).filter((item) => item.accountId !== accountId)
  saveWorkspace(workspace)
  const leases = store.loadLeases()
  let changed = false
  for (const [key, lease] of Object.entries(leases)) {
    if (key.startsWith(`${workspace.id}:`) && lease.userId === accountId) { delete leases[key]; changed = true }
  }
  if (changed) store.saveLeases(leases)
}

export function transferOwnership(workspace, actorId, accountId) {
  if (workspaceKind(workspace) !== 'team') throw fail('只有团队可以转让')
  if (workspace.ownerId !== actorId) throw fail('只有所有者可以转让团队', 403)
  if (!(workspace.members ?? []).some((item) => item.accountId === accountId)) throw fail('只能转让给团队成员')
  workspace.members = [
    ...(workspace.members ?? []).filter((item) => item.accountId !== accountId),
    { accountId: actorId, role: 'admin', addedAt: nowIso() },
  ]
  workspace.ownerId = accountId
  saveWorkspace(workspace)
}

export function addMember(workspace, accountId, role) {
  if (memberRole(workspace, accountId)) return false
  workspace.members = [...(workspace.members ?? []), { accountId, role, addedAt: nowIso() }]
  saveWorkspace(workspace)
  return true
}

function leaseKey(workspaceId, pageId) {
  return `${workspaceId}:${pageId}`
}

export function readLease(workspaceId, pageId) {
  const current = store.loadLeases()[leaseKey(workspaceId, pageId)]
  if (!current || current.until <= Date.now()) return null
  return current
}

export function acquireLease(workspace, pageId, userId) {
  if (workspaceKind(workspace) !== 'team') throw fail('只有团队库需要编辑租约')
  try { getWorkspacePage(workspace.id, pageId) } catch { throw fail('页面不存在', 404) }
  const key = leaseKey(workspace.id, pageId)
  const leases = store.loadLeases()
  const current = leases[key]
  const now = Date.now()
  if (current && current.until > now && current.userId !== userId && workspace.ownerId !== userId) {
    const error = fail('这一页正在由其他人编辑', 423)
    error.holderId = current.userId
    throw error
  }
  const next = { userId, until: now + LEASE_MS }
  leases[key] = next
  store.saveLeases(leases)
  return next
}

export function releaseLease(workspace, pageId, userId, asOwner = false) {
  const key = leaseKey(workspace.id, pageId)
  const leases = store.loadLeases()
  const current = leases[key]
  if (!current) return { released: false }
  if (current.userId !== userId && !asOwner) throw fail('只能释放自己的编辑租约', 403)
  delete leases[key]
  store.saveLeases(leases)
  return { released: true }
}

export function assertTeamWrite(workspace, pageId, userId, role) {
  if (workspaceKind(workspace) !== 'team') return
  const lease = readLease(workspace.id, pageId)
  if (role === 'owner' && lease && lease.userId !== userId) releaseLease(workspace, pageId, userId, true)
  else if (lease && lease.userId !== userId) throw fail('这一页正在由其他人编辑', 423)
}

export function assertTeamDelete(workspace, pageIds, expectations) {
  if (workspaceKind(workspace) !== 'team') return
  if (!expectations || typeof expectations !== 'object') throw fail('删除团队库页面需要带上读到的版本')
  for (const pageId of pageIds) {
    let page
    try { page = getWorkspacePage(workspace.id, pageId) } catch { continue }
    if (expectations[pageId] !== page.updatedAt) throw fail('页面已在其他成员处更新，请重新载入后再删除', 409)
  }
}
