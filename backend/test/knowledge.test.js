import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { once } from 'node:events'

async function fixture(t) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tie-knowledge-api-'))
  process.env.TIE_DATA_DIR = data
  process.env.TIE_KNOWLEDGE_WORKSPACES = 'ws_team'
  process.env.TIE_KNOWLEDGE_FEATURES = 'catalog,publications,preview,delivery'
  process.env.TIE_APP_DATA = path.join(data, 'app')
  const { createApp } = await import('../src/app.js')
  const { store } = await import('../src/store.js')
  const { issueSession, revokeSession } = await import('../src/sessions.js')
  const jwtSecret = 'tie-knowledge-v1-testing-only-long-jwt-secret'
  const users = ['alice', 'bob', 'carol', 'dave'].map(id => ({ id, email: id + '@example.test', name: id }))
  store.saveUsers(users)
  const sessions = Object.fromEntries(users.map(u => [u.id, issueSession(u, jwtSecret)]))
  sessions.other = issueSession(users[0], jwtSecret)
  const team = { id: 'ws_team', name: 'Team', ownerId: 'alice', kind: 'team',
    members: [{ accountId: 'bob', role: 'editor' }, { accountId: 'carol', role: 'reader' }] }
  store.saveWorkspaces([team])
  if (process.env.TIE_TEST_CLI) store.saveSettings({ mcp: { enabled: true, cliPath: path.resolve(process.env.TIE_TEST_CLI) } })
  fs.mkdirSync(store.workspacePagesDir(team.id), { recursive: true })
  const server = createApp({ jwtSecret }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(data, { recursive: true, force: true })
  })
  async function call(who, route, body, expected = 200, method = body ? 'POST' : 'GET', revision) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/workspaces/ws_team/' + route, {
      method, headers: { authorization: 'Bearer ' + sessions[who].accessToken, 'content-type': 'application/json',
        ...(revision ? { 'if-match': JSON.stringify(revision) } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const result = await response.json()
    if (Array.isArray(expected)) assert(expected.includes(response.status))
    else assert.equal(response.status, expected, route + ' ' + JSON.stringify(result).slice(0, 220))
    return result
  }
  const post = (who, opId = randomUUID(), overrides = {}) => call(who, 'knowledge/publications',
    { opId, title: 'Windows 手册', markdown: 'Windows Git sync checklist', ...overrides })
  return { call, post, store, team, sessions, revokeSession, data, base: 'http://127.0.0.1:' + server.address().port }
}

test('activation is per feature and per workspace, with no authorization from the capability list', async t => {
  const { call } = await fixture(t)
  assert.equal((await call('carol', 'knowledge/capabilities')).publications, 0)
  assert.equal((await call('alice', 'knowledge/capabilities')).delivery, 1)
  process.env.TIE_KNOWLEDGE_WORKSPACES = 'ws_team2'
  assert.equal((await call('alice', 'knowledge/capabilities')).catalog, 0)
  await call('alice', 'knowledge/catalog', null, 404)
  process.env.TIE_KNOWLEDGE_WORKSPACES = 'ws_team'
  process.env.TIE_KNOWLEDGE_FEATURES = 'delivery,catalog'
  assert.equal((await call('alice', 'knowledge/capabilities')).delivery, 0)
  await call('alice', 'knowledge/redeem', {}, 404)
  await call('alice', 'knowledge/grants', {}, 404)
  await call('alice', 'knowledge/publications', {}, 404)
  await call('alice', 'knowledge/catalog')
  delete process.env.TIE_KNOWLEDGE_WORKSPACES
  delete process.env.TIE_KNOWLEDGE_FEATURES
  await call('alice', 'knowledge/catalog', null, 404)
})

test('project handbooks preserve earlier versions, visibility and exact revision on repeat writes', async t => {
  const { call, store, team, data, post } = await fixture(t)
  const { getWorkspacePage, listWorkspaceRevisions, readWorkspaceRevision } = await import('../src/workspace-pages.js')
  const { hash } = await import('../src/knowledge-catalog.js')
  const project = (await call('alice', 'knowledge/entities', { name: 'Demo', kind: 'project', visibility: 'workspace' })).id
  const parent = await post('alice')
  const { pageId } = await post('alice', randomUUID(), { parentId: parent.pageId, project, tags: ['tag'] })
  const open = (expected = 200) => call('bob', 'knowledge/handbooks', { project, pageId }, expected)
  const save = (body, expected = 200) => call('bob', 'knowledge/revisions', body, expected)
  await open(404)
  process.env.TIE_KNOWLEDGE_FEATURES += ',revisions'
  await call('carol', 'knowledge/handbooks', { project }, 404)
  assert.deepEqual((await call('bob', 'knowledge/handbooks', { project })).items.map(v => v.pageId), [pageId])
  const first = await open()
  const build = (original, markdown, mode = 'append') => ({
    project, pageId, title: original.title, markdown, revision: original.revision, mode, opId: hash(randomUUID()).slice(0, 32), includeDeviceValues: false,
  })
  const body = build(first, first.markdown + '\n\none')
  await save({ ...body, markdown: 'not appending' }, 400)
  for (const markdown of ['# wrong heading', 'secret=test', '![x](file:///y)', '/home/user/private']) {
    await save(build(first, markdown, 'revise'), 400)
  }
  await save({ ...body, revision: hash(1) }, 412)
  await call('carol', 'knowledge/revisions', body, 404)
  const [a, b] = await Promise.all([save(body), save(body)])
  assert.deepEqual(a, b)
  assert.equal(a.revision, (await open()).revision)
  await save({ ...body, markdown: body.markdown + '!' }, 409)
  await save(build(first, 'stale', 'revise'), 412)
  const history = listWorkspaceRevisions(team.id, pageId)
  assert.equal(history.length, 1)
  assert.equal(readWorkspaceRevision(team.id, pageId, history[0].id).markdown, first.markdown)
  const receipt = path.join(data, 'knowledge-v1', team.id, 'revision-' + hash(['bob', body.opId]) + '.json')
  fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(fs.readFileSync(receipt)), status: 'pending' }))
  assert.deepEqual(await save(body), a)
  assert.equal(listWorkspaceRevisions(team.id, pageId).length, 1)
  store.saveShares([{ workspaceId: team.id, rootPageId: parent.pageId, members: [{ accountId: 'dave' }] }])
  await open(404)
  await save(body, 404)
  store.saveShares([])
  const next = build(await open(), 'updated', 'revise')
  team.members.push({ accountId: 'dave', role: 'reader' })
  store.saveWorkspaces([team])
  await save(next, 412)
  assert.equal((await open()).markdown, body.markdown)
  await save({ ...next, revision: (await open()).revision })
  const saved = getWorkspacePage(team.id, pageId)
  assert.equal(saved.markdown, 'updated')
  assert.deepEqual(saved.tags, ['tag'])
  assert.equal(saved.parentId, parent.pageId)
  assert.equal((await call('alice', 'knowledge/catalog')).bindings[0].entityIds[0], project)
  assert.deepEqual(await save(body), a)
  assert.equal((await open()).markdown, 'updated')
})

