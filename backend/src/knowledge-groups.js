// Group cards live outside chats. Each read checks an independently
// authenticated Commons roster and all Tie logins and page revisions.
import { memberRole } from './access.js'
import { fail, fields, hash, projection, readablePage, machineValue, sensitive } from './knowledge-catalog.js'
import { consumeSelection, liveIdentity } from './knowledge-delivery.js'
import { evidenceIndex } from './knowledge-evidence.js'
import { pending, remember, forget } from './knowledge-tickets.js'

const lifetime = 10 * 60_000
const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const deny = () => fail(409, '群成员、登录或资料授权已变化，请重新核对')
export function groupService() {
  const secret = process.env.TIE_KNOWLEDGE_COMMONS_KEY
  if (!/^[\x21-\x7e]{32,256}$/.test(secret || '')) return null
  try {
    const url = new URL(process.env.TIE_KNOWLEDGE_COMMONS_URL)
    if (url.username || url.password || url.hash || url.search || url.pathname !== '/' ||
      url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) return null
    return { endpoint: url.origin + '/v2/knowledge/group-roster', secret }
  } catch { return null }
}

export function challenge(ctx, input) {
  fields(input, ['action'])
  const service = groupService()
  if (!service || !['status', 'join', 'leave', 'share', 'read', 'revoke'].includes(input.action)) deny()
  const scope = hash([service.endpoint, ctx.workspace.id])
  const challenge = remember({ type: 'challenge', expires: Date.now() + 30_000, scope,
    workspace: ctx.workspace.id, user: ctx.user, sid: ctx.sid, action: input.action })
  return { version: 1, scope, challenge }
}

async function roster(ctx, { ticket, challenge }, entry) {
  const service = groupService()
  if (!service || !valid(ticket) || entry.scope !== hash([service.endpoint, ctx.workspace.id])) deny()
  let data
  try {
    const response = await fetch(service.endpoint, { method: 'POST', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(7000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + service.secret },
      body: JSON.stringify({ ticket, challenge, scope: entry.scope }) })
    if (!response.ok) deny()
    data = await response.json()
  } catch { return deny() }
  if (entry.expires <= Date.now() || pending.get(challenge) !== entry || data?.version !== 1 || data.challenge !== challenge ||
     !valid(data.room) || !valid(data.revision) || !valid(data.caller) || !Array.isArray(data.members) ||
     data.members.length < 2 || data.members.length > 64 || !data.members.every(valid) ||
     new Set(data.members).size !== data.members.length || !data.members.includes(data.caller)) deny()
  return { room: data.room, caller: data.caller, members: data.members.sort(), stamp: hash([data.revision, data.members]) }
}
function sharedRevisions(ctx, args, items) {
  const selected = projection(ctx.workspace, ctx.user, { project: args.project })
  const proofs = evidenceIndex(ctx, args, selected, () => true, true)
  return items.map(({ id, title, excerpt }) => {
    const proof = proofs.get(id)
    if (proof?.state !== 'verified' || proof.applies !== 'yes' || !proof.transfer.has('group')) deny()
    const page = readablePage(ctx.workspace.id, id)
    if (sensitive(page.markdown) || machineValue(page.markdown) || Array.from(page.title).slice(0,100).join('') !== title) deny()
    return {
      revision: hash([selected.get(id), proof.revision, page.id, page.updatedAt, page.title, page.parentId, page.markdown, excerpt]),
      conditions: proof.conditions, verifiedAt: proof.verifiedAt,
    }
  })
}
function roomState(ctx, audience) {
  const joins = new Map()
  const cards = new Map()
  for (const [id, record] of pending) {
    if (record.workspace !== ctx.workspace.id || record.room !== audience.room) continue
    if (record.expires <= Date.now() || record.stamp !== audience.stamp || !liveIdentity(record.user, record.sid) ||
        !memberRole(ctx.workspace, record.user) || !audience.members.includes(record.caller)) {
      forget(id)
      continue
    }
    if (record.type === 'join') joins.set(record.caller, { id, ...record })
    if (record.type === 'card') cards.set(id, record)
  }
  const own = joins.get(audience.caller)
  const joined = !!own && own.user === ctx.user && own.sid === ctx.sid
  const ready = joined && audience.members.every(key => joins.has(key)) &&
    new Set([...joins.values()].map(j => j.user)).size === audience.members.length
  const consent = hash(audience.members.map(key => joins.get(key)?.id))
  for (const [id, card] of cards) {
    if (card.consent !== consent) { forget(id); cards.delete(id) }
  }
  return { joins, joined, ready, consent, own, cards }
}

