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
    await verify(t, await fixture(t))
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
    const conflicts = await read('alice')
    assert.equal(conflicts.items.length, 3)
    assert(conflicts.items.every(i => i.reviewState === 'conflict' && !i.deliverable && !i.verifiedAt))
    assert(!JSON.stringify(conflicts).includes(negative))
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
    assert((await read('alice')).items.every(i => i.reviewState === 'verified'))
    saveWorkspacePage(team.id, { ...getWorkspacePage(team.id, first), markdown: 'Updated Windows data' })
    assert.equal((await read('bob')).items.find(item => item.id === first).deliverable, false)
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