test('links require explicit opt-in, original publication, unchanged readership and a current revision', async t => {
  const { call, post, store, team } = await fixture(t)
  const published = await post('bob')
  const route = 'knowledge/links/' + published.opId
  const read = (who = 'bob', expected = 200) => call(who, route, null, expected)
  const edit = (body, revision, expected) => call('bob', route, body, expected, 'PUT', revision)
  await read('bob', 404)
  process.env.TIE_KNOWLEDGE_FEATURES += ',links'
  assert.equal((await call('bob', 'knowledge/capabilities')).links, 1)
  assert.equal((await call('carol', 'knowledge/capabilities')).links, 0)
  await read('alice', 404)
  await read('carol', 404)
  const first = await read()
  const content = { title: 'Windows', markdown: 'one\ntwo\nthree' }
  await edit(content, null, 428)
  await edit({ ...content, parentId: 'pg_unrelated' }, first.revision, 400)
  await edit({ ...content, markdown: 'password=fixture' }, first.revision, 400)
  await edit({ ...content, markdown: '/home/fixture/work' }, first.revision, 409)
  await edit({ ...content, markdown: '![photo](../file)' }, first.revision, 400)
  const saved = await edit(content, first.revision, 200)
  assert.equal(saved.pageId, published.pageId)
  assert.equal(saved.markdown, content.markdown)
  assert.deepEqual(await read(), saved)
  await edit({ ...content, title: 'stale' }, first.revision, 412)
  assert.deepEqual(await edit(content, saved.revision, 200), saved)
  team.members.push({ accountId: 'dave', role: 'reader' })
  store.saveWorkspaces([team])
  await edit({ ...content, title: 'new reader' }, saved.revision, 412)
  const next = await read()
  assert.notEqual(next.audience, saved.audience)
  store.saveShares([{ workspaceId: team.id, rootPageId: published.pageId, members: [{ accountId: 'dave' }] }])
  await read('bob', 409)
  store.saveShares([])
  team.members = []
  store.saveWorkspaces([team])
  await edit(content, next.revision, 404)
})

test('project reorganization changes visible links atomically while retaining hidden bindings', async t => {
  const { call, post } = await fixture(t)
  const make = (name, visibility = 'workspace') => call('alice', 'knowledge/entities', { kind: 'project', name, visibility })
  const a = await make('A'), b = await make('B'), own = await make('Only mine', 'private')
  const hidden = await call('bob', 'knowledge/entities', { name: 'PC', kind: 'device', visibility: 'private' })
  const { emptyRevision } = await call('alice', 'knowledge/catalog')
  const items = []
  for (let i = 0; i < 2; i++) {
    const { pageId } = await post('alice')
    const { revision } = await call('alice', 'pages/' + pageId + '/bindings', { add: [a.id] }, 200, 'PATCH', emptyRevision)
    items.push({ pageId, revision })
    await call('bob', 'pages/' + pageId + '/bindings', { add: [hidden.id] }, 200, 'PATCH', revision)
  }
  const change = { from: a.id, to: b.id, fromRevision: a.revision, toRevision: b.revision, keep: false, pages: items }
  const apply = (who, args, code) => call(who, 'knowledge/project-bindings', { ...change, ...args }, code)
  await apply('bob', {}, 403)
  await apply('alice', { to: own.id, toRevision: own.revision }, 404)
  await apply('alice', { pages: [items[0], { ...items[1], revision: 'stale' }] }, 412)
  assert((await call('alice', 'knowledge/catalog')).bindings.every(b => b.entityIds.join() === a.id))
  await apply('alice', { keep: true, pages: items.slice(0, 1) }, 200)
  await apply('alice', {}, 412)
  const catalog = await call('alice', 'knowledge/catalog')
  assert.equal(catalog.bindings[0].entityIds.length, 2)
  const pages = catalog.bindings.map(({ pageId, revision }) => ({ pageId, revision }))
  await apply('alice', { pages }, 200)
  assert((await call('alice', 'knowledge/catalog')).bindings.every(row => row.entityIds.join() === b.id))
  assert((await call('bob', 'knowledge/catalog')).bindings.every(row => row.entityIds.includes(hidden.id)))
  assert(!JSON.stringify(await call('alice', 'knowledge/catalog')).includes(hidden.id))
  assert.equal((await call('alice', 'pages')).length, 2)
})

