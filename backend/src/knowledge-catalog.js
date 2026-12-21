import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { store } from './store.js'
import { getWorkspacePage } from './workspace-pages.js'
import { isEncryptedMarkdown } from './page-format.js'
import { assertResourceId } from './resource-id.js'
import { memberRole, allows } from './access.js'

export function fail(status, message) { throw Object.assign(new Error(message), { status }) }
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function fields(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) {
    fail(400, '不支持的知识操作参数')
  }
}
export function checkVersion(req, revision) {
  if (!req.headers['if-match']) fail(428, '请先读取当前版本')
  if (req.headers['if-match'] !== JSON.stringify(revision)) fail(412, '资料已更新，请重新查看后再修改')
}
export function safeText(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\0-\x1f]/.test(value)) fail(400, '名称或内容无效')
  return value.trim()
}
export const sensitive = value => /(?:-----BEGIN [\w ]*PRIVATE KEY-----|(?:password|passwd|密码|密钥|令牌|secret|(?:access[_-]?|refresh[_-]?)?token|api[_-]?key)["']?\s*[:=：]\s*["']?\S+|bearer\s+\S{6,}|(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}|:\/\/[^\s/:]+:[^\s/@]+@)/i.test(value)
export const machineValue = value => /(?:(?:^|[^a-z0-9])[a-z]:[\\/]|\\\\[^\s\\]+\\|~[/\\]|file:\/|content:\/\/|%[a-z0-9_]+%[\\/]|(?:^|[^a-z0-9])\/(?:users|home|root|media|usr|storage|etc|opt|mnt|srv|var|private|tmp|data|volumes|applications|library|system|windows)\/|\blocalhost\b|\[::1\]|(?:^|[^\d])(?:10\.\d+|127\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+)/im.test(value)

// These records live outside the workspace tree, its export bundles and its sync manifest.
export function deleteWorkspaceKnowledge(workspaceId) {
  const dir = path.join(store.root, 'knowledge-v1', assertResourceId(workspaceId))
  fs.rmSync(dir, { recursive: true, force: true })
}
export function fileFor(workspaceId, name) {
  return path.join(store.root, 'knowledge-v1', assertResourceId(workspaceId), name + '.json')
}
export function readRecord(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error }
}
export function writeRecord(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, file)
  } finally { fs.rmSync(temp, { force: true }) }
}
export function readablePage(workspaceId, pageId) {
  const page = getWorkspacePage(workspaceId, assertResourceId(pageId))
  if (page.deletedAt || isEncryptedMarkdown(page.markdown)) fail(404, '页面不可用于知识关联')
  return page
}
const kinds = ['project', 'team', 'account', 'device', 'platform', 'environment', 'type']
const own = (row, user) => row.owner === user
const visible = (row, user) => row.visibility === 'workspace' || own(row, user)
const readCatalog = id => readRecord(fileFor(id, 'catalog'), { entities: [], links: [] })
function commit(id, data) {
  writeRecord(fileFor(id, 'catalog'), data)
}
function visibleEntity(entity, user, workspace) {
  const { id, name, kind, revision, visibility } = entity
  return { id, name, kind, revision, visibility, editable: own(entity, user) || (visibility === 'workspace' && allows(memberRole(workspace, user), 'admin')) }
}
export function linksRevision(links) {
  return hash(links.map(({ entityId, revision }) => [entityId, revision]).sort(([a], [b]) => a.localeCompare(b)))
}
function projectedLinks(data, user) {
  const ids = new Set(data.entities.filter(row => visible(row, user)).map(row => row.id))
  return data.links.filter(row => ids.has(row.entityId))
}
export function entityIds(workspaceId, user) {
  return new Set(readCatalog(workspaceId).entities.filter(row => visible(row, user)).map(row => row.id))
}

