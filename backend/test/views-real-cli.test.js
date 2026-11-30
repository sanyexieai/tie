import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WebSocket } from 'ws'

test('HTTP views share the Rust MCP definitions and preserve page content and access boundaries', { skip: !process.env.TIE_TEST_CLI }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tie-views-api-'))
  process.env.TIE_DATA_DIR = data
  process.env.TIE_APP_DATA = path.join(data, 'app')
  process.env.TIE_ALLOW_WEAK_SECRET = '1'
  const { createApp } = await import('../src/app.js')
  const { attachLive, closeLive } = await import('../src/live.js')
  const secret = 'views-real-cli-fixture-secret-over-32-characters'
  const server = createApp({ jwtSecret: secret }).listen(0, '127.0.0.1')
  const wss = attachLive(server, secret)
  try {
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const endpoint = `http://127.0.0.1:${server.address().port}`
    async function request(route, token, body, method = 'POST', headers = {}) {
      const response = await fetch(`${endpoint}${route}`, { method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { response, body: response.status === 204 ? null : await response.json() }
    }
    const users = {}
    for (const name of ['owner', 'reader', 'editor', 'guest']) {
      const result = await request('/api/v1/auth/register', '', { name, email: `${name}@views.test`, password: 'fixture-login-password' })
      assert.equal(result.response.status, 200)
      users[name] = result.body.accessToken
    }
    assert.equal((await request('/api/v1/admin/settings', users.owner, { mcp: { enabled: true, cliPath: path.resolve(process.env.TIE_TEST_CLI) } }, 'PUT')).response.status, 200)
    const team = (await request('/api/v1/teams', users.owner, { name: 'Shared views' })).body
    const base = `/api/v1/workspaces/${team.id}`
    for (const role of ['reader', 'editor']) {
      const link = (await request(`/api/v1/teams/${team.id}/invites`, users.owner, { type: 'link', role })).body
      assert.equal((await request(`/api/v1/invite-links/${link.token}/accept`, users[role])).response.status, 200)
    }
    const readerSocket = new WebSocket(endpoint.replace('http://', 'ws://') + '/api/v1/live')
    function nextMessage(match) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { readerSocket.off('message', receive); reject(new Error('View live notification timed out')) }, 3000)
        function receive(raw) {
          const message = JSON.parse(String(raw))
          if (!match(message)) return
          clearTimeout(timer)
          readerSocket.off('message', receive)
          resolve(message)
        }
        readerSocket.on('message', receive)
      })
    }
    const ready = nextMessage((message) => message.type === 'ready')
    readerSocket.on('open', () => readerSocket.send(JSON.stringify({ type: 'hello', token: users.reader })))
    assert.ok((await ready).workspaceIds.includes(team.id))
    const pages = []
    for (const id of ['pg_project_a', 'pg_project_b']) {
      const page = { id, title: id, markdown: `Unchanged ${id}`, icon: '', tags: [], parentId: null, sortKey: 0,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', deletedAt: null }
      const result = await request(`${base}/pages/${id}`, users.owner, page, 'PUT')
      assert.equal(result.response.status, 200)
      pages.push((await request(`${base}/pages/${id}`, users.owner, undefined, 'GET')).body)
    }
    const personal = (await request('/api/v1/workspaces', users.owner, undefined, 'GET')).body.find((workspace) => workspace.kind === 'personal')
    const personalBase = `/api/v1/workspaces/${personal.id}`
    await request(`${personalBase}/pages/${pages[0].id}`, users.owner, pages[0], 'PUT')
    await request(`${personalBase}/views`, users.owner, { title: 'Private view', pins: [pages[0].id] })
    const share = (await request('/api/v1/shares', users.owner, { workspaceId: personal.id, pageId: pages[0].id })).body
    const shareInvite = (await request(`/api/v1/shares/${share.id}/invites`, users.owner, { type: 'link', role: 'editor' })).body
    assert.equal((await request(`/api/v1/invite-links/${shareInvite.token}/accept`, users.guest)).response.status, 200)
    await new Promise((resolve) => setTimeout(resolve, 200))

    async function tool(name, args, token = users.owner) {
      return request('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, 'POST', { 'x-tie-workspace': team.id })
    }
    const viewNotification = nextMessage((message) => message.type === 'workspace' && message.workspaceId === team.id)
    const created = await tool('tie_view_save', { title: 'Cross project reference', anchors: [], pins: pages.map((page) => page.id) })
    await viewNotification
    assert.equal(created.response.status, 200, JSON.stringify(created.body))
    assert.equal(created.body.result.isError, false, JSON.stringify(created.body))
    const view = JSON.parse(created.body.result.content[0].text)
    const internal = await tool('tie_internal_view_replace', { view })
    assert.equal(internal.body.result.isError, true, 'replication must not be exposed as a public HTTP MCP tool')
    const listed = await request(`${base}/views`, users.reader, undefined, 'GET')
    assert.equal(listed.response.status, 200)
    assert.deepEqual(listed.body, [view], 'HTTP MCP writes must be immediately visible to browser and desktop API clients')
    for (const [route, method] of [[`${base}/views`, 'POST'], [`${base}/views/${view.id}`, 'PUT'], [`${base}/views/${view.id}/members`, 'PATCH']]) {
      const invalid = await request(route, users.editor, [], method)
      assert.equal(invalid.response.status, 400)
      assert.match(invalid.body.message, /JSON 对象/)
    }
    assert.deepEqual((await request(`${base}/views`, users.reader, undefined, 'GET')).body, [view])
    const manifest = await request(`${base}/sync/manifest`, users.reader, undefined, 'GET')
    assert.deepEqual(manifest.body.views.map((entry) => entry.id), [view.id])
    assert.ok(!JSON.stringify(manifest.body).includes('Cross project'))

    const excluded = await request(`${base}/views/${view.id}/members`, users.editor, { exclude: [pages[1].id] }, 'PATCH')
    assert.equal(excluded.response.status, 200)
    const staleVersion = excluded.response.headers.get('etag')
    const added = await tool('tie_view_update_members', { id: view.id, add: [pages[1].id], notes: { [pages[0].id]: 'Reference implementation' } })
    assert.equal(added.body.result.isError, false)
    const latest = (await request(`${base}/views/${view.id}`, users.reader, undefined, 'GET')).body
    assert.deepEqual(latest.excludedPages, [pages[1].id], 'agent additions must preserve explicit human exclusions')
    assert.equal(latest.notes[pages[0].id], 'Reference implementation')
    const stale = await request(`${base}/views/${view.id}`, users.editor, excluded.body, 'PUT', { 'if-match': staleVersion })
    assert.equal(stale.response.status, 409)
    assert.equal((await request(`${base}/views/${view.id}`, users.editor, latest, 'PUT', { 'if-none-match': '*' })).response.status, 409)
    assert.equal((await request(`${base}/views/${view.id}/members`, users.reader, { restore: [pages[1].id] }, 'PATCH')).response.status, 404)
    assert.equal((await request(`${base}/views/${view.id}`, users.reader, latest, 'PUT', { 'x-tie-view-replication': '1' })).response.status, 404)
    assert.equal((await request(`${personalBase}/pages/${pages[0].id}`, users.guest, undefined, 'GET')).response.status, 200)
    assert.equal((await request(`${personalBase}/views`, users.guest, undefined, 'GET')).response.status, 404, 'a page share must not expose workspace views')
    const forbidden = await tool('tie_view_update_members', { id: view.id, restore: [pages[1].id] }, users.reader)
    assert.equal(forbidden.body.result.isError, true)
    const restored = await request(`${base}/views/${view.id}/members`, users.editor, { restore: [pages[1].id] }, 'PATCH')
    assert.deepEqual(restored.body.excludedPages ?? [], [])
    await Promise.all([
      request(`${base}/views/${view.id}/members`, users.editor, { exclude: [pages[1].id] }, 'PATCH'),
      tool('tie_view_update_members', { id: view.id, add: [pages[1].id], notes: { [pages[0].id]: 'Concurrent agent note' } }),
    ])
    const concurrent = (await request(`${base}/views/${view.id}`, users.reader, undefined, 'GET')).body
    assert.deepEqual(concurrent.excludedPages, [pages[1].id])
    assert.equal(concurrent.notes[pages[0].id], 'Concurrent agent note')
    const empty = await request(`${base}/views`, users.editor, { title: 'Empty view' })
    assert.equal(empty.response.status, 201, JSON.stringify(empty.body))
    assert.deepEqual(empty.body.anchors, [])
    assert.equal((await request(`${base}/views/${view.id}`, users.editor, undefined, 'DELETE')).response.status, 204)
    assert.equal((await request(`${base}/views/${view.id}`, users.reader, undefined, 'GET')).response.status, 404)
    for (const page of pages) assert.deepEqual((await request(`${base}/pages/${page.id}`, users.reader, undefined, 'GET')).body, page)
  } finally {
    closeLive()
    for (const client of wss.clients) client.terminate()
    await new Promise((resolve) => wss.close(resolve))
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(data, { recursive: true, force: true })
  }
})