test('writing preferences and private publications are pinned to the real reader and a verified personal workspace', async t => {
  const { call, store, team } = await fixture(t)
  const mine = { id: 'ws_mine', kind: 'personal', ownerId: 'carol', name: 'My notes' }
  store.saveWorkspaces([team, mine])
  fs.mkdirSync(store.workspacePagesDir(mine.id), { recursive: true })
  const { id: project } = await call('alice', 'knowledge/entities', { name: 'Sync', kind: 'project', visibility: 'workspace' })
  const plan = (user, args = {}, code) => call(user, 'knowledge/writing', { action: 'options', project, ...args }, code)
  await plan('carol', {}, 404)
  process.env.TIE_KNOWLEDGE_FEATURES += ',writing'
  assert.equal((await plan('carol')).personal, null)
  process.env.TIE_KNOWLEDGE_WORKSPACES += ',ws_mine'
  const reader = await plan('carol')
  assert.equal(reader.editable, false)
  assert.equal(reader.personal.workspaceId, mine.id)
  assert.equal((await plan('alice')).personal, null)
  const admin = await plan('alice')
  assert.equal(admin.choices.guides, 'project')
  const prefer = { action: 'prefer', choices: { ...reader.choices, preferences: 'personal' }, revision: reader.revision }
  await plan('carol', { ...prefer, choices: { ...prefer.choices, guides: 'project' } }, 400)
  await plan('carol', { ...prefer, path: 'C:\\Test' }, 400)
  const next = await plan('carol', prefer)
  assert.deepEqual(await plan('carol'), next)
  await plan('carol', prefer, 412)
  assert.deepEqual(await plan('alice'), admin)
  const text = { action: 'personal', revision: next.revision, opId: randomUUID(),
    title: '习惯', markdown: '请先概述结论', includeDeviceValues: false }
  await plan('alice', text, 412)
  await plan('dave', text, 404)
  await plan('carol', { ...text, markdown: 'C:\\Test' }, 400)
  await plan('carol', { ...text, workspaceId: team.id }, 400)
  const saved = await plan('carol', text)
  assert.deepEqual(await plan('carol', text), saved)
  assert.equal(saved.workspaceId, mine.id)
  const { listWorkspacePages } = await import('../src/workspace-pages.js')
  assert.equal(listWorkspacePages(team.id).length, 0)
  const pages = listWorkspacePages(mine.id)
  assert.equal(pages.length, 1)
  assert.equal(pages[0].id, saved.pageId)
  assert(!JSON.stringify(pages).includes(project))
  store.saveWorkspaces([team, { ...mine, name: 'New' }])
  await plan('carol', text, 412)
  assert.equal((await plan('carol')).choices.preferences, 'local')
})

test('personal filters verify every workspace on read and cannot be widened by revocation or stale writes', async t => {
  const { call, store, team } = await fixture(t)
  const { createEntity } = await import('../src/knowledge-catalog.js')
  const other = { ...team, id: 'ws_other', ownerId: 'carol', members: [{ accountId: 'alice', role: 'reader' }] }
  store.saveWorkspaces([team, other])
  process.env.TIE_KNOWLEDGE_WORKSPACES += ',ws_other'
  const project = { name: 'Tie', kind: 'project', visibility: 'workspace' }
  const first = await call('alice', 'knowledge/entities', project)
  const second = createEntity(other, 'carol', project)
  const hidden = createEntity(other, 'carol', { ...project, visibility: 'private' })
  const path = 'knowledge/filters'
  const input = { name: '跨库资料', all: false, references: [
    { workspaceId: team.id, entityId: first.id }, { workspaceId: other.id, entityId: second.id },
  ] }
  const { revision } = await call('alice', path)
  const write = (args, status) => call('alice', path, { ...input, ...args }, status, 'POST', revision)
  await write({ name: 'C:\\User' }, 400)
  await write({ references: [{ workspaceId: team.id, entityId: randomUUID() }] }, 400)
  await write({ references: [input.references[0], { workspaceId: other.id, entityId: hidden.id }] }, 404)
  await write({ references: [input.references[1]] }, 404)
  const result = await write({}, 200)
  assert.deepEqual(result, await call('other', path))
  assert.equal((await call('bob', path)).filters.length, 0)
  await write({}, 412)
  store.saveWorkspaces([team, { ...other, members: [] }])
  const unavailable = await call('alice', path)
  const { id } = result.filters[0]
  assert.deepEqual(unavailable.filters, [{ id, unavailable: true }])
  await call('alice', path + '/' + id, null, 412, 'DELETE', result.revision)
  assert.deepEqual((await call('alice', path + '/' + id, null, 200, 'DELETE', unavailable.revision)).filters, [])
  await write({}, 404)
  await call('dave', path, null, 404)
  await call('dave', 'knowledge/review', null, 404)
})

test('catalog isolates private aliases, keeps stable projects and rejects stale relation writes', async t => {
  const { call, post } = await fixture(t)
  const { pageId } = await post('alice')
  const project = await call('alice', 'knowledge/entities', { name: 'Tie', kind: 'project', visibility: 'workspace' })
  await call('bob', 'knowledge/entities', { name: 'Tie', kind: 'project', visibility: 'workspace' }, 403)
  const hidden = await call('alice', 'knowledge/entities', { name: 'private-machine-42', kind: 'device', visibility: 'private' })
  const { emptyRevision } = await call('alice', 'knowledge/catalog')
  const route = 'pages/' + pageId + '/bindings'
  await call('alice', route, { add: [project.id] }, 428, 'PATCH')
  const shared = await call('alice', route, { add: [project.id] }, 200, 'PATCH', emptyRevision)
  const before = await call('bob', 'knowledge/catalog')
  await call('alice', route, { add: [hidden.id] }, 200, 'PATCH', shared.revision)
  await call('alice', route, { remove: [project.id] }, 412, 'PATCH', shared.revision)
  const bob = await call('bob', 'knowledge/catalog')
  assert.deepEqual(before, bob)
  assert(!JSON.stringify(bob).includes(hidden.id))
  assert(!JSON.stringify(bob).includes(hidden.name))
  await call('carol', route, { remove: [project.id] }, 404, 'PATCH', shared.revision)
  await call('dave', 'knowledge/catalog', undefined, 404)
  const updated = await call('alice', 'knowledge/entities/' + project.id, { name: 'Tie 2' }, 200, 'PATCH', project.revision)
  assert.equal(project.id, updated.id)
  const page = await call('alice', 'pages/' + pageId)
  assert(!JSON.stringify(page).includes(hidden.id))
  const { saveWorkspacePage } = await import('../src/workspace-pages.js')
  saveWorkspacePage('ws_team', { ...page, markdown: 'old editor', tags: [] }, page.updatedAt)
  assert.equal((await call('alice', 'knowledge/catalog')).bindings[0].entityIds.length, 2)
  await call('bob', route, { remove: [project.id] }, 200, 'PATCH', shared.revision)
  assert.deepEqual((await call('alice', 'knowledge/catalog')).bindings[0].entityIds, [hidden.id])
})