// The same revision used by projection({ project }) for a single binding.
export function projectLinkRevisions(workspaceId, user) {
  const data = readCatalog(workspaceId)
  const allowed = new Map(data.entities.filter(row => row.kind === 'project' && visible(row, user)).map(row => [row.id, new Map()]))
  for (const { pageId, entityId, revision } of data.links) {
    allowed.get(entityId)?.set(pageId, hash([[entityId, revision]]))
  }
  return allowed
}
export function projects(workspace, user) {
  const source = readCatalog(workspace.id)
  return source.entities.filter(row => row.kind === 'project' && visible(row, user))
    .map(({ id, name, visibility }) => ({ id, name, visibility }))
}

// Each inner group is a conjunction. The outer list is a disjunction.
// A referenced private or missing entity invalidates the complete filter.
export function projection(workspace, user, { project, groups }) {
  if (project === undefined && groups === undefined) return null
  const data = readCatalog(workspace.id)
  const allowed = new Map(data.entities.filter(row => visible(row, user)).map(row => [row.id, row]))
  if (project !== undefined && allowed.get(project)?.kind !== 'project') fail(404, '项目不存在或未授权')
  if (groups !== undefined && (!Array.isArray(groups) || !groups.length || groups.length > 16 ||
      groups.some(row => !Array.isArray(row) || !row.length || row.length > 16 ||
        row.some(id => typeof id !== 'string' || !allowed.has(id))))) fail(400, '筛选对象无效，请重新选择')
  const rules = groups || [[]]
  const used = new Set(rules.flat().concat(project ? [project] : []))
  const byPage = new Map()
  for (const { pageId, entityId, revision } of data.links) {
    if (!used.has(entityId)) continue
    if (!byPage.has(pageId)) byPage.set(pageId, new Map())
    byPage.get(pageId).set(entityId, revision)
  }
  const pages = new Map()
  for (const [id, links] of byPage) {
    if ((!project || links.has(project)) && rules.some(row => row.every(ref => links.has(ref)))) {
      pages.set(id, hash([...links]))
    }
  }
  if (pages.size > 10000) fail(400, '所选范围超过一万页，请缩小筛选范围')
  return pages
}

