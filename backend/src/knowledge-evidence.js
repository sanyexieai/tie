import { randomUUID } from 'node:crypto'
import { allows, memberRole } from './access.js'
import { checkVersion, fail, fields, fileFor, hash, machineValue, projects, projection, readRecord,
  readablePage, safeText, sensitive, writeRecord } from './knowledge-catalog.js'

const known = new Set(['executor.platform', 'executor.environment', 'target.platform', 'target.environment', 'project.environment'])
const location = id => fileFor(id, 'evidence')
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

export function readEvidence(ctx, req) {
  const { revision, body, row, page, visibility } = resolve(ctx, req)
  const role = memberRole(ctx.workspace, ctx.user)
  const canVerify = allows(role, visibility === 'workspace' ? 'admin' : 'editor')
  return {
    version: 1, revision, pageUpdatedAt: page.updatedAt, contentDigest: hash([page.title, page.markdown]),
    visibility, canVerify, canEdit: allows(role, 'editor') && (row?.state !== 'verified' || canVerify),
    state: status(row, body), key: row?.key ?? '', value: row?.value ?? '', appliesTo: row?.appliesTo ?? [],
    evidence: row?.evidence ?? '', verifiedAt: row?.verifiedAt ?? null, validUntil: row?.validUntil ?? null,
  }
}

export function saveEvidence(ctx, req) {
  fields(req.body, ['key', 'value', 'appliesTo', 'state', 'evidence', 'validUntil'])
  const { data, index, body, revision, projectId, visibility, pageId, row } = resolve(ctx, req)
  checkVersion(req, revision)
  const { state } = req.body
  if (!['draft', 'verified', 'retired'].includes(state)) fail(400, '核实状态无效')
  if (visibility === 'workspace' && (state === 'verified' || row?.state === 'verified') &&
      !allows(memberRole(ctx.workspace, ctx.user), 'admin')) fail(403, '共享结论需管理员核实或变更')
  const record = { projectId, pageId, visibility, owner: ctx.user, revision: randomUUID(),
    key: clean(req.body.key).toLowerCase(), value: clean(req.body.value, 200), state,
    appliesTo: conditions(req.body.appliesTo ?? []), verifiedBodyRev: body }
  const until = typeof req.body.validUntil === 'string' ? Date.parse(req.body.validUntil) : NaN
  if (req.body.evidence) record.evidence = clean(req.body.evidence, 300)
  if (until > Date.now()) record.validUntil = new Date(until).toISOString()
  if (state === 'verified') {
    if (!Number.isFinite(until) || until <= Date.now()) fail(400, '请设置将来的有效期限')
    record.verifiedAt = new Date().toISOString()
    if (!record.evidence) fail(400, '请填写核实依据')
  }
  if (index === -1) data.push(record)
  else data[index] = record
  writeRecord(location(ctx.workspace.id), data)
  return readEvidence(ctx, req)
}

// Resolve every visible assertion within the actual project, root and view,
// including evidence that is not an exact text match or falls below the search limit.
export function evidenceIndex(ctx, args, selected, inside) {
  const index = new Map()
  if (!args.project) return index
  const links = projection(ctx.workspace, ctx.user, { project: args.project })
  const claims = new Map()
  for (const row of rows(ctx.workspace.id)) {
    if (row.projectId !== args.project || !visible(row, ctx.user) || !selected?.has(row.pageId)) continue
    let page
    try {
      page = readablePage(ctx.workspace.id, row.pageId)
      if (!inside(page)) continue
    } catch { continue }
    const state = status(row, bodyRev(page, links.get(row.pageId)))
    const applies = applicable(row.appliesTo, args.context)
    const valid = state === 'verified' && applies === 'yes'
    const bucket = claims.get(row.key) ?? new Set()
    if (valid) bucket.add(row.value)
    claims.set(row.key, bucket)
    if (!index.has(row.pageId)) index.set(row.pageId, [])
    index.get(row.pageId).push({ row, state, applies, valid, bucket })
  }
  for (const [pageId, entries] of index) {
    const conflict = entries.some(e => e.valid && e.bucket.size > 1)
    const best = entries.find(e => e.valid) ?? entries[0]
    index.set(pageId, {
      state: conflict ? 'conflict' : best.state, applies: best.applies, conflict,
      restricted: best.row.appliesTo.length > 0,
      verifiedAt: best.valid && !conflict ? best.row.verifiedAt : null,
      revision: hash(entries.map(e => [e.row.revision, e.state, e.applies, e.valid && e.bucket.size > 1])),
    })
  }
  return index
}