test('a page share grants no catalog or delivery rights and workspace deletion removes private sidecars', async t => {
  const { call, post, store, team, sessions, base, data } = await fixture(t)
  const personal = { ...team, kind: 'personal', members: [] }
  store.saveWorkspaces([personal])
  const { pageId } = await post('alice')
  const hidden = await call('alice', 'knowledge/entities', { kind: 'device', name: 'only-here', visibility: 'private' })
  const { emptyRevision } = await call('alice', 'knowledge/catalog')
  await call('alice', 'pages/' + pageId + '/bindings', { add: [hidden.id] }, 200, 'PATCH', emptyRevision)
  const { shareForPage, addShareMember } = await import('../src/shares.js')
  const share = shareForPage('alice', personal, pageId)
  addShareMember(share.id, 'dave', 'editor')
  const page = await call('dave', 'pages/' + pageId)
  for (const value of [hidden.id, hidden.name]) assert(!JSON.stringify(page).includes(value))
  for (const action of ['catalog', 'projects', 'capabilities']) {
    const error = await call('dave', 'knowledge/' + action, null, 404)
    for (const value of [hidden.id, hidden.name]) assert(!JSON.stringify(error).includes(value))
  }
  await call('dave', 'knowledge/preview', { root: pageId, query: 'Windows' }, 404)
  await call('dave', 'pages/' + pageId + '/bindings', { add: [hidden.id] }, 404, 'PATCH', emptyRevision)
  const folder = path.join(data, 'knowledge-v1', team.id)
  assert.equal(fs.existsSync(folder), true)
  const removed = await fetch(base + '/api/v1/workspaces/' + team.id, {
    method: 'DELETE', headers: { authorization: 'Bearer ' + sessions.alice.accessToken },
  })
  assert.equal(removed.status, 204)
  assert.equal(fs.existsSync(folder), false)
  await call('alice', 'knowledge/catalog', null, 404)
})

test('publication receipt survives response loss, concurrent retries and a pending crash record', async t => {
  const { call, post, data } = await fixture(t)
  const opId = randomUUID()
  const [a,b] = await Promise.all([post('alice', opId), post('alice', opId)])
  assert.deepEqual(a, b)
  assert.equal(a.status, 'saved')
  assert.deepEqual(await call('alice', 'knowledge/publications/' + opId), a)
  await call('bob', 'knowledge/publications/' + opId, undefined, 404)
  const input = { opId, title: 'Title', markdown: 'Changed' }
  await call('alice', 'knowledge/publications', input, 409)
  for (const markdown of ['token=example-value', '![image](file://demo)', 'C:\\Demo\\Tie']) {
    await call('alice', 'knowledge/publications', { ...input, opId: randomUUID(), markdown }, 400)
  }
  const dir = path.join(data, 'knowledge-v1', 'ws_team')
  const file = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('publication-')))
  const stored = JSON.parse(fs.readFileSync(file))
  fs.writeFileSync(file, JSON.stringify({ ...stored, status: 'pending' }))
  assert.deepEqual(await post('alice', opId), a)
  assert.equal((await call('alice', 'pages')).length, 1)
  await post('alice', randomUUID(), { markdown: 'C:\\Demo\\Tie', includeDeviceValues: true })
  const project = await call('alice', 'knowledge/entities', { name: 'Handbook', kind: 'project', visibility: 'workspace' })
  const unpublished = await call('alice', 'knowledge/entities', { name: 'Personal', kind: 'project', visibility: 'private' })
  await call('bob', 'knowledge/publications', { ...input, opId: randomUUID(), project: unpublished.id }, 404)
  const delivery = { ...input, opId: randomUUID(), project: project.id }
  const page = await call('bob', 'knowledge/publications', delivery)
  assert.equal((await call('alice', 'knowledge/catalog')).bindings.find(r => r.pageId === page.pageId).entityIds[0], project.id)
  await call('bob', 'knowledge/publications', { ...delivery, project: undefined }, 409)
  const reserved = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('publication-')
    && JSON.parse(fs.readFileSync(path.join(dir, name))).opId === delivery.opId))
  const original = JSON.parse(fs.readFileSync(reserved))
  // A process that stopped between reserving an ID and writing the page must resume with the reserved ID.
  const { hash } = await import('../src/knowledge-catalog.js')
  const reservedId = 'pg_aaaabbbbccccdddd', newOperation = randomUUID()
  const pendingFile = path.join(dir, 'publication-' + hash(['bob', newOperation]) + '.json')
  fs.writeFileSync(pendingFile, JSON.stringify({ ...original, opId: newOperation, pageId: reservedId, status: 'pending' }))
  assert.equal((await call('bob', 'knowledge/publications', { ...delivery, opId: newOperation })).pageId, reservedId)
  fs.writeFileSync(reserved, JSON.stringify({ ...original, status: 'pending' }))
  assert.deepEqual(await call('bob', 'knowledge/publications', delivery), page)
  assert.equal((await call('alice', 'pages')).length, 4)
  process.env.TIE_KNOWLEDGE_FEATURES = 'publications'
  await call('bob', 'knowledge/publications', { ...delivery, opId: randomUUID() }, 404)
})


test('joint Tie and Commons desktop flow with authenticated host reader and real Rust search',
  { skip: !process.env.TIE_TEST_CLI || !process.env.TIE_TEST_COMMONS_ROOT, timeout: 90000 }, async t => {
    const { createRequire } = await import('node:module')
    const load = createRequire(path.resolve(process.env.TIE_TEST_COMMONS_ROOT, 'package.json'))
    const verify = load('./tests/fixtures/tie-knowledge-flow.cjs')
    const f = await fixture(t)
    process.env.TIE_KNOWLEDGE_FEATURES += ',assist,delegation,revisions,writing,lookup'
    process.env.TIE_KNOWLEDGE_WORKSPACES += ',ws_private'
    f.store.saveWorkspaces([f.team, { id: 'ws_private', ownerId: 'alice', name: 'Private', kind: 'personal' }])
    fs.mkdirSync(f.store.workspacePagesDir('ws_private'), { recursive: true })
    await verify(t, f)
    const { listWorkspacePages } = await import('../src/workspace-pages.js')
    const notes = listWorkspacePages('ws_private')
    assert.equal(notes.length, 1)
    assert.equal(notes[0].markdown, 'My preference')
  })


