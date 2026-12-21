import { randomUUID } from 'node:crypto'
import { checkVersion, fail, fields, fileFor, hash, machineValue, readRecord, safeText, sensitive, writeRecord } from './knowledge-catalog.js'

// A personal filter is anchored in one participating workspace. It stores
// server entity IDs only. Losing any part of the scope invalidates the whole
// combination, including its display name, instead of widening a search.
export function personalFilters(ctx, req, visibleIds) {
  const file = fileFor(ctx.workspace.id, 'filters-' + hash(ctx.user))
  const data = readRecord(file, [])
  const visible = new Map()
  const canUse = references => references.every(({ workspaceId, entityId }) => {
    if (!visible.has(workspaceId)) visible.set(workspaceId, visibleIds(workspaceId))
    return visible.get(workspaceId)?.has(entityId)
  })
  function project() {
    const filters = data.map(item => canUse(item.references) ? item : { id: item.id, unavailable: true })
    return { version: 1, workspaceId: ctx.workspace.id, userId: ctx.user, filters, revision: hash([ctx.workspace.id, ctx.user, filters]) }
  }
  if (req.method === 'GET') return project()
  checkVersion(req, project().revision)
  if (req.method === 'DELETE') {
    const i = data.findIndex(item => item.id === req.params.filterId)
    if (i < 0) fail(404, '组合不存在')
    data.splice(i, 1)
  } else {
    fields(req.body, ['name', 'all', 'references'])
    const name = safeText(req.body.name, 48)
    if (sensitive(name) || machineValue(name)) fail(400, '请使用不含设备信息和凭据的名称')
    if (data.length >= 40) fail(400, '请先移除不再使用的组合')
    const { references, all } = req.body
    if (typeof all !== 'boolean' || !Array.isArray(references) || !references.length || references.length > 32)
      fail(400, '请选择一至三十二个服务器关联')
    const seen = new Set()
    for (const ref of references) {
      fields(ref, ['workspaceId', 'entityId'])
      const { workspaceId, entityId } = ref
      if (typeof workspaceId !== 'string' || !/^[\w-]{1,100}$/.test(workspaceId) ||
          typeof entityId !== 'string' || !/^ent_[0-9a-f-]{36}$/.test(entityId) ||
          seen.has(workspaceId + '/' + entityId)) fail(400, '无效的关联引用')
      seen.add(workspaceId + '/' + entityId)
    }
    if (!references.some(r => r.workspaceId === ctx.workspace.id) || !canUse(references)) fail(404, '组合范围不存在或未授权')
    data.push({ id: randomUUID(), name, all, references })
  }
  writeRecord(file, data)
  return project()
}
