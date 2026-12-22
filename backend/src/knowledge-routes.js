import { groupService, challenge, groupAction } from './knowledge-groups.js'
import { writingPlan } from './knowledge-writing.js'
import { personalFilters } from './knowledge-filters.js'
import { readEvidence, saveEvidence, reviewQueue } from './knowledge-evidence.js'
import { randomUUID } from 'node:crypto'
import { assertResourceId } from './resource-id.js'
import { getWorkspacePage, listWorkspacePages, saveWorkspacePage } from './workspace-pages.js'
import { handbooks, revise, validatePublication } from './knowledge-revisions.js'
import { isEncryptedMarkdown } from './page-format.js'
import { checkVersion, catalog, entityIds, projects, organizeProjects, linksRevision, projection, createEntity, renameEntity, changeBinding, fail, fields, safeText,
  fileFor, hash, readRecord, writeRecord, readablePage, machineValue } from './knowledge-catalog.js'
import { store } from './store.js'
import { preview, grant, redeem, lookupSelection, liveIdentity, queryKnowledge, projectTopics, delegate, conflictSources } from './knowledge-delivery.js'

function receiptFile(ctx, opId) {
  return fileFor(ctx.workspace.id, 'publication-' + hash([ctx.user, assertResourceId(opId)]))
}
function summary(record) {
  const { opId, pageId, status, updatedAt } = record
  return { version: 1, opId, pageId, status, updatedAt }
}
// A link may only follow the caller's own published root. It cannot adopt an
// arbitrary page, alter its other fields, or propagate a deletion or a move.
function linkedPage(ctx, req, change) {
  const { workspace, user } = ctx
  const record = readRecord(receiptFile(ctx, req.params.opId), null)
  if (record?.status !== 'saved') fail(404, '未找到原发布回执')
  const page = readablePage(workspace.id, record.pageId)
  if (page.createdAt !== record.createdAt || page.parentId || store.loadShares().some(
    s => s.workspaceId === workspace.id && s.rootPageId === page.id && s.members?.length)) {
    fail(409, '页面已替换、移动或单独分享，持续同步已暂停')
  }
  const audience = hash([workspace.id, workspace.kind, workspace.name, workspace.ownerId,
    (workspace.members ?? []).map(m => [m.accountId, m.role]).sort()])
  const identity = [record.opId, user, record.pageId, audience]
  function snapshot(value) {
    const { id, title, markdown, updatedAt } = value
    const payload = title + '\n' + markdown
    validatePublication(payload, markdown, title)
    if (machineValue(payload)) fail(409, '发现设备信息，需要独立确认，已暂停持续同步')
    return { version: 1, userId: user, workspaceId: workspace.id, pageId: id, title, markdown, updatedAt, audience,
      revision: hash([identity, title, markdown, updatedAt]) }
  }
  const current = snapshot(page)
  if (!change) return current
  fields(req.body, ['title', 'markdown'])
  const { markdown, title } = req.body
  checkVersion(req, current.revision)
  if (safeText(title, 200) !== title || typeof markdown !== 'string' || markdown.length > 256000 ||
      !markdown.trim() || markdown.includes('\0')) fail(400, '请核对标题和正文')
  if (current.title === title && current.markdown === markdown) return current
  const updatedAt = new Date(Math.max(Date.now(), (Date.parse(page.updatedAt) || 0) + 1)).toISOString()
  const next = { ...page, title, markdown, updatedAt }
  snapshot(next)
  return snapshot(saveWorkspacePage(workspace.id, next, page.updatedAt, change))
}