async function transferable(f) {
  const { call, post } = f
  const { id: project } = await call('alice', 'knowledge/entities', { name: 'Shared project', kind: 'project', visibility: 'workspace' })
  const { emptyRevision } = await call('alice', 'knowledge/catalog')
  const { pageId } = await post('alice')
  await call('alice', 'pages/' + pageId + '/bindings', { add: [project] }, 200, 'PATCH', emptyRevision)
  const path = 'pages/' + pageId + '/knowledge/' + project + '?visibility='
  const verify = async (transfer, who = 'alice', visibility = 'workspace', status = 200) => {
    const info = await call(who, path + visibility)
    return call(who, path + visibility, {
      key: 'sync.git', value: 'required', state: 'verified', evidence: 'project checks', appliesTo: [], transfer,
      validUntil: new Date(Date.now() + 86400000).toISOString(),
    }, status, 'PATCH', info.revision)
  }
  const preview = (who = 'alice') => call(who, 'knowledge/preview', { project, query: 'Windows' })
  return { project, pageId, verify, preview }
}

test('group cards require every human login, fresh server roster and workspace authorization for this exact version',
  { skip: !process.env.TIE_TEST_CLI, timeout: 90000 }, async t => {
    const f = await fixture(t)
    const { call, store, team } = f
    const { createServer } = await import('node:http')
    const secret = randomUUID(), tickets = new Map()
    let revision = 'c'.repeat(64)
    const members = ['a'.repeat(64), 'b'.repeat(64)]
    const server = createServer(async (req, res) => {
      if (req.url !== '/v2/knowledge/group-roster' || req.headers.authorization !== 'Bearer ' + secret) return res.writeHead(403).end()
      let raw = ''
      for await (const chunk of req) raw += chunk
      const { ticket, challenge, scope } = JSON.parse(raw)
      const row = tickets.get(ticket)
      tickets.delete(ticket)
      if (!row || row.challenge !== challenge || row.scope !== scope) return res.writeHead(403).end()
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ version: 1, challenge, room: 'f'.repeat(64), revision, members, caller: row.caller }))
    }).listen(0,'127.0.0.1')
    await once(server, 'listening')
    const defaults = [process.env.TIE_KNOWLEDGE_COMMONS_KEY,process.env.TIE_KNOWLEDGE_COMMONS_URL]
    t.after(async () => {
      for (const [index, key] of ['TIE_KNOWLEDGE_COMMONS_KEY','TIE_KNOWLEDGE_COMMONS_URL'].entries()) {
        if (defaults[index] === undefined) delete process.env[key]
        else process.env[key] = defaults[index]
      }
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    })
    process.env.TIE_KNOWLEDGE_FEATURES += ',groups'
    process.env.TIE_KNOWLEDGE_COMMONS_KEY = secret
    process.env.TIE_KNOWLEDGE_COMMONS_URL = 'http://outside.test'
    assert.equal((await call('alice','knowledge/capabilities')).groups, 0)
    process.env.TIE_KNOWLEDGE_COMMONS_URL = 'http://127.0.0.1:' + server.address().port
    const { pageId, verify, preview } = await transferable(f)
    await verify(['group'])
    const request = async (who, action, extra = {}, caller = who === 'alice' ? members[0] : members[1]) => {
      const { challenge, scope } = await call(who,'knowledge/groups/challenge',{ action })
      const ticket = randomUUID().replaceAll('-', '').repeat(2)
      tickets.set(ticket, { challenge, scope, caller })
      return { action, ticket, challenge, ...extra }
    }
    const group = async (who, action, extra, expected, caller) => call(who, 'knowledge/groups', await request(who, action, extra, caller), expected)
    const offer = async () => ({ previewId: (await preview()).previewId, selected: [pageId],
      audience: (await group('alice', 'status')).audience })
    const join = await request('alice','join')
    await call('other','knowledge/groups',join,409)
    assert.equal((await call('alice','knowledge/groups',join)).ready,false)
    await call('alice','knowledge/groups',join,409)
    await group('alice','share',await offer(),409)
    await group('alice','join',{},409,members[1])
    await group('bob','join',{ members },400)
    assert.equal((await group('bob','join')).ready,true)
    const card = await group('alice','share',await offer())
    const { cardId } = card
    const list = await group('bob','status')
    assert.equal(list.cards[0].cardId,cardId)
    assert(!JSON.stringify(list).includes('Windows'))
    const content = await group('bob','read',{cardId})
    assert.match(content.items[0].excerpt,/Windows/)
    assert(!JSON.stringify(content).includes(pageId))
    await group('bob','revoke',{cardId},409)
    await group('alice','revoke',{cardId})
    await group('bob','read',{cardId},409)
    const next = await group('alice','share',await offer())
    await group('bob','leave')
    await group('bob','join')
    await group('bob','read',{cardId:next.cardId},409)
    const old = await group('alice','share',await offer())
    const pendingShare = await offer()
    revision = 'd'.repeat(64)
    assert.equal((await group('alice','status')).confirmed,0)
    await group('alice','join')
    await group('bob','join')
    await group('bob','read',{cardId:old.cardId},409)
    await group('alice','share',pendingShare,409)
    const changed = await group('alice','share',await offer())
    await verify([])
    await group('bob','read',{cardId:changed.cardId},409)
    await verify(['group'])
    const final = await group('alice','share',await offer())
    store.saveWorkspaces([{...team,members:team.members.filter(m => m.accountId !== 'bob')}])
    store.saveWorkspaces([team])
    await group('bob','join')
    await group('bob','read',{cardId:final.cardId},409)
  })

test('disposable Commons PostgreSQL API and Tie share only live authorized human group cards',
  { skip: !process.env.TIE_TEST_CLI || !process.env.TIE_TEST_COMMONS_ROOT ||
          !process.env.TIE_TEST_COMMONS_PG_BIN || !process.env.TIE_TEST_COMMONS_EXE, timeout: 180000 }, async t => {
    const { createRequire } = await import('node:module')
    const load = createRequire(path.resolve(process.env.TIE_TEST_COMMONS_ROOT, 'package.json'))
    const run = load('./tests/fixtures/tie-knowledge-group.cjs')
    const f = await fixture(t)
    process.env.TIE_KNOWLEDGE_FEATURES += ',groups'
    await run(f, transferable)
  })

