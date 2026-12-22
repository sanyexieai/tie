import { randomUUID } from 'node:crypto'
import { allows, memberRole } from './access.js'
import { checkVersion, fail, fields, fileFor, hash, machineValue, projects, projectLinkRevisions, projection, readRecord,
  readablePage, safeText, sensitive, writeRecord } from './knowledge-catalog.js'

const known = new Set(['executor.platform', 'executor.environment', 'target.platform', 'target.environment', 'project.environment'])
const location = id => fileFor(id, 'evidence')
const checks = ['project.root.status', 'sync.git.status']
const rows = id => readRecord(location(id), [])
const visible = (row, user) => row.visibility === 'workspace' || row.owner === user
const bodyRev = (page, link) => hash([page.id, page.parentId, page.title, page.markdown, page.tags, page.updatedAt, link])
const status = (record, revision) => {
  if (!record) return 'reference'
  if (record.state !== 'verified') return record.state
  if (record.verifiedBodyRev !== revision) return 'changed'
  return Date.parse(record.validUntil) > Date.now() ? 'verified' : 'expired'
}
const clean = (value, limit = 80) => {
  const text = safeText(value, limit)
  if (machineValue(text) || sensitive(text)) fail(400, '核实记录不能包含路径、设备地址或凭据')
  return text
}

export function contextFields(input) {
  if (input === undefined) return {}
  fields(input, [...known])
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, clean(value).toLowerCase()]))
}
export function conditions(input) {
  if (!Array.isArray(input) || input.length > 16) fail(400, '适用条件无效')
  return input.map(group => {
    if (!Array.isArray(group) || !group.length || group.length > known.size) fail(400, '请填写完整条件组')
    const seen = new Set()
    return group.map(term => {
      fields(term, ['field', 'op', 'value'])
      if (!known.has(term.field) || seen.has(term.field) || term.op !== 'eq') fail(400, '未知或重复的适用条件')
      seen.add(term.field)
      return { field: term.field, op: 'eq', value: clean(term.value).toLowerCase() }
    })
  })
}
export function applicable(groups, context) {
  if (!groups.length) return 'yes'
  let missing = false
  for (const group of groups) {
    if (group.some(t => Object.hasOwn(context, t.field) && context[t.field] !== t.value)) continue
    if (group.every(t => Object.hasOwn(context, t.field))) return 'yes'
    missing = true
  }
  return missing ? 'unknown' : 'no'
}

function resolve(ctx, req) {
  const { user, workspace } = ctx
  const { pageId, projectId } = req.params
  const visibility = req.query.visibility
  if (!['private', 'workspace'].includes(visibility)) fail(400, '请选择核实记录的可见范围')
  const project = projects(workspace, user).find(p => p.id === projectId)
  const link = project && projection(workspace, user, { project: projectId }).get(pageId)
  if (!link || visibility === 'workspace' && project.visibility !== 'workspace') fail(404, '找不到已关联的项目')
  const page = readablePage(workspace.id, pageId)
  const data = rows(workspace.id)
  const index = data.findIndex(r => r.pageId === pageId && r.projectId === projectId && r.visibility === visibility && visible(r, user))
  const row = data[index]
  const body = bodyRev(page, link)
  const revision = hash([workspace.id, pageId, projectId, visibility, body, row?.revision])
  return { data, index, body, row, revision, projectId, visibility, pageId, page }
}

function transferOptions(ctx, visibility) {
  if (!allows(memberRole(ctx.workspace, ctx.user), 'admin') ||
      ctx.workspace.kind === 'team' && visibility !== 'workspace') return []
  return [...(ctx.features.delegation ? ['consult'] : []), ...(ctx.features.groups ? ['group'] : [])]
}

