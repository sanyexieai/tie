import type { CollabRole, GrantRole } from '@/services/backend'

export const ROLE_LABELS: Record<CollabRole, string> = {
  owner: '所有者',
  admin: '管理员',
  editor: '可编辑',
  commenter: '可评论',
  reader: '只读',
}

export const TEAM_GRANT_ROLES: GrantRole[] = ['admin', 'editor', 'commenter', 'reader']
export const SHARE_GRANT_ROLES: GrantRole[] = ['editor', 'commenter', 'reader']

export function roleLabel(role: string | null | undefined) {
  return role && role in ROLE_LABELS ? ROLE_LABELS[role as CollabRole] : '无权限'
}

export function inviteLink(token: string) {
  if (typeof window === 'undefined' || !/^https?:$/.test(window.location.protocol)) return null
  return `${window.location.origin}${window.location.pathname}#/invite/${token}`
}

export function shareWebLink(endpoint: string, token: string) {
  return `${endpoint.replace(/\/+$/, '')}/s/${token}`
}

export function parseInviteToken(input: string) {
  const text = input.trim()
  const fromLink = text.match(/(?:#\/invite\/|\/s\/)([A-Za-z0-9_-]{16,128})/)
  if (fromLink) return fromLink[1]!
  return /^[A-Za-z0-9_-]{16,128}$/.test(text) ? text : null
}

export function formatExpiry(iso: string | null) {
  if (!iso) return ''
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : `${date.getMonth() + 1}月${date.getDate()}日到期`
}