test('only registered on-site checks can be requested, without exposing observations or enabling transfers',
  { skip: !process.env.TIE_TEST_CLI }, async t => {
    const f = await fixture(t)
    process.env.TIE_KNOWLEDGE_FEATURES += ',assist,delegation'
    const { call } = f
    const { project, pageId, preview } = await transferable(f)
    const route = 'pages/' + pageId + '/knowledge/' + project + '?visibility=workspace'
    const patch = async (requirements, expected, transfer = []) => call('alice', route, {
      key: 'sync', value: 'required', state: 'verified', evidence: 'fixture checks', appliesTo: [],
      validUntil: new Date(Date.now() + 86400000).toISOString(), transfer, requirements,
    }, expected, 'PATCH', (await call('alice', route)).revision)
    for (const invalid of [['project.root.path'], ['run'], ['sync.git.status', 'sync.git.status'], ['C:/temp'], [{ command: 'echo' }]]) {
      await patch(invalid, 400)
    }
    const checks = ['project.root.status', 'sync.git.status']
    await patch(checks, 400, ['consult'])
    await patch(checks, 200)
    const entry = (await preview('bob')).items[0]
    assert.deepEqual(entry.requirements, checks)
    assert.equal(entry.deliverable, true)
    assert.equal(entry.allowConsult, undefined)
    assert(!Object.hasOwn(entry, 'observation'))
    await patch([], 200)
    assert.equal((await preview('bob')).items[0].requirements, undefined)
  })

test('consultation requires explicit permission, same-login consent and a fresh verified project excerpt',
  { skip: !process.env.TIE_TEST_CLI, timeout: 90000 }, async t => {
    const f = await fixture(t)
    const { call } = f
    const { pageId, verify, preview } = await transferable(f)
    await verify(['consult'], 'alice', 'workspace', 403)
    await call('alice', 'knowledge/delegate', {}, 404)
    process.env.TIE_KNOWLEDGE_FEATURES += ',delegation'
    await verify(['consult'], 'bob', 'workspace', 403)
    await verify(['consult'], 'alice', 'private', 403)
    await verify([])
    const send = (who, { previewId }, expected) => call(who, 'knowledge/delegate',
      { previewId, selected: [pageId], audience: 'a'.repeat(64) }, expected)
    await send('bob', await preview('bob'), 409)
    await verify(['consult'])
    const first = await preview()
    assert.equal(first.items[0].allowConsult, true)
    assert(!first.items[0].allowGroup)
    await send('other', first, 400)
    await send('bob', first, 409)
    const result = await send('alice', first, 200)
    assert.deepEqual(Object.keys(result.items[0]).sort(), ['excerpt', 'id', 'title'])
    await send('alice', first, 409)
    const revoked = await preview('bob')
    await verify([])
    await send('bob', revoked, 409)
    await verify(['consult'])
    const last = await preview('carol')
    const attempts = await Promise.all([send('carol', last, [200,409]), send('carol', last, [200,409])])
    assert.equal(attempts.filter(r => r.items).length, 1)
  })

test('project suggestions use only the authorized vocabulary, suppress duplicate excerpts and preserve scope',
  { skip: !process.env.TIE_TEST_CLI, timeout: 90000 }, async t => {
    const { call, post } = await fixture(t)
    const { id: project } = await call('alice', 'knowledge/entities', { name: 'Project', kind: 'project', visibility: 'private' })
    const { emptyRevision } = await call('alice', 'knowledge/catalog')
    await post('alice', randomUUID(), { title: 'Unrelated', markdown: 'sensitiveoutside' })
    for (const markdown of ['Windows git sync procedure', 'Windows git sync procedure', '/home/fixture/private-only']) {
      const { pageId } = await post('alice', randomUUID(), { markdown, includeDeviceValues: true })
      await call('alice', 'pages/' + pageId + '/bindings', { add: [project] }, 200, 'PATCH', emptyRevision)
    }
    await call('alice','knowledge/topics',{ project },404)
    process.env.TIE_KNOWLEDGE_FEATURES += ',assist'
    await call('bob', 'knowledge/topics', { project }, 404)
    const { terms } = await call('alice','knowledge/topics',{ project })
    assert(terms.includes('windows') && terms.includes('git'))
    assert(!terms.includes('sensitiveoutside') && !terms.includes('fixture'))
    const assisted = { project, query: 'git windows', suggest: true }
    const matches = await call('alice','knowledge/preview',assisted)
    assert.equal(matches.items.length, 1)
    await call('alice','knowledge/preview',{...assisted, query:'privateuserinput'},400)
    await call('alice','knowledge/preview',{...assisted, query:'git /home/fixture'},400)
    await call('alice','knowledge/preview',{...assisted, project:undefined,root:matches.items[0].id},400)
  })

test('project and condition groups restrict the Rust search before ranking and are checked again on redemption',
  { skip: !process.env.TIE_TEST_CLI, timeout: 90000 }, async t => {
    const { call, post } = await fixture(t)
    const entity = (name, kind, visibility = 'workspace') => call('alice', 'knowledge/entities', { name, kind, visibility })
    const p = await entity('Tie', 'project')
    const other = await entity('Tie', 'project')
    const win = await entity('Windows', 'platform'), linux = await entity('Linux', 'platform')
    const testEnv = await entity('test', 'environment'), prod = await entity('production', 'environment')
    const hidden = await entity('personal', 'device', 'private')
    const { emptyRevision } = await call('alice', 'knowledge/catalog')
    const link = async (ids, text) => {
      const { pageId } = await post('alice', randomUUID(), { title: 'Manual', markdown: text + ' troubleshooting' })
      const route = 'pages/' + pageId + '/bindings'
      const result = await call('alice', route, { add: ids }, 200, 'PATCH', emptyRevision)
      return { ...result, route }
    }
    const ok = await link([p.id, win.id, testEnv.id], 'system')
    const live = await link([p.id, win.id, prod.id], 'Windows')
    await link([other.id, linux.id, prod.id], 'another')
    for (let i=0; i<26; i++) await post('alice', randomUUID(), { title: 'troubleshooting unrelated ' + i, markdown: 'troubleshooting' })
    const filter = { project: p.id, query: 'troubleshooting', groups: [[win.id, testEnv.id], [linux.id, prod.id]] }
    const query = args => call('bob', 'knowledge/query', { version: 1, ...args })
    assert.deepEqual((await query(filter)).items.map(i => i.id), [ok.pageId])
    assert.deepEqual((await query({ ...filter, groups: [[win.id, prod.id]] })).items.map(i => i.id), [live.pageId])
    assert.deepEqual((await query({ ...filter, groups: [[linux.id]] })).items, [])
    assert.deepEqual((await query({ ...filter, root: live.pageId })).items, [])
    assert.equal((await call('bob', 'knowledge/projects')).projects.length, 2)
    for (const extra of [{ groups: [] }, { groups: [[hidden.id]] }, { groups: [[]] }, { groups: null }, { unknown: true }]) {
      await call('bob', 'knowledge/preview', { ...filter, ...extra }, 400)
    }
    const { previewId } = await call('alice', 'knowledge/preview', filter)
    const audience = 'a'.repeat(64)
    const { grantId } = await call('alice', 'knowledge/grants', { previewId, selected: [ok.pageId], audience })
    await call('alice', ok.route, { remove: [testEnv.id] }, 200, 'PATCH', ok.revision)
    await call('alice', 'knowledge/redeem', { grantId, audience }, 409)
  })

