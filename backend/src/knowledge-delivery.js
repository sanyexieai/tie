import { pending, remember, forget } from './knowledge-tickets.js'
import { hash, fail, fields, machineValue, safeText, sensitive, readablePage, projection } from './knowledge-catalog.js'
import { searchProject, resolveProjectView } from './workspace-views.js'
import { contextFields, evidenceIndex } from './knowledge-evidence.js'
import { store } from './store.js'

const ttl = 5 * 60_000

export function liveIdentity(user, sid) {
  const now = new Date().toISOString()
  return Boolean(sid && store.loadSessions().some(s => s.id === sid && s.userId === user && s.expiresAt > now)
    && store.loadUsers().some(u => u.id === user && !u.disabled))
}
function checked(id, type, ctx) {
  const entry = pending.get(id)
  if (!entry || entry.type !== type || entry.user !== ctx.user || entry.workspace !== ctx.workspace.id
      || entry.expires <= Date.now() || !liveIdentity(entry.user, entry.sid)) fail(409, '资料引用无效或已过期，请重新选择')
  return entry
}
function queryArgs(ctx, input) {
  fields(input, ['query', 'view', 'root', 'project', 'groups', 'context'])
  const query = safeText(input.query, 160)
  if (sensitive(query) || machineValue(query)) fail(400, '请用不含路径、地址或凭据的关键词查阅')
  const { root, view, project, groups } = input
  if (root !== undefined && (typeof root !== 'string' || !/^pg_[a-z0-9_-]{1,76}$/i.test(root)) ||
      view !== undefined && (typeof view !== 'string' || !/^view_[\da-f]{16}$/i.test(view)) ||
      project !== undefined && (typeof project !== 'string' || !/^ent_[\da-f-]{36}$/.test(project)) ||
      root && view || !(root || view || project)) fail(400, '请明确选择项目、视图或根页')
  if ((project !== undefined || groups !== undefined) && !ctx.features.catalog) fail(404, '未启用项目目录')
  if (input.context !== undefined && !project) fail(400, '适用条件需要一个已关联的项目')
  return { query, root, view, project, groups, context: contextFields(input.context) }
}

function inTree(workspaceId, page, root) {
  const visited = new Set()
  while (page) {
    if (page.id === root) return true
    if (!page.parentId || visited.has(page.id)) return false
    visited.add(page.id)
    page = readablePage(workspaceId, page.parentId)
  }
  return false
}

async function search(ctx, args) {
  const id = ctx.workspace.id
  if (args.root) readablePage(id, args.root)
  const { project, groups, context, ...scope } = args
  if ((project || groups) && !ctx.features.catalog) fail(404, '原项目范围不再可用')
  const selected = projection(ctx.workspace, ctx.user, args)
  const result = await searchProject(id, { ...scope, ...(selected ? { onlyPageIds: [...selected.keys()] } : {}) })
  if (selected && result.scope?.restrictedVersion !== 1) fail(409, '请升级检索端以支持限定项目范围')
  if ((result.scope?.view || null) !== (args.view || null) || (result.scope?.root || null) !== (args.root || null)) {
    fail(409, '检索端未确认原范围')
  }
  const members = args.view ? new Set((await resolveProjectView(id, args.view)).members.map(p => p.id)) : null
  ctx.check()
  const refreshed = projection(ctx.workspace, ctx.user, args)
  if (selected && (selected.size !== refreshed.size || [...selected].some(([page, rev]) => refreshed.get(page) !== rev))) {
    fail(409, '筛选范围已变化，请重新查阅')
  }
  const proofs = evidenceIndex(ctx, args, selected, page =>
    (!members || members.has(page.id)) && (!args.root || inTree(id, page, args.root)))
  const items = new Map()
  for (const row of result.results) {
    if (!row.id || row.encrypted || row.locked || row.deletedAt || items.has(row.id)) continue
    if (members && !members.has(row.id) || selected && !selected.has(row.id)) continue
    let page
    try {
      page = readablePage(id, row.id)
      if (args.root && !inTree(id, page, args.root)) continue
    } catch { continue }
    if (row.updatedAt !== page.updatedAt || row.title !== page.title) continue
    const excerpt = Array.from(String(row.snippet || '').trim()).slice(0, 240).join('')
    const title = Array.from(page.title).slice(0, 100).join('')
    if (!excerpt || sensitive(title + '\n' + excerpt) || machineValue(title + '\n' + excerpt)) continue
    const proof = proofs.get(page.id)
    const reviewState = proof?.state ?? 'reference'
    const applies = proof?.applies ?? 'unknown'
    const deliverable = !['conflict', 'expired', 'changed', 'retired'].includes(reviewState) && (!proof?.restricted || applies === 'yes')
    const revision = hash([page.id, page.title, page.updatedAt, page.markdown, page.parentId, excerpt,
      selected?.get(page.id), proof?.revision])
    items.set(page.id, { id: page.id, title, excerpt, revision, updatedAt: page.updatedAt,
      reviewState, applies, deliverable, verifiedAt: proof?.verifiedAt ?? null })
    if (items.size === 3) break
  }
  return [...items.values()]
}

export async function queryKnowledge(ctx, input) {
  const { version, ...body } = input ?? {}
  if (version !== 1) fail(400, '查询需要版本 1')
  const items = await search(ctx, queryArgs(ctx, body))
  return { version, items }
}

// Only the query and fingerprints stay in volatile memory. No snippets are stored in a message or ticket.
export async function preview(ctx, input) {
  const args = queryArgs(ctx, input)
  const items = await search(ctx, args)
  const expires = Date.now() + ttl
  const previewId = remember({ type: 'preview', user: ctx.user, sid: ctx.sid, workspace: ctx.workspace.id, expires, args,
    choices: items.filter(item => item.deliverable).map(({ id, revision }) => ({ id, revision })) })
  return { version: 1, previewId, items, expiresAt: new Date(expires).toISOString() }
}

export function grant(ctx, input) {
  fields(input, ['previewId', 'selected', 'audience'])
  const entry = checked(input.previewId, 'preview', ctx)
  const { selected, audience } = input
  if (entry.sid !== ctx.sid || !Array.isArray(selected) || selected.length < 1 || selected.length > 3
      || typeof audience !== 'string' || !/^[a-f0-9]{64}$/.test(audience)
      || selected.some(id => typeof id !== 'string') || new Set(selected).size !== selected.length) fail(400, '选择或接收方无效')
  const choices = entry.choices.filter(item => selected.includes(item.id))
  if (choices.length !== selected.length) fail(409, '所选资料不可交付，请重新核对适用条件与核实状态')
  forget(input.previewId)
  const grantId = remember({ ...entry, type: 'delivery', choices, audience })
  return { version: 1, grantId, expiresAt: new Date(entry.expires).toISOString() }
}

export async function redeem(ctx, input) {
  fields(input, ['grantId', 'audience'])
  const entry = checked(input.grantId, 'delivery', ctx)
  if (entry.audience !== input.audience) fail(409, '接收方与原消息不一致')
  // Consume before the first await. Network failure or changed evidence requires new consent.
  forget(input.grantId)
  const rows = await search(ctx, entry.args)
  ctx.check()
  if (entry.expires <= Date.now() || !liveIdentity(entry.user, entry.sid)) fail(409, '原授权已过期')
  return { version: 1, items: entry.choices.map(({ id, revision }) => {
    const row = rows.find(item => item.deliverable && item.id === id && item.revision === revision)
    if (!row) fail(409, '所选资料已变化，请重新选择')
    return row
  }) }
}