export function readEvidence(ctx, req) {
  const { revision, body, row, page, visibility } = resolve(ctx, req)
  const role = memberRole(ctx.workspace, ctx.user)
  const canVerify = allows(role, visibility === 'workspace' ? 'admin' : 'editor')
  return {
    version: 1, revision, pageUpdatedAt: page.updatedAt, contentDigest: hash([page.title, page.markdown]),
    visibility, canVerify, canEdit: allows(role, 'editor') && (row?.state !== 'verified' || canVerify),
    transferOptions: transferOptions(ctx, visibility), transfer: row?.transfer ?? [],
    requirements: row?.requirements ?? [],
    state: status(row, body), key: row?.key ?? '', value: row?.value ?? '', appliesTo: row?.appliesTo ?? [],
    evidence: row?.evidence ?? '', verifiedAt: row?.verifiedAt ?? null, validUntil: row?.validUntil ?? null,
  }
}

export function saveEvidence(ctx, req) {
  fields(req.body, ['key', 'value', 'appliesTo', 'state', 'evidence', 'validUntil', 'transfer', 'requirements'])
  const { data, index, body, revision, projectId, visibility, pageId, row } = resolve(ctx, req)
  checkVersion(req, revision)
  const { state, transfer = [], requirements = row?.requirements ?? [] } = req.body
  if (!Array.isArray(requirements) || requirements.length > checks.length ||
      new Set(requirements).size !== requirements.length || requirements.some(item => !checks.includes(item))) {
    fail(400, '现场检查只允许项目目录和 Tie 进程 Git 状态')
  }
  if (requirements.length && transfer?.length) fail(400, '需要现场检查的手册仅供本人查阅与引用')
  const options = transferOptions(ctx, visibility)
  if (!Array.isArray(transfer) || transfer.length > options.length || new Set(transfer).size !== transfer.length
      || transfer.some(v => state !== 'verified' || !options.includes(v))) fail(403, '需由管理员单独授权转交已核实资料')
  if (!['draft', 'verified', 'retired'].includes(state)) fail(400, '核实状态无效')
  if (visibility === 'workspace' && (state === 'verified' || row?.state === 'verified') &&
      !allows(memberRole(ctx.workspace, ctx.user), 'admin')) fail(403, '共享结论需管理员核实或变更')
  const record = { projectId, pageId, visibility, owner: ctx.user, revision: randomUUID(),
    key: clean(req.body.key).toLowerCase(), value: clean(req.body.value, 200), state,
    appliesTo: conditions(req.body.appliesTo ?? []), requirements, verifiedBodyRev: body }
  const until = typeof req.body.validUntil === 'string' ? Date.parse(req.body.validUntil) : NaN
  if (req.body.evidence) record.evidence = clean(req.body.evidence, 300)
  if (until > Date.now()) record.validUntil = new Date(until).toISOString()
  if (state === 'verified') {
    if (!Number.isFinite(until) || until <= Date.now()) fail(400, '请设置将来的有效期限')
    record.verifiedAt = new Date().toISOString()
    record.transfer = transfer
    if (!record.evidence) fail(400, '请填写核实依据')
  }
  if (index === -1) data.push(record)
  else data[index] = record
  writeRecord(location(ctx.workspace.id), data)
  return readEvidence(ctx, req)
}


// A review queue does not infer a platform. It flags contradictory verified
// claims only if at least one pair of their condition groups can coincide.
export function reviewQueue({ workspace, user }, pages) {
  const links = projectLinkRevisions(workspace.id, user)
  const byId = new Map(pages.map(page => [page.id, page]))
  const alerts = new Map()
  const claims = new Map()
  const mark = (row, reason) => {
    const { pageId, projectId } = row
    alerts.set(JSON.stringify([pageId, projectId, reason]), { pageId, projectId, reason })
  }
  for (const row of rows(workspace.id)) {
    if (!visible(row, user)) continue
    const page = byId.get(row.pageId)
    const link = links.get(row.projectId)?.get(row.pageId)
    if (!page || !link) continue
    const state = status(row, bodyRev(page, link))
    if (state === 'retired') continue
    if (state !== 'verified') { mark(row, state); continue }
    const key = JSON.stringify([row.projectId, row.key])
    if (!claims.has(key)) claims.set(key, new Map())
    const values = claims.get(key)
    if (!values.has(row.value)) values.set(row.value, [])
    values.get(row.value).push(row)
  }
  let budget = 100000
  const groups = row => row.appliesTo.length ? row.appliesTo : [[]]
  function overlap(left, right) {
    for (const a of groups(left)) {
      for (const b of groups(right)) {
        if (--budget < 0) return false
        if (!a.some(term => b.some(t => t.field === term.field && t.value !== term.value))) return true
      }
    }
    return false
  }
  for (const values of claims.values()) {
    if (values.size < 2) continue
    const buckets = [...values.values()]
    pairs: for (let i = 0; i < buckets.length; i++) {
      for (let j = 0; j < i; j++) {
        for (const left of buckets[i]) for (const right of buckets[j]) {
          if (overlap(left, right)) { mark(left, 'conflict'); mark(right, 'conflict') }
          if (budget < 0) break pairs
        }
      }
    }
    // This is only a triage aid. Keep unexamined items visible, without
    // asserting a conflict. Delivery always checks the actual task context.
    if (budget < 0) for (const bucket of buckets) for (const row of bucket) mark(row, 'review')
  }
  return { version: 1, workspaceId: workspace.id, userId: user, items: [...alerts.values()] }
}

