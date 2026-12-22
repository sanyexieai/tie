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
// Suggest only terms already present in the authorized project. Clients intersect
// these with a draft locally, so matching never needs the conversation itself.
export function projectTopics(ctx, input) {
  fields(input, ['project'])
  if (!ctx.features.assist || !/^ent_[a-f0-9-]{36}$/.test(input.project)) fail(400, '请选择已授权项目')
  const selected = projection(ctx.workspace, ctx.user, { project: input.project })
  const topics = new Map()
  const tokenizer = new Intl.Segmenter('zh', { granularity: 'word' })
  for (const id of selected.keys()) {
    let page
    try { page = readablePage(ctx.workspace.id, id) } catch { continue }
    const text = [page.title, ...(page.tags || []), page.markdown.slice(0, 512)].join(' ')
    if (sensitive(text) || machineValue(text)) continue
    const seen = new Set()
    for (const { segment } of tokenizer.segment(text)) {
      const term = segment.toLowerCase()
      if (!/^[\p{L}][\p{L}\p{N}]{1,23}$/u.test(term) || /^(?:the|and|are|with|for|from|page|this|that|then|you|我们|进行|可以|完成|当前|如果|问题|使用|需要|一个|没有|以及|这里|之前|之后|是否|这个|那个|已经|现在|请问|继续|怎么|什么|如何|无法|通过)$/.test(term) || seen.has(term)) continue
      seen.add(term)
      topics.set(term, (topics.get(term) || 0) + (page.title.toLowerCase().includes(term) ? 4 : 1))
      if (seen.size >= 48) break
    }
  }
  return { version: 1, terms: [...topics].sort((a,b) => b[1]-a[1]).slice(0, 512).map(([term]) => term) }
}

function queryArgs(ctx, input) {
  fields(input, ['query', 'view', 'root', 'project', 'groups', 'context', 'suggest'])
  if (input.suggest !== undefined && (input.suggest !== true || !input.project || !ctx.features.assist))
    fail(400, '任务推荐需要已启用此能力的项目')
  const query = safeText(input.query, 160)
  if (sensitive(query) || machineValue(query)) fail(400, '请用不含路径、地址或凭据的关键词查阅')
  const { root, view, project, groups } = input
  if (root !== undefined && (typeof root !== 'string' || !/^pg_[a-z0-9_-]{1,76}$/i.test(root)) ||
      view !== undefined && (typeof view !== 'string' || !/^view_[\da-f]{16}$/i.test(view)) ||
      project !== undefined && (typeof project !== 'string' || !/^ent_[\da-f-]{36}$/.test(project)) ||
      root && view || !(root || view || project)) fail(400, '请明确选择项目、视图或根页')
  if ((project !== undefined || groups !== undefined) && !ctx.features.catalog) fail(404, '未启用项目目录')
  if (input.context !== undefined && !project) fail(400, '适用条件需要一个已关联的项目')
  if (input.suggest) {
    const allowed = new Set(projectTopics(ctx, { project }).terms)
    const words = query.split(' ')
    if (words.length > 5 || words.some(word => !allowed.has(word))) fail(400, '请仅提交项目关键词')
  }
  return { query, root, view, project, groups, context: contextFields(input.context), suggest: !!input.suggest }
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

async function search(ctx, args, conflictPage) {
  const id = ctx.workspace.id
  if (args.root) readablePage(id, args.root)
  const { project, groups, context, suggest, ...scope } = args
  if (suggest && !ctx.features.assist) fail(409, '项目推荐已停用')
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
    const approved = deliverable && reviewState === 'verified' && applies === 'yes' && project &&
      !args.view && !args.root && !groups && !sensitive(page.markdown) && !machineValue(page.markdown)
    items.set(page.id, { id: page.id, title, excerpt, revision, updatedAt: page.updatedAt,
      ...(approved && ctx.features.delegation && proof.transfer.has('consult') ? { allowConsult: true } : {}),
      ...(approved && ctx.features.groups && proof.transfer.has('group') ? { allowGroup: true } : {}),
      ...(proof?.conflict && conflictPage === page.id ? { sources: proof.sources } : {}),
      ...(proof?.requirements?.length ? { requirements: proof.requirements } : {}),
      reviewState, applies, deliverable, verifiedAt: proof?.verifiedAt ?? null })
    if (!suggest && items.size === 3) break
  }
  if (!suggest) return [...items.values()]
  const priority = row => row.reviewState === 'conflict' ? 4 :
    row.deliverable && row.reviewState === 'verified' && row.applies === 'yes' ? 3 : row.deliverable ? 2 : 1
  const seen = new Set()
  return [...items.values()].sort((a, b) => priority(b) - priority(a)).filter(item => {
    const key = item.excerpt.trim().replace(/\s+/g, ' ').toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 3)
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
    conflicts: items.filter(item => item.reviewState === 'conflict').map(({ id, revision }) => ({ id, revision })),
    choices: items.filter(item => item.deliverable).map(({ id, revision }) => ({ id, revision })) })
  return { version: 1, previewId, items, expiresAt: new Date(expires).toISOString() }
}