function publish(ctx, input, change) {
  fields(input, ['opId', 'title', 'markdown', 'parentId', 'tags', 'includeDeviceValues', 'project'])
  const { opId, markdown, parentId = null, tags = [], includeDeviceValues = false } = input
  const title = safeText(input.title, 200)
  const { project } = input
  if (project !== undefined && (!ctx.features.projectPublications ||
      !projects(ctx.workspace, ctx.user).some(item => item.id === project))) fail(404, '找不到允许发布的项目')
  if (typeof opId !== 'string' || !/^[0-9a-f-]{32,36}$/i.test(opId)
      || typeof markdown !== 'string' || markdown.length > 256000 || !markdown.trim()
      || !Array.isArray(tags) || tags.length > 30 || tags.some(t => typeof t !== 'string' || !/^[\p{L}\p{N}_ .@:-]{1,80}$/u.test(t))
      || typeof includeDeviceValues !== 'boolean') fail(400, '请检查发布内容与操作号')
  const payload = [title, markdown, ...tags].join('\n')
  validatePublication(payload, markdown, title)
  if ((machineValue(payload) || tags.some(t => /^(?:device|account):/i.test(t))) && !includeDeviceValues)
    fail(400, '请核对设备、账号信息及目标读者')
  const file = receiptFile(ctx, opId)
  const document = hash([title, markdown, tags, parentId, includeDeviceValues])
  const digest = project === undefined ? document : hash([document, project])
  let record = readRecord(file, null)
  if (record && record.digest !== digest) fail(409, '本次操作号已用于其他内容，请重新预览')
  if (record?.status === 'saved') return summary(record)
  if (parentId !== null) readablePage(ctx.workspace.id, parentId)
  if (!record) {
    record = { opId, digest, pageId: 'pg_' + randomUUID().replaceAll('-', '').slice(0, 16),
      createdAt: new Date().toISOString(), status: 'pending' }
    writeRecord(file, record)
  }
  // The existing server serializes local filesystem writes on its JS event loop.
  // The reservation survives a crash after saving the page but before returning a receipt.
  let page
  try { page = getWorkspacePage(ctx.workspace.id, record.pageId) }
  catch (error) { if (error.status !== 404) throw error }
  if (page) {
    if (page.deletedAt || page.createdAt !== record.createdAt ||
        hash([page.title, page.markdown, page.tags, page.parentId ?? null, includeDeviceValues]) !== document) {
      fail(409, '目标页已变化，未覆盖，请核对原回执')
    }
  } else {
    page = saveWorkspacePage(ctx.workspace.id, {
      id: record.pageId, title, markdown, parentId, tags, sortKey: 0, icon: '',
      createdAt: record.createdAt, updatedAt: record.createdAt, deletedAt: null,
    }, undefined, change)
  }
  // Project membership is a separate relation. Finalize the receipt only after both writes are confirmed.
  if (project && !projection(ctx.workspace, ctx.user, { project }).has(page.id)) {
    changeBinding(ctx.workspace, ctx.user, { params: { pageId: page.id }, body: { add: [project] },
      headers: { 'if-match': JSON.stringify(linksRevision([])) } })
  }
  record.status = 'saved'
  record.updatedAt = page.updatedAt
  writeRecord(file, record)
  return summary(record)
}

// Enable a pilot per server and per workspace. No flag ever changes membership or grants edit rights.
function capabilities(workspace, user, canEdit) {
  const values = key => new Set((process.env[key] || '').split(',').map(s => s.trim()).filter(Boolean))
  const targets = values('TIE_KNOWLEDGE_WORKSPACES')
  const features = values('TIE_KNOWLEDGE_FEATURES')
  const pilot = targets.has('*') || targets.has(workspace.id)
  const enabled = name => pilot && features.has(name)
  return {
    version: 1, workspaceId: workspace.id, workspaceName: workspace.name, userId: user.id, accountName: user.name,
    workspaceKind: workspace.kind === 'team' ? 'team' : 'personal',
    catalog: Number(enabled('catalog')),
    projectPublications: Number(canEdit && enabled('catalog') && enabled('publications')),
    publications: Number(canEdit && enabled('publications')),
    revisions: Number(canEdit && enabled('catalog') && enabled('publications') && enabled('revisions')),
    writing: Number(enabled('catalog') && enabled('preview') && enabled('writing')),
    links: Number(canEdit && enabled('publications') && enabled('links')),
    preview: Number(enabled('preview')),
    assist: Number(enabled('preview') && enabled('catalog') && enabled('assist')),
    delivery: Number(enabled('preview') && enabled('delivery')),
    lookup: Number(enabled('preview') && enabled('delivery') && enabled('lookup')),
    delegation: Number(enabled('catalog') && enabled('preview') && enabled('delegation')),
    groups: Number(workspace.kind === 'team' && enabled('catalog') && enabled('preview') && enabled('groups') && !!groupService()),
  }
}