test('conflicts consider the complete visible project, including private evidence outside the top three',
  { skip: !process.env.TIE_TEST_CLI, timeout: 90000 }, async t => {
    const { call, post, team } = await fixture(t)
    const { id: project } = await call('alice', 'knowledge/entities', { name: 'Sync', kind: 'project', visibility: 'workspace' })
    const { emptyRevision } = await call('alice', 'knowledge/catalog')
    const term = (field, value) => ({ field, op: 'eq', value })
    const appliesTo = [[term('target.platform', 'Windows'), term('project.environment', 'test')],
      [term('target.platform', 'Linux'), term('project.environment', 'production')]]
    const content = { state: 'verified', key: 'sync.git', value: 'required', appliesTo,
      evidence: 'integration checklist', validUntil: new Date(Date.now() + 86400000).toISOString() }
    const proof = (id, visibility = 'workspace') => 'pages/' + id + '/knowledge/' + project + '?visibility=' + visibility
    async function create(negative) {
      const { pageId } = await post('alice', randomUUID(), negative ? { title: 'Other', markdown: 'Different evidence' } : {})
      await call('alice', 'pages/' + pageId + '/bindings', { add: [project] }, 200, 'PATCH', emptyRevision)
      const route = proof(pageId, negative ? 'private' : 'workspace')
      const initial = await call('alice', route)
      assert.equal(initial.state, 'reference')
      assert.equal((await call('bob', proof(pageId))).canVerify, false)
      await call('bob', proof(pageId), content, 403, 'PATCH', (await call('bob', proof(pageId))).revision)
      await call('alice', route, { ...content, evidence: 'C:\\Test' }, 400, 'PATCH', initial.revision)
      await call('alice', route, { ...content, appliesTo: [[]] }, 400, 'PATCH', initial.revision)
      const state = await call('alice', route, { ...content, value: negative ? 'optional' : 'required' }, 200, 'PATCH', initial.revision)
      assert.equal(state.state, 'verified')
      await call('alice', route, content, 412, 'PATCH', initial.revision)
      return pageId
    }
    const first = await create(false)
    await create(false)
    await create(false)
    const context = { 'target.platform': 'Windows', 'project.environment': 'test' }
    const filter = { project, query: 'Windows', context }
    const read = (user, args = filter) => call(user, 'knowledge/preview', args)
    const audience = 'f'.repeat(64)
    const { previewId, items } = await read('alice')
    assert.equal(items.length, 3)
    assert(items.every(i => i.reviewState === 'verified' && i.applies === 'yes' && i.deliverable))
    const { grantId } = await call('alice', 'knowledge/grants', { previewId, selected: [first], audience })
    const before = await read('bob')
    const negative = await create(true)
    const checks = await call('alice', 'knowledge/review')
    assert.equal(checks.items.length, 4)
    assert(checks.items.every(i => i.reason === 'conflict' && i.projectId === project))
    assert(!JSON.stringify(checks).includes('optional'))
    assert.deepEqual((await call('bob', 'knowledge/review')).items, [])
    const conflicts = await read('alice')
    assert.equal(conflicts.items.length, 3)
    assert(conflicts.items.every(i => i.reviewState === 'conflict' && !i.deliverable && !i.verifiedAt))
    assert(!JSON.stringify(conflicts).includes(negative))
    const explain = (who, expected) => call(who, 'knowledge/conflicts', { previewId: conflicts.previewId, pageId: first }, expected)
    for (const other of ['bob', 'other']) await explain(other, 409)
    const { sources } = await explain('alice')
    assert.equal(sources.length, 2)
    assert.equal(sources[1].id, negative)
    assert.equal(sources[1].value, 'optional')
    assert(!JSON.stringify(sources).includes('Different evidence'))
    await call('alice', 'knowledge/grants', { previewId: conflicts.previewId, selected: [first], audience }, 409)
    await call('other', 'knowledge/redeem', { grantId, audience }, 409)
    assert.deepEqual((await read('bob')).items, before.items)
    assert.equal((await call('bob', proof(negative, 'private'))).state, 'reference')
    const other = await read('bob', { ...filter, context: { ...context, 'project.environment': 'production' } })
    assert(other.items.every(i => i.applies === 'no' && !i.deliverable))
    const missing = await read('alice', { project, query: 'Windows', context: { 'executor.platform': 'Windows' } })
    assert(missing.items.every(i => i.applies === 'unknown' && !i.deliverable))
    await call('alice', 'knowledge/preview', { ...filter, context: { 'unknown': 'test' } }, 400)
    await call('alice', 'knowledge/preview', { root: first, query: 'Windows', context }, 400)
    const { saveWorkspacePage, getWorkspacePage } = await import('../src/workspace-pages.js')
    saveWorkspacePage(team.id, { ...getWorkspacePage(team.id, negative), markdown: 'Correction' })
    assert.equal((await call('alice', proof(negative, 'private'))).state, 'changed')
    await explain('alice', 409)
    assert.deepEqual((await call('alice', 'knowledge/review')).items, [{ pageId: negative, projectId: project, reason: 'changed' }])
    assert((await read('alice')).items.every(i => i.reviewState === 'verified'))
    saveWorkspacePage(team.id, { ...getWorkspacePage(team.id, first), markdown: 'Updated Windows data' })
    assert.equal((await read('bob')).items.find(item => item.id === first).deliverable, false)
  })

