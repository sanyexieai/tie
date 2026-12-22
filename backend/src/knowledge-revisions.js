import { headingTitle, listWorkspacePages, saveWorkspacePage, getWorkspacePage } from './workspace-pages.js'
import { isEncryptedMarkdown } from './page-format.js'
import { repairUtf8Mojibake } from './page-names.js'
import { store } from './store.js'
import { projection, projects, fail, fields, safeText, hash, fileFor, readRecord, writeRecord, sensitive, machineValue } from './knowledge-catalog.js'

export function validatePublication(payload, markdown, title) {
  // The first H1 is authoritative when Tie reopens a page. Avoid acknowledging
  // a different document from the one that was approved (also on a retry).
  const heading = headingTitle(markdown)
  if (heading && heading !== title) fail(400, '请让标题与正文的第一个一级标题保持一致')
  if (repairUtf8Mojibake(title) !== title || repairUtf8Mojibake(markdown) !== markdown) fail(400, '请核对文字编码')
  if (sensitive(payload)) fail(400, '请先移除疑似凭据')
  if (markdown.includes('-----BEGIN TIE ENCRYPTED MARKDOWN-----') || /(?:!\[|<(?:a|img|video|source|audio|iframe|script|object|embed|svg)\b|(?:tie|asset|file|content|data|blob|javascript):|(?:^|\s)(?:\.{1,2}\/)?assets\/|\]\s*[(\[]|\[\[|^\s*\[[^\]]+\]:)/im.test(markdown)) {
    fail(400, '仅支持无附件和关联引用的普通文本，请先整理内容')
  }
}

// Only explicitly linked documents. Ancestor shares, moves, membership changes
// and project renames invalidate the previously displayed reader and project.
function candidates({ workspace, user }, project) {
  if (typeof project !== 'string') fail(400, '请选择具体项目')
  const entity = projects(workspace, user).find(p => p.id === project)
  if (!entity) fail(404, '找不到可编辑的项目')
  const bindings = projection(workspace, user, { project })
  const pages = new Map(listWorkspacePages(workspace.id).map(p => [p.id, p]))
  const shared = new Set(store.loadShares().filter(v => v.workspaceId === workspace.id && v.members?.length).map(v => v.rootPageId))
  const audience = hash([workspace.id, workspace.kind, workspace.name, workspace.ownerId,
    (workspace.members ?? []).map(m => [m.accountId, m.role]).sort(), user, entity])
  function snapshot(page) {
    if (!page || !bindings.has(page.id) || page.markdown.length > 4000 || !page.markdown.trim() ||
        !page.createdAt || !page.updatedAt || safeText(page.title, 200) !== page.title) return null
    const ancestors = new Set()
    for (let at = page; ; at = pages.get(at.parentId)) {
      if (!at || at.deletedAt || shared.has(at.id) || ancestors.has(at.id) || isEncryptedMarkdown(at.markdown)) return null
      ancestors.add(at.id)
      if (!at.parentId) break
    }
    const { id, title, markdown, updatedAt, createdAt, tags, icon, sortKey } = page
    validatePublication(title + '\n' + markdown, markdown, title)
    const revision = hash([audience, bindings.get(id), [...ancestors], createdAt, updatedAt, title, markdown, tags, icon, sortKey])
    return { version: 1, project, pageId: id, title, markdown, updatedAt, revision }
  }
  return { pages, bindings, snapshot }
}
function required(value) {
  if (!value) fail(404, '未找到可修订的项目文档，请在 Tie 内打开原文')
  return value
}
export function handbooks(ctx, input) {
  fields(input, ['project', 'pageId'])
  const { pages, bindings, snapshot } = candidates(ctx, input.project)
  if (input.pageId !== undefined) return required(snapshot(pages.get(input.pageId)))
  const items = []
  for (const id of bindings.keys()) {
    try {
      const row = snapshot(pages.get(id))
      if (row) items.push({ pageId: id, title: row.title, updatedAt: row.updatedAt })
    } catch (error) { if (error.status !== 400) throw error }
  }
  return { version: 1, items: items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }
}

export function revise(ctx, input, change) {
  fields(input, ['project', 'pageId', 'mode', 'revision', 'opId', 'title', 'markdown', 'includeDeviceValues'])
  const { project, pageId, mode, revision, opId, title, markdown, includeDeviceValues } = input
  if (!['append', 'revise'].includes(mode) || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
      typeof opId !== 'string' || !/^[a-f0-9]{32}$/.test(opId) || typeof includeDeviceValues !== 'boolean' ||
      safeText(title, 200) !== title || typeof markdown !== 'string' || !markdown.trim() ||
      markdown.length > 4000 || markdown.includes('\0')) fail(400, '请核对修订范围与内容')
  const payload = title + '\n' + markdown
  validatePublication(payload, markdown, title)
  if (machineValue(payload) && !includeDeviceValues) fail(400, '请核对设备信息及目标读者')
  const { pages, snapshot } = candidates(ctx, project)
  const page = pages.get(pageId)
  const original = required(snapshot(page))
  const digest = hash([project, pageId, mode, revision, title, markdown, includeDeviceValues])
  const file = fileFor(ctx.workspace.id, 'revision-' + hash([ctx.user, opId]))
  let saved = readRecord(file, null)
  const receipt = () => ({ version: 1, opId, pageId, status: 'saved', updatedAt: saved.updatedAt, revision: saved.result })
  if (saved && (saved.digest !== digest || page.createdAt !== saved.createdAt)) fail(409, '操作号或目标文档已改变')
  if (saved?.status === 'saved') return receipt()
  if (!saved || saved.result !== original.revision) {
    if (revision !== original.revision) fail(412, '原文、读者或项目已变化，请重新核对')
    if (mode === 'append' && (page.title !== title || !markdown.startsWith(page.markdown + '\n\n') ||
        !markdown.slice(page.markdown.length).trim())) fail(400, '补充只能在原文之后添加段落')
    if (page.title === title && page.markdown === markdown) fail(400, '内容没有变化')
    const updatedAt = saved?.updatedAt || new Date(Math.max(Date.now(), (Date.parse(page.updatedAt) || 0) + 1)).toISOString()
    const next = { ...page, title, markdown, updatedAt }
    const result = required(snapshot(next)).revision
    if (!saved) {
      saved = { digest, result, updatedAt, createdAt: page.createdAt, status: 'pending' }
      writeRecord(file, saved)
    }
    if (saved.result !== result) fail(409, '修订目标已变化')
    // This archives the existing revision, leaving the original relations
    // intact. Previously verified evidence remains bound to its old revision.
    saveWorkspacePage(ctx.workspace.id, next, page.updatedAt, change)
    if (required(snapshot(getWorkspacePage(ctx.workspace.id, pageId))).revision !== result) fail(409, '请核对服务器保存的版本')
  }
  saved.status = 'saved'
  writeRecord(file, saved)
  return receipt()
}