export function catalog(workspace, user, validIds) {
  const data = readCatalog(workspace.id)
  const entities = data.entities.filter(row => visible(row, user)).map(row => visibleEntity(row, user, workspace))
  const pages = new Map()
  for (const { pageId, entityId, revision } of projectedLinks(data, user)) {
    if (!validIds.has(pageId)) continue
    if (!pages.has(pageId)) pages.set(pageId, [])
    pages.get(pageId).push({ entityId, revision })
  }
  const bindings = [...pages].map(([pageId, links]) => ({
    pageId, entityIds: links.map(row => row.entityId), revision: linksRevision(links),
  }))
  const result = { entities, bindings, emptyRevision: linksRevision([]) }
  return { ...result, revision: hash([workspace.id, user, result]) }
}
function entityName(value) {
  const name = safeText(value, 80)
  if (sensitive(name) || machineValue(name)) fail(400, '请使用不含路径、地址或凭据的显示名称')
  return name
}
export function createEntity(workspace, user, input) {
  fields(input, ['kind', 'name', 'visibility'])
  const { kind, visibility } = input
  if (!kinds.includes(kind) || !['private', 'workspace'].includes(visibility)) fail(400, '维度或可见范围无效')
  if (visibility === 'workspace' && !allows(memberRole(workspace, user), kind === 'project' ? 'admin' : 'editor')) {
    fail(403, '没有创建工作区关系的权限')
  }
  const data = readCatalog(workspace.id)
  const entity = { id: 'ent_' + randomUUID(), name: entityName(input.name), kind, visibility, owner: user, revision: randomUUID() }
  data.entities.push(entity)
  commit(workspace.id, data)
  return visibleEntity(entity, user, workspace)
}
export function renameEntity(workspace, user, req) {
  fields(req.body, ['name'])
  const data = readCatalog(workspace.id)
  const entity = data.entities.find(e => e.id === req.params.entityId && visible(e, user))
  if (!entity) fail(404, '维度不存在')
  if (!visibleEntity(entity, user, workspace).editable) fail(403, '没有管理权限')
  checkVersion(req, entity.revision)
  entity.name = entityName(req.body.name)
  entity.revision = randomUUID()
  commit(workspace.id, data)
  return visibleEntity(entity, user, workspace)
}
// A batch only changes explicit, visible project links. All revisions are
// checked before replacing the catalog once. Dropping a project association
// never copies evidence, edits a page, changes an ACL or deletes the project.
export function organizeProjects(workspace, user, input) {
  fields(input, ['from', 'to', 'fromRevision', 'toRevision', 'keep', 'pages'])
  const { from, to, fromRevision, toRevision, keep, pages } = input
  if (typeof keep !== 'boolean' || from === to || !Array.isArray(pages) || !pages.length || pages.length > 200)
    fail(400, '选择两个项目和一至二百个页面')
  const data = readCatalog(workspace.id)
  const lookup = id => data.entities.find(e => e.id === id && e.kind === 'project' && visible(e, user))
  const source = lookup(from), target = lookup(to)
  if (!source || !target || source.visibility !== target.visibility) fail(404, '请选择同一可见范围内的项目')
  if (source.visibility === 'workspace' && !allows(memberRole(workspace, user), 'admin')) fail(403, '整理共享项目需要管理员权限')
  if (!fromRevision || !toRevision) fail(428, '请先核对项目')
  if (source.revision !== fromRevision || target.revision !== toRevision) fail(412, '项目已变化，请重新核对')
  const byPage = new Map()
  for (const row of projectedLinks(data, user)) {
    if (!byPage.has(row.pageId)) byPage.set(row.pageId, [])
    byPage.get(row.pageId).push(row)
  }
  const ids = new Set()
  const additions = []
  for (const item of pages) {
    fields(item, ['pageId', 'revision'])
    const { pageId, revision } = item
    if (ids.has(pageId) || typeof pageId !== 'string') fail(400, '页面重复或无效')
    if (!revision) fail(428, '请先核对页面关联')
    const links = byPage.get(pageId)
    if (!links?.some(link => link.entityId === from) || revision !== linksRevision(links))
      fail(412, '关联已变化，未批量修改')
    readablePage(workspace.id, pageId)
    ids.add(pageId)
    if (!links.some(link => link.entityId === to)) additions.push({ pageId, entityId: to, revision: randomUUID() })
  }
  if (!keep) data.links = data.links.filter(link => link.entityId !== from || !ids.has(link.pageId))
  data.links.push(...additions)
  if (additions.length || !keep) commit(workspace.id, data)
  return { version: 1, from, to, keep, count: ids.size }
}

export function changeBinding(workspace, user, req) {
  fields(req.body, ['add', 'remove'])
  const { add = [], remove = [] } = req.body
  if (![add, remove].every(list => Array.isArray(list) && list.length <= 64 && list.every(x => typeof x === 'string'))
      || !add.length && !remove.length || add.some(id => remove.includes(id))) fail(400, '关系变更无效')
  const { pageId } = req.params
  readablePage(workspace.id, pageId)
  const data = readCatalog(workspace.id)
  const forPage = () => projectedLinks(data, user).filter(row => row.pageId === pageId)
  const previous = forPage()
  checkVersion(req, linksRevision(previous))
  for (const id of [...add, ...remove]) {
    const entity = data.entities.find(row => row.id === id && visible(row, user))
    if (!entity) fail(404, '维度不存在')
    if (entity.visibility === 'workspace' && !allows(memberRole(workspace, user), 'editor')) fail(403, '没有修改工作区关系的权限')
  }
  data.links = data.links.filter(row => row.pageId !== pageId || !remove.includes(row.entityId))
  for (const id of new Set(add)) {
    if (!previous.some(row => row.entityId === id)) data.links.push({ pageId, entityId: id, revision: randomUUID() })
  }
  commit(workspace.id, data)
  const next = forPage()
  return { pageId, entityIds: next.map(row => row.entityId), revision: linksRevision(next) }
}