// Resolve every visible assertion within the actual project, root and view,
// including evidence that is not an exact text match or falls below the search limit.
export function evidenceIndex(ctx, args, selected, inside, sharedOnly = false) {
  const index = new Map()
  if (!args.project) return index
  const links = projection(ctx.workspace, ctx.user, { project: args.project })
  const claims = new Map()
  for (const row of rows(ctx.workspace.id)) {
    if (sharedOnly && row.visibility !== 'workspace') continue
    if (row.projectId !== args.project || !visible(row, ctx.user) || !selected?.has(row.pageId)) continue
    let page
    try {
      page = readablePage(ctx.workspace.id, row.pageId)
      if (!inside(page)) continue
    } catch { continue }
    const state = status(row, bodyRev(page, links.get(row.pageId)))
    const applies = applicable(row.appliesTo, args.context)
    const valid = state === 'verified' && applies === 'yes'
    const bucket = claims.get(row.key) ?? new Map()
    if (valid && !bucket.has(row.value)) bucket.set(row.value, { row, title: page.title })
    claims.set(row.key, bucket)
    if (!index.has(row.pageId)) index.set(row.pageId, [])
    index.get(row.pageId).push({ row, state, applies, valid, bucket })
  }
  for (const [pageId, entries] of index) {
    const competing = entries.find(e => e.valid && e.bucket.size > 1)
    const conflict = Boolean(competing)
    const sources = []
    if (competing) {
      for (const { row, title } of competing.bucket.values()) {
        sources.push({ id: row.pageId, title: machineValue(title) || sensitive(title) ? '项目文档' : Array.from(title).slice(0, 100).join(''),
          key: row.key, value: row.value, verifiedAt: row.verifiedAt, visibility: row.visibility })
        if (sources.length === 2) break
      }
    }
    const best = entries.find(e => e.valid) ?? entries[0]
    const transfer = new Set()
    // A private annotation on a team page cannot grant permission to forward it.
    for (const { row, valid } of entries) {
      if (conflict || !valid || ctx.workspace.kind === 'team' && row.visibility !== 'workspace' ||
          !allows(memberRole(ctx.workspace, row.owner), 'admin')) continue
      for (const purpose of row.transfer ?? []) transfer.add(purpose)
    }
    // Requirements never grant authority. A private annotation cannot widen
    // a shared policy or expose check details through group or model transfer.
    const requirements = checks.filter(name => entries.some(e =>
      e.state !== 'retired' && e.row.requirements?.includes(name)))
    if (requirements.length) transfer.clear()
    index.set(pageId, {
      transfer, requirements, sources,
      conditions: best.row.appliesTo,
      state: conflict ? 'conflict' : best.state, applies: best.applies, conflict,
      restricted: best.row.appliesTo.length > 0,
      verifiedAt: best.valid && !conflict ? best.row.verifiedAt : null,
      revision: hash([entries.map(e => [e.row.revision, e.state, e.applies, e.valid && e.bucket.size > 1]), sources]),
    })
  }
  return index
}