export async function groupAction(ctx, input) {
  fields(input, ['action', 'challenge', 'ticket', 'cardId', 'previewId', 'selected', 'audience'])
  const { action, cardId } = input
  const entry = pending.get(input.challenge)
  if (!entry || entry.type !== 'challenge' || entry.used || entry.user !== ctx.user || entry.sid !== ctx.sid ||
     entry.workspace !== ctx.workspace.id || entry.action !== action || entry.expires <= Date.now()) deny()
  entry.used = true
  let audience, candidate
  try {
    if (action === 'share') {
      const { args, items } = await consumeSelection(ctx, input, 'group')
      const publicArgs = { project: args.project, context: args.context }
      const snapshot = items.map(({ id, title, excerpt }) => ({ id, title, excerpt }))
      candidate = { args: publicArgs, items: snapshot, revisions: sharedRevisions(ctx, publicArgs, snapshot) }
    }
    // Membership check is the last cross-service operation before delivery.
    audience = await roster(ctx, input, entry)
  } finally { forget(input.challenge) }

  ctx.workspace = ctx.check()
  if (ctx.workspace.kind !== 'team') deny()
  const { caller, stamp, room, members } = audience
  const state = roomState(ctx, audience)
  const base = { user: ctx.user, workspace: ctx.workspace.id, sid: ctx.sid, room, caller, stamp, expires: Date.now() + lifetime }
  if (action === 'join') {
    if (state.own && state.own.user !== ctx.user ||
        [...state.joins.values()].some(join => join.user === ctx.user && join.caller !== caller)) deny()
    if (!state.joined) {
      if (state.own) forget(state.own.id)
      remember({ ...base, type: 'join' })
    }
  } else if (action === 'leave') {
    if (!state.joined) deny()
    forget(state.own.id)
  } else if (action === 'share') {
    if (!state.ready || input.audience !== hash([room, stamp, state.consent]) || state.cards.size >= 16 || hash(candidate.revisions) !== hash(sharedRevisions(ctx, candidate.args, candidate.items))) deny()
    const expires = Math.min(...[...state.joins.values()].map(row => row.expires))
    const id = remember({ ...base, type: 'card', ...candidate, expires, consent: state.consent })
    return { version: 1, cardId: id, expiresAt: new Date(expires).toISOString() }
  } else if (action === 'read' || action === 'revoke') {
    const card = state.cards.get(cardId)
    if (!state.ready || !card) deny()
    if (action === 'revoke') {
      if (card.user !== ctx.user || card.caller !== caller) deny()
      forget(cardId)
    } else {
      const revisions = sharedRevisions(ctx, card.args, card.items)
      if (hash(revisions) !== hash(card.revisions)) { forget(cardId); deny() }
      // Personal contrary evidence may stop only the current reader. It must
      // never affect what another person can infer from the card list.
      const own = evidenceIndex(ctx, card.args, projection(ctx.workspace, ctx.user, card.args), () => true)
      if (card.items.some(item => own.get(item.id)?.conflict)) deny()
      const items = card.items.map(({ title, excerpt }, i) => ({
        title, excerpt, conditions: revisions[i].conditions, verifiedAt: revisions[i].verifiedAt,
      }))
      return { version: 1, items, expiresAt: new Date(card.expires).toISOString() }
    }
  }
  const current = roomState(ctx, audience)
  return { version: 1, joined: current.joined, ready: current.ready, total: members.length, confirmed: current.joins.size,
    audience: current.ready ? hash([room, stamp, current.consent]) : null,
    expiresAt: current.joined ? new Date(current.own.expires).toISOString() : null,
    cards: current.ready ? [...current.cards.entries()].map(([id, row]) =>
      ({ cardId: id, own: row.caller === caller, expiresAt: new Date(row.expires).toISOString() })) : [] }
}
