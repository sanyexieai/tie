const RANK = { reader: 1, commenter: 2, editor: 3, admin: 4, owner: 5 }

const OWNER_TOOLS = new Set(['tie_page_protection'])
const EDITOR_TOOLS = new Set(['tie_write', 'tie_restore', 'tie_view_save', 'tie_view_update_members', 'tie_view_delete', 'tie_import'])
const COMMENTER_TOOLS = new Set(['tie_signal_add', 'tie_signal_resolve'])

export const GRANTABLE_ROLES = ['admin', 'editor', 'commenter', 'reader']

export function workspaceKind(workspace) {
  return workspace?.kind === 'team' ? 'team' : 'personal'
}

export function memberRole(workspace, userId) {
  if (!workspace || !userId) return null
  if (workspace.ownerId === userId) return 'owner'
  if (workspaceKind(workspace) !== 'team') return null
  const member = (workspace.members ?? []).find((item) => item.accountId === userId)
  return member?.role && RANK[member.role] ? member.role : null
}

export function allows(role, minimum) {
  return Boolean(role && RANK[role] >= RANK[minimum])
}

export function higherRole(a, b) {
  if (!a) return b ?? null
  if (!b) return a
  return RANK[a] >= RANK[b] ? a : b
}

export function mcpToolAllowed(role, name) {
  if (!role || typeof name !== 'string') return false
  if (OWNER_TOOLS.has(name)) return role === 'owner'
  if (EDITOR_TOOLS.has(name)) return allows(role, 'editor')
  if (COMMENTER_TOOLS.has(name)) return allows(role, 'commenter')
  return true
}

export function presentWorkspace(workspace, userId) {
  const role = memberRole(workspace, userId)
  const copy = { ...workspace, kind: workspaceKind(workspace), role }
  delete copy.members
  return copy
}
