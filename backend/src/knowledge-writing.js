import { store } from './store.js'
import { fail, fields, fileFor, hash, projects, readRecord, writeRecord } from './knowledge-catalog.js'

const categories = ['guides', 'preferences', 'devices']

// Routing suggestions are per Tie identity and project. Never accept a
// workspace ID, device identifier, directory or executable from the caller.
export function writingPlan(ctx, body, permitted, save) {
  const { workspace, user } = ctx
  const { action, project } = body ?? {}
  const source = projects(workspace, user).find(row => row.id === project)
  if (!source) fail(404, '项目不存在或未授权')
  const editable = permitted(workspace, 'projectPublications')
  const owned = store.loadWorkspaces().filter(w => w.ownerId === user && w.kind !== 'team' && !(w.members?.length))
  const defaults = owned.filter(w => w.default === true)
  const target = owned.length === 1 ? owned[0] : defaults.length === 1 ? defaults[0] : null
  const personal = target && target.id !== workspace.id && permitted(target, 'publications')
    ? { workspaceId: target.id, name: target.name } : null
  const audience = hash([user, workspace.id, workspace.name, workspace.kind, workspace.ownerId, source, editable,
    (workspace.members ?? []).map(m => [m.accountId, m.role]).sort(), personal])
  const file = fileFor(workspace.id, 'writing-' + hash([user, project]))
  const prior = readRecord(file, null)
  const choices = prior?.audience === audience ? prior.choices :
    { guides: editable ? 'project' : 'local', preferences: 'local', devices: 'local' }
  const result = values => ({ version: 1, project, userId: user, workspaceId: workspace.id,
    choices: values, personal, editable, revision: hash([audience, values]) })
  if (action === 'options') {
    fields(body, ['action', 'project'])
    return result(choices)
  }
  if (body.revision !== result(choices).revision) fail(412, '原去向、读者或偏好已变化，请重新核对')
  if (action === 'prefer') {
    fields(body, ['action', 'project', 'revision', 'choices'])
    fields(body.choices, categories)
    const allowed = ['local', ...(editable ? ['project'] : []), ...(personal ? ['personal'] : [])]
    if (!categories.every(k => allowed.includes(body.choices[k]))) fail(400, '请选择当前可用的保存位置')
    const next = Object.fromEntries(categories.map(k => [k, body.choices[k]]))
    writeRecord(file, { audience, choices: next })
    return result(next)
  }
  if (action !== 'personal' || !personal) fail(404, '没有可用的独立个人工作区')
  fields(body, ['action', 'project', 'revision', 'opId', 'title', 'markdown', 'includeDeviceValues'])
  const { opId, title, markdown, includeDeviceValues } = body
  if (typeof markdown !== 'string' || markdown.length > 4000) fail(400, '请先整理纯文本')
  // Publish an independent personal root. Never attach the team project,
  // its name, tags, notes, members or any other source metadata to it.
  return { ...save(target, { opId, title, markdown, includeDeviceValues }), workspaceId: target.id }
}