export function mountKnowledge(app, { auth, findWorkspace, changeContext, handleError }) {
  const base = '/api/v1/workspaces/:workspaceId'
  function route(method, suffix, permission, work) {
    const feature = suffix === '/knowledge/capabilities' ? null
      : ['/knowledge/preview', '/knowledge/query', '/knowledge/conflicts'].includes(suffix) ? 'preview'
      : ['/knowledge/grants', '/knowledge/redeem'].includes(suffix) ? 'delivery'
      : suffix === '/knowledge/writing' ? 'writing'
      : suffix === '/knowledge/lookup' ? 'lookup'
      : suffix === '/knowledge/topics' ? 'assist'
      : suffix === '/knowledge/delegate' ? 'delegation'
      : suffix.startsWith('/knowledge/groups') ? 'groups'
      : ['/knowledge/handbooks', '/knowledge/revisions'].includes(suffix) ? 'revisions'
      : suffix.startsWith('/knowledge/links/') ? 'links'
      : suffix.startsWith('/knowledge/publications') ? 'publications' : 'catalog'
    app[method](base + suffix, auth, async (req, res) => {
      res.set('Cache-Control', 'no-store')
      try {
        const { sub: user, sid } = req.user
        const check = () => {
          if (!liveIdentity(user, sid) || req.user.exp * 1000 <= Date.now()) fail(401, '请重新登录 Tie')
          const workspace = findWorkspace(req.params.workspaceId, user, permission)
          if (!workspace) fail(404, '工作区不存在或未授权')
          if (feature && !capabilities(workspace, req.account, permission === 'editor')[feature]) fail(404, '该工作区尚未启用此功能')
          return workspace
        }
        const workspace = check()
        const features = capabilities(workspace, req.account, permission === 'editor')
        const data = await work({ user, sid, workspace, check, features }, req)
        check()
        if (data.revision) {
          const etag = JSON.stringify(data.revision)
          res.set('ETag', etag)
          if (method === 'get' && req.headers['if-none-match'] === etag) return res.status(304).end()
        }
        res.json(data)
      } catch (error) {
        handleError(res, error.status ? error : { status: 500, message: '资料操作失败，请核对工作区和服务版本' })
      }
    })
  }
  route('get', '/knowledge/capabilities', 'reader', ({ workspace, user }, req) =>
    capabilities(workspace, req.account, !!findWorkspace(workspace.id, user, 'editor')))
  route('get', '/knowledge/catalog', 'reader', ({ workspace, user }) => {
    const ids = new Set(listWorkspacePages(workspace.id).filter(p => !p.deletedAt && !isEncryptedMarkdown(p.markdown)).map(p => p.id))
    return catalog(workspace, user, ids)
  })
  const filters = (ctx, req) => personalFilters(ctx, req, id => {
    const w = findWorkspace(id, ctx.user, 'reader')
    if (!w || !capabilities(w, req.account, false).catalog) return null
    return entityIds(id, ctx.user)
  })
  route('get', '/knowledge/filters', 'reader', filters)
  route('post', '/knowledge/filters', 'reader', filters)
  route('delete', '/knowledge/filters/:filterId', 'reader', filters)
  route('get', '/knowledge/review', 'reader', ctx => reviewQueue(ctx,
    listWorkspacePages(ctx.workspace.id).filter(page => !page.deletedAt && !isEncryptedMarkdown(page.markdown))))
  route('post', '/knowledge/project-bindings', 'editor', ({ workspace, user }, req) => organizeProjects(workspace, user, req.body))
  route('post', '/knowledge/entities', 'editor', ({ workspace, user }, req) => createEntity(workspace, user, req.body))
  route('patch', '/knowledge/entities/:entityId', 'editor', ({ workspace, user }, req) => renameEntity(workspace, user, req))
  route('patch', '/pages/:pageId/bindings', 'editor', ({ workspace, user }, req) => changeBinding(workspace, user, req))
  route('get', '/pages/:pageId/knowledge/:projectId', 'reader', readEvidence)
  route('patch', '/pages/:pageId/knowledge/:projectId', 'editor', saveEvidence)
  route('get', '/knowledge/projects', 'reader', ({ workspace, user }) => ({ version: 1, projects: projects(workspace, user) }))
  route('post', '/knowledge/topics', 'reader', (ctx, req) => projectTopics(ctx, req.body))
  route('post', '/knowledge/query', 'reader', (ctx, req) => queryKnowledge(ctx, req.body))
  route('post', '/knowledge/preview', 'reader', (ctx, req) => preview(ctx, req.body))
  route('post', '/knowledge/groups/challenge', 'reader', (ctx, req) => challenge(ctx, req.body))
  route('post', '/knowledge/groups', 'reader', (ctx, req) => groupAction(ctx, req.body))
  route('post', '/knowledge/delegate', 'reader', (ctx, req) => delegate(ctx, req.body))
  route('post', '/knowledge/conflicts', 'reader', (ctx, req) => conflictSources(ctx, req.body))
  route('post', '/knowledge/grants', 'reader', (ctx, req) => grant(ctx, req.body))
  route('post', '/knowledge/lookup', 'reader', (ctx, req) => lookupSelection(ctx, req.body))
  route('post', '/knowledge/redeem', 'reader', (ctx, req) => redeem(ctx, req.body))
  route('post', '/knowledge/writing', 'reader', (ctx, req) => writingPlan(ctx, req.body,
    (workspace, feature) => !!findWorkspace(workspace.id, ctx.user, 'editor') &&
      capabilities(workspace, req.account, true)[feature] === 1,
    (workspace, input) => {
      const change = changeContext(req)
      change.origin.actor = req.account.name
      change.replication = false
      return publish({ ...ctx, workspace }, input, change)
    }))
  route('post', '/knowledge/handbooks', 'editor', (ctx, req) => handbooks(ctx, req.body))
  route('post', '/knowledge/revisions', 'editor', (ctx, req) => {
    const change = changeContext(req)
    change.origin.actor = req.account.name
    change.replication = false
    return revise(ctx, req.body, change)
  })
  route('get', '/knowledge/links/:opId', 'editor', linkedPage)
  route('put', '/knowledge/links/:opId', 'editor', (ctx, req) => {
    const change = changeContext(req)
    change.origin.actor = req.account.name
    change.replication = false
    return linkedPage(ctx, req, change)
  })
  route('post', '/knowledge/publications', 'editor', (ctx, req) => {
    const change = changeContext(req)
    change.origin.actor = req.account.name
    change.replication = false
    return publish(ctx, req.body, change)
  })
  route('get', '/knowledge/publications/:opId', 'editor', (ctx, req) => {
    const record = readRecord(receiptFile(ctx, req.params.opId), null)
    if (!record) fail(404, '未找到该操作')
    return summary(record)
  })
}
