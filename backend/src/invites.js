import crypto from 'node:crypto'
import { newId, nowIso } from './accounts.js'
import { store } from './store.js'

const DAY_MS = 86_400_000
const EMAIL_INVITE_DAYS = 14
const MAX_LINK_DAYS = 30
const MAX_LINK_USES = 100

function fail(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex')
}

export function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase()
}

function usable(invite, now = Date.now()) {
  if (invite.revokedAt) return false
  if (Date.parse(invite.expiresAt) <= now) return false
  if (invite.maxUses && invite.uses >= invite.maxUses) return false
  return true
}

export function publicInvite(invite) {
  return {
    id: invite.id,
    kind: invite.kind,
    targetId: invite.targetId,
    role: invite.role,
    type: invite.email ? 'email' : 'link',
    email: invite.email ?? null,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    maxUses: invite.maxUses ?? null,
    uses: invite.uses ?? 0,
  }
}

export function createInvite({ kind, targetId, role, invitedBy, email = null, days, maxUses }) {
  const invites = store.loadInvites()
  const now = Date.now()
  if (email) {
    const address = normalizeEmail(email)
    if (!/^[^\s@]+@[^\s@]+$/.test(address) || address.length > 254) throw fail('邮箱格式不对')
    const pending = invites.find((item) => item.kind === kind && item.targetId === targetId && item.email === address && usable(item, now))
    if (pending) {
      pending.role = role
      pending.expiresAt = new Date(now + EMAIL_INVITE_DAYS * DAY_MS).toISOString()
      store.saveInvites(invites)
      return { invite: publicInvite(pending) }
    }
    const invite = { id: newId('inv'), kind, targetId, role, email: address, tokenHash: null, invitedBy, createdAt: nowIso(),
      expiresAt: new Date(now + EMAIL_INVITE_DAYS * DAY_MS).toISOString(), maxUses: 1, uses: 0, revokedAt: null, declinedBy: [] }
    invites.push(invite)
    store.saveInvites(invites)
    return { invite: publicInvite(invite) }
  }
  const validDays = Math.min(Math.max(Math.round(Number(days) || 7), 1), MAX_LINK_DAYS)
  const uses = maxUses === null || maxUses === undefined || maxUses === '' ? null : Math.min(Math.max(Math.round(Number(maxUses) || 1), 1), MAX_LINK_USES)
  const token = crypto.randomBytes(24).toString('base64url')
  const invite = { id: newId('inv'), kind, targetId, role, email: null, tokenHash: hashToken(token), invitedBy, createdAt: nowIso(),
    expiresAt: new Date(now + validDays * DAY_MS).toISOString(), maxUses: uses, uses: 0, revokedAt: null, declinedBy: [] }
  invites.push(invite)
  store.saveInvites(invites)
  return { invite: publicInvite(invite), token }
}

export function listTargetInvites(kind, targetId) {
  const now = Date.now()
  return store.loadInvites().filter((item) => item.kind === kind && item.targetId === targetId && usable(item, now)).map(publicInvite)
}

export function findInvite(inviteId) {
  return store.loadInvites().find((item) => item.id === inviteId) ?? null
}

export function revokeInvite(inviteId) {
  const invites = store.loadInvites()
  const invite = invites.find((item) => item.id === inviteId)
  if (!invite || invite.revokedAt) throw fail('邀请不存在', 404)
  invite.revokedAt = nowIso()
  store.saveInvites(invites)
  return { id: invite.id, revokedAt: invite.revokedAt }
}

export function revokeTargetInvites(kind, targetId) {
  const invites = store.loadInvites()
  let changed = false
  for (const invite of invites) {
    if (invite.kind === kind && invite.targetId === targetId && !invite.revokedAt) {
      invite.revokedAt = nowIso()
      changed = true
    }
  }
  if (changed) store.saveInvites(invites)
}

export function inviteByToken(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 128) throw fail('邀请链接无效或已过期', 404)
  const hash = hashToken(token)
  const invite = store.loadInvites().find((item) => item.tokenHash && item.tokenHash === hash)
  if (!invite || !usable(invite)) throw fail('邀请链接无效或已过期', 404)
  return invite
}

export function emailInvitesFor(account) {
  const email = normalizeEmail(account?.email)
  if (!email) return []
  const now = Date.now()
  return store.loadInvites().filter((item) => item.email === email && usable(item, now) && !(item.declinedBy ?? []).includes(account.id))
}

export function emailInviteFor(account, inviteId) {
  const invite = emailInvitesFor(account).find((item) => item.id === inviteId)
  if (!invite) throw fail('邀请不存在或已失效', 404)
  return invite
}

export function consumeInvite(inviteId) {
  const invites = store.loadInvites()
  const invite = invites.find((item) => item.id === inviteId)
  if (!invite || !usable(invite)) throw fail('邀请已失效', 410)
  invite.uses = (invite.uses ?? 0) + 1
  store.saveInvites(invites)
}

export function declineInvite(account, inviteId) {
  const invites = store.loadInvites()
  const invite = invites.find((item) => item.id === inviteId && item.email === normalizeEmail(account.email))
  if (!invite) throw fail('邀请不存在', 404)
  invite.declinedBy = [...new Set([...(invite.declinedBy ?? []), account.id])]
  store.saveInvites(invites)
  return { id: invite.id }
}
