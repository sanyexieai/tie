import { exchangeWithTie } from './mcp-http.js'
import { detectCli, loadSettings } from './settings.js'
import { store } from './store.js'
import { notifyWorkspace } from './live.js'
import { workspaceViewVersion } from './sync-manifest.js'
import { serializeViewWrite } from './view-write-queue.js'

function viewInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('视图正文需要 JSON 对象'), { status: 400 })
  }
  return input
}

async function viewTool(workspaceId, name, args = {}) {
  const cli = detectCli(loadSettings().mcp.cliPath)
  if (!cli.ok) throw Object.assign(new Error(cli.error || '未找到 tie-cli'), { status: 503 })
  const response = await exchangeWithTie(cli.path, ['--workspace', store.workspaceDir(workspaceId), 'mcp'], {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  })
  const result = response.result
  const text = result?.content?.find((item) => item.type === 'text')?.text
  if (response.error || result?.isError || !text) {
    const message = text || response.error?.message || '视图操作失败'
    throw Object.assign(new Error(message), { status: /不存在/.test(message) ? 404 : 400 })
  }
  return JSON.parse(text)
}

export function checkViewVersion(workspaceId, viewId, expected, absent) {
  if (expected === undefined && absent === undefined) return
  const actual = workspaceViewVersion(workspaceId, viewId)
  if ((absent === '*' && actual) || (expected !== undefined && (expected === '*' ? !actual : expected.replace(/^"|"$/g, '') !== actual))) {
    throw Object.assign(new Error('视图已在其他客户端更新，请重新载入后再保存'), { status: 409 })
  }
}

export function searchProject(workspaceId, filter) {
  return viewTool(workspaceId, 'tie_search', { ...filter, limit: 24 })
}

export function resolveProjectView(workspaceId, id) {
  return viewTool(workspaceId, 'tie_view_resolve', { id })
}

export function listWorkspaceViews(workspaceId) {
  return viewTool(workspaceId, 'tie_view_list')
}

export async function getWorkspaceView(workspaceId, viewId) {
  const view = (await listWorkspaceViews(workspaceId)).find((item) => item.id === viewId)
  if (!view) throw Object.assign(new Error('视图不存在'), { status: 404 })
  return view
}

export function saveWorkspaceView(workspaceId, input, viewId, expected, absent, replicate = false) {
  const definition = viewInput(input)
  return serializeViewWrite(workspaceId, viewId, async () => {
    if (viewId) checkViewVersion(workspaceId, viewId, expected, absent)
    const saved = replicate
      ? await viewTool(workspaceId, 'tie_internal_view_replace', { view: { ...definition, id: viewId } })
      : await viewTool(workspaceId, 'tie_view_save', { title: '新视图', anchors: [], ...definition, id: viewId || undefined })
    notifyWorkspace(workspaceId)
    return saved
  })
}

export function updateWorkspaceViewMembers(workspaceId, viewId, patch) {
  const members = viewInput(patch)
  return serializeViewWrite(workspaceId, viewId, async () => {
    const saved = await viewTool(workspaceId, 'tie_view_update_members', { ...members, id: viewId })
    notifyWorkspace(workspaceId)
    return saved
  })
}

export function deleteWorkspaceView(workspaceId, viewId, expected) {
  return serializeViewWrite(workspaceId, viewId, async () => {
    checkViewVersion(workspaceId, viewId, expected)
    await viewTool(workspaceId, 'tie_view_delete', { id: viewId })
    notifyWorkspace(workspaceId)
  })
}