// An additional explicit action. Never include counter-evidence in model,
// group or ordinary search results, even when both sources are visible.
export async function conflictSources(ctx, input) {
  fields(input, ['previewId', 'pageId'])
  const entry = checked(input.previewId, 'preview', ctx)
  const choice = entry.conflicts.find(row => row.id === input.pageId)
  if (!choice || entry.sid !== ctx.sid) fail(409, '请重新查阅冲突资料')
  const rows = await search(ctx, entry.args, choice.id)
  ctx.check()
  const row = rows.find(i => i.id === choice.id && i.reviewState === 'conflict' && i.revision === choice.revision)
  if (row?.sources?.length !== 2 || entry.expires <= Date.now() || pending.get(input.previewId) !== entry) {
    fail(409, '原核实记录或权限已改变，请重新查阅')
  }
  return { version: 1, sources: row.sources }
}

// Invalidate replay before awaiting search while keeping the entry visible
// to membership revocation, even if a member leaves and rejoins mid-query.
async function spend(id, entry, work) {
  entry.type = 'spent'
  try {
    const result = await work()
    if (pending.get(id) !== entry) fail(409, '授权已失效，请重新选择')
    return result
  } finally { forget(id) }
}

// Only the user and login that created a preview can spend it for external
// delivery. This never gives another user a token or query access.
export async function consumeSelection(ctx, { previewId, selected }, purpose) {
  const entry = checked(previewId, 'preview', ctx)
  if (entry.sid !== ctx.sid || !Array.isArray(selected) || selected.length < 1 || selected.length > 3 ||
      new Set(selected).size !== selected.length || selected.some(id => typeof id !== 'string')) fail(400, '请核对当前登录和选择')
  if (!entry.args.project || !['consult', 'group'].includes(purpose)) fail(409, '请重新选择项目')
  const rows = await spend(previewId, entry, () => search(ctx, entry.args))
  ctx.check()
  if (entry.expires <= Date.now() || !liveIdentity(entry.user, entry.sid)) fail(409, '原授权已过期')
  const items = selected.map(id => {
    const offered = entry.choices.find(item => item.id === id)
    const row = rows.find(item => item.id === id)
    if (!offered || !row || row.revision !== offered.revision || !row.deliverable ||
       !(purpose === 'consult' ? row.allowConsult : row.allowGroup)) fail(409, '资料已变化或未获转交授权')
    return row
  })
  return { items, args: entry.args }
}

export async function delegate(ctx, input) {
  fields(input, ['previewId', 'selected', 'audience'])
  if (!ctx.features.delegation || typeof input.audience !== 'string' || !/^[a-f0-9]{64}$/.test(input.audience))
    fail(400, '请核对本次咨询的接收方')
  const { items } = await consumeSelection(ctx, input, 'consult')
  return { version: 1, audience: input.audience, items: items.map(({ id, title, excerpt }) => ({ id, title, excerpt })) }
}

export function grant(ctx, input) {
  fields(input, ['previewId', 'selected', 'audience', 'lookup'])
  if (input.lookup !== undefined && (input.lookup !== true || !ctx.features.lookup)) fail(400, '本工作区未启用按需查阅')
  const entry = checked(input.previewId, 'preview', ctx)
  const { selected, audience } = input
  if (entry.sid !== ctx.sid || !Array.isArray(selected) || selected.length < 1 || selected.length > 3
      || typeof audience !== 'string' || !/^[a-f0-9]{64}$/.test(audience)
      || selected.some(id => typeof id !== 'string') || new Set(selected).size !== selected.length) fail(400, '选择或接收方无效')
  const choices = entry.choices.filter(item => selected.includes(item.id))
  if (choices.length !== selected.length) fail(409, '所选资料不可交付，请重新核对适用条件与核实状态')
  forget(input.previewId)
  const grantId = remember({ ...entry, type: 'delivery', choices, audience, lookup: input.lookup === true })
  return { version: 1, grantId, expiresAt: new Date(entry.expires).toISOString() }
}

async function resolveChoices(ctx, entry) {
  const rows = await search(ctx, entry.args)
  ctx.check()
  if (entry.expires <= Date.now() || !liveIdentity(entry.user, entry.sid)) fail(409, '原授权已过期')
  return entry.choices.map(({ id, revision }) => {
    const row = rows.find(item => item.deliverable && item.id === id && item.revision === revision)
    if (!row) fail(409, '所选资料已变化，请重新选择')
    return row
  })
}

export async function redeem(ctx, input) {
  fields(input, ['grantId', 'audience'])
  const entry = checked(input.grantId, 'delivery', ctx)
  if (entry.audience !== input.audience) fail(409, '接收方与原消息不一致')
  // Consume before the first await. Network failure or changed evidence requires new consent.
  const items = await spend(input.grantId, entry, () => resolveChoices(ctx, entry))
  if (!entry.lookup) return { version: 1, items }
  if (!ctx.features.lookup) fail(409, '按需查阅已停用')
  const lookupId = remember({ ...entry, type: 'lookup', worker: ctx.sid, remaining: 3 })
  return { version: 1, lookupId }
}

// The worker matches a short phrase locally. This endpoint receives no model
// text and cannot extend the original page list, search, audience or lifetime.
export async function lookupSelection(ctx, input) {
  fields(input, ['lookupId', 'audience'])
  const entry = checked(input.lookupId, 'lookup', ctx)
  if (entry.worker !== ctx.sid || entry.audience !== input.audience || entry.remaining < 1 || entry.busy)
    fail(409, '本轮查阅授权不可用')
  entry.busy = true
  entry.remaining--
  try {
    const items = await resolveChoices(ctx, entry)
    if (pending.get(input.lookupId) !== entry) fail(409, '本轮查阅授权不可用')
    if (!entry.remaining) forget(input.lookupId)
    return { version: 1, items }
  } catch (error) {
    forget(input.lookupId)
    throw error
  } finally { entry.busy = false }
}