test('hybrid project preview returns a translated match and excludes a better match outside the project',
  { skip: !process.env.TIE_TEST_CLI || !!process.env.TIE_EMBEDDING_MODEL, timeout: 90000 }, async t => {
    const { call, post } = await fixture(t)
    const { id: project } = await call('alice', 'knowledge/entities', {
      name: 'Operations', kind: 'project', visibility: 'workspace',
    })
    const { emptyRevision } = await call('alice', 'knowledge/catalog')
    const { pageId } = await post('alice', randomUUID(), { title: 'Runbook', markdown: 'database backup' })
    await call('alice', 'pages/' + pageId + '/bindings', { add: [project] }, 200, 'PATCH', emptyRevision)
    const query = '如何备份数据库'
    const outside = await post('alice', randomUUID(), { title: query, markdown: 'outside scope' })
    const preview = await call('alice', 'knowledge/preview', { query, project })
    assert.deepEqual(preview.items.map(row => row.id), [pageId])
    assert.equal(preview.items[0].excerpt, 'database backup')
    assert(!JSON.stringify(preview).includes(outside.pageId))
  })

test('on-demand lookup is limited to a redeemed selection, worker login and unchanged sources',
  { skip: !process.env.TIE_TEST_CLI, timeout: 90000 }, async t => {
    const { call, post, sessions, revokeSession, team } = await fixture(t)
    const { pageId } = await post('alice')
    await post('alice', randomUUID(), { title: 'Other', markdown: 'Windows other page' })
    const audience = 'a'.repeat(64)
    const choose = async () => {
      const { previewId } = await call('alice', 'knowledge/preview', { query: 'Windows', root: pageId })
      return { previewId, selected: [pageId], audience, lookup: true }
    }
    const selection = await choose()
    assert.equal((await call('alice', 'knowledge/capabilities')).lookup, 0)
    await call('alice', 'knowledge/grants', selection, 400)
    process.env.TIE_KNOWLEDGE_FEATURES += ',lookup'
    assert.equal((await call('alice', 'knowledge/capabilities')).lookup, 1)
    const redeem = async input => {
      const { grantId } = await call('alice', 'knowledge/grants', input)
      const ticket = await call('other', 'knowledge/redeem', { grantId, audience })
      assert.deepEqual(Object.keys(ticket).sort(), ['lookupId', 'version'])
      await call('other', 'knowledge/redeem', { grantId, audience }, 409)
      return { lookupId: ticket.lookupId, audience }
    }
    const token = await redeem(selection)
    const read = (body, expected, who = 'other') => call(who, 'knowledge/lookup', body, expected)
    await read(token, 409, 'alice')
    await read(token, 409, 'bob')
    await read({ ...token, audience: 'b'.repeat(64) }, 409)
    await read({ ...token, query: 'Other' }, 400)
    await read({ ...token, selected: [pageId] }, 400)
    const concurrent = await Promise.all([1, 2].map(() => read(token, [200, 409])))
    assert.equal(concurrent.filter(reply => reply.items?.length === 1).length, 1)
    for (let i = 0; i < 2; i++) {
      const { items } = await read(token)
      assert.deepEqual(items.map(row => row.id), [pageId])
      assert.match(items[0].excerpt, /Windows Git/)
    }
    await read(token, 409)
    const stale = await redeem(await choose())
    const { saveWorkspacePage, getWorkspacePage } = await import('../src/workspace-pages.js')
    const page = getWorkspacePage(team.id, pageId)
    saveWorkspacePage(team.id, { ...page, markdown: 'Windows updated' })
    await read(stale, 409)
    saveWorkspacePage(team.id, page)
    await read(stale, 409)
    const revoked = await redeem(await choose())
    revokeSession(sessions.alice.refreshToken)
    await read(revoked, 409)
  })

test('real search and one-time delivery are bound to a private preview, project, recipient and live sessions',
  { skip: !process.env.TIE_TEST_CLI, timeout: 90000 }, async t => {
    const { call, post, sessions, revokeSession, store, team } = await fixture(t)
    const { pageId } = await post('alice')
    await post('alice', randomUUID(), { title: 'Outside', markdown: 'Windows outside private root' })
    const args = { query: 'Windows', root: pageId }
    const audience = 'a'.repeat(64)
    await call('alice', 'knowledge/preview', { query: 'Windows' }, 400)
    await call('alice', 'knowledge/preview', { ...args, query: 'C:\\Users\\Demo' }, 400)
    async function select(query = args, who = 'alice') {
      const { previewId, items } = await call(who, 'knowledge/preview', query)
      assert.deepEqual(items.map(item => item.id), [pageId])
      assert(!JSON.stringify(items).includes('storageSource'))
      return call(who, 'knowledge/grants', { previewId, selected: [pageId], audience })
    }
    const token = { grantId: (await select()).grantId, audience }
    await call('bob', 'knowledge/redeem', token, 409)
    await call('alice', 'knowledge/redeem', { ...token, audience: 'b'.repeat(64) }, 409)
    const results = await Promise.all([1, 2].map(() => call('other', 'knowledge/redeem', token, [200, 409])))
    assert.equal(results.filter(result => result.items?.length === 1).length, 1)
    const view = await call('alice', 'views', { title: 'Scoped', anchors: [pageId], linkDepth: 0 }, 201)
    const v = await select({ query: 'Windows', view: view.id })
    await call('other', 'knowledge/redeem', { grantId: v.grantId, audience })
    const member = await select(args, 'bob')
    store.saveWorkspaces([{ ...team, members: [] }])
    await call('bob', 'knowledge/redeem', { grantId: member.grantId, audience }, 404)
    store.saveWorkspaces([team])
    await call('bob', 'knowledge/redeem', { grantId: member.grantId, audience }, 409)
    const stale = await select()
    const { saveWorkspacePage, getWorkspacePage } = await import('../src/workspace-pages.js')
    saveWorkspacePage(team.id, { ...getWorkspacePage(team.id, pageId), markdown: 'Windows updated' })
    await call('other', 'knowledge/redeem', { grantId: stale.grantId, audience }, 409)
    const revoked = await select()
    revokeSession(sessions.alice.refreshToken)
    await call('other', 'knowledge/redeem', { grantId: revoked.grantId, audience }, 409)
    await call('alice', 'knowledge/catalog', undefined, 401)
  })
