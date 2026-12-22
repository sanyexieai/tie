import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('HTTP MCP guards team writes and limits share recipients to their subtrees', { skip: !process.env.TIE_TEST_CLI }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tie-http-collab-cli-'))
  process.env.TIE_DATA_DIR = dataDir
  process.env.TIE_APP_DATA = path.join(dataDir, 'app-data')
  process.env.TIE_ALLOW_WEAK_SECRET = '1'
  const { createApp } = await import('../src/app.js')
  const { closeLive } = await import('../src/live.js')
  const server = createApp({ jwtSecret: 'collab-real-cli-test-secret-123456' }).listen(0, '127.0.0.1')
  try {
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
    const endpoint = `http://127.0.0.1:${server.address().port}`
    async function request(route, token, body, method = 'POST') {
      const response = await fetch(`${endpoint}${route}`, { method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      const result = response.status === 204 ? null : await response.json()
      assert.ok(response.ok, `${route} ${JSON.stringify(result)}`)
      return result
    }
    async function register(name, email) {
      const response = await fetch(`${endpoint}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, email, password: 'testing123' }) })
      return (await response.json()).accessToken
    }
    const mcp = (token) => ({
      list: async () => (await request('/mcp', token, { jsonrpc: '2.0', id: 0, method: 'tools/list' })).result.tools.map((tool) => tool.name),
      raw: async (name, args) => (await request('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result,
      async call(name, args) {
        const result = await this.raw(name, args)
        assert.notEqual(result.isError, true, `${name} ${JSON.stringify(result)}`)
        return JSON.parse(result.content[0].text)
      },
    })
    const errorText = (result) => { assert.equal(result.isError, true, JSON.stringify(result)); return result.content[0].text }

    const owner = await register('主人', 'owner-collab@example.test')
    const guest = await register('来宾', 'guest-collab@example.test')
    await request('/api/v1/admin/settings', owner, { mcp: { enabled: true, cliPath: path.resolve(process.env.TIE_TEST_CLI) } }, 'PUT')

    const team = await request('/api/v1/teams', owner, { name: '协作组' })
    const teamMcp = mcp((await request('/api/v1/me/mcp-tokens', owner, { workspaceId: team.id })).token)
    const created = (await teamMcp.call('tie_write', { title: '团队方案', markdown: '第一版' })).page
    assert.match(errorText(await teamMcp.raw('tie_write', { pageId: created.id, markdown: '没带版本' })), /expectedUpdatedAt/)
    assert.match(errorText(await teamMcp.raw('tie_write', { pageId: created.id, markdown: '旧版本', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' })), /已经被修改过/)
    const updated = (await teamMcp.call('tie_write', { pageId: created.id, markdown: '第二版', expectedUpdatedAt: created.updatedAt })).page
    assert.notEqual(updated.updatedAt, created.updatedAt)
    for (const run of ['first', 'second']) {
      const receipt = await teamMcp.call('tie_write', { title: run, parentId: created.id, tags: ['op:billing', 'run:' + run] })
      assert.equal(receipt.playbooks[0].state, run === 'first' ? 'collect' : 'create')
      assert.equal(receipt.playbooks[0].createdDraft, undefined)
    }
    const report = await teamMcp.call('tie_playbook', { operation: 'billing', root: created.id })
    assert.equal(report.playbooks[0].runs, 2)
    assert.deepEqual(report.playbooks[0].matches, [])

    const personal = (await request('/api/v1/workspaces', owner, null, 'GET')).find((item) => item.kind === 'personal')
    const put = (page) => request(`/api/v1/workspaces/${personal.id}/pages/${page.id}`, owner, page, 'PUT')
    await put({ id: 'pg_plan', title: '共享方案', markdown: '根页面', parentId: null })
    await put({ id: 'pg_detail', title: '细节', markdown: '子页面', parentId: 'pg_plan' })
    await put({ id: 'pg_secret', title: '私密笔记', markdown: '不要给别人看', parentId: null })
    const share = await request('/api/v1/shares', owner, { workspaceId: personal.id, pageId: 'pg_plan' })
    await request(`/api/v1/shares/${share.id}/link`, owner, { role: 'editor' }, 'PATCH')
    await request(`/api/v1/invite-links/${share.link.token}/accept`, guest)

    const issued = await request('/api/v1/me/mcp-tokens', guest, { workspaceId: personal.id })
    assert.equal(issued.record.name, '主人 的分享')
    const guestMcp = mcp(issued.token)
    const tools = await guestMcp.list()
    assert.ok(tools.includes('tie_write'))
    assert.equal(tools.includes('tie_playbook'), false)
    assert.equal(share.view.includeSubtree, false)
    for (const hidden of ['tie_view_save', 'tie_page_protection', 'tie_related', 'tie_secret_search']) assert.equal(tools.includes(hidden), false, hidden)

    const closed = JSON.stringify(await guestMcp.call('tie_tree', { depth: 3 }))
    assert.ok(closed.includes('pg_plan'))
    assert.equal(closed.includes('pg_detail') || closed.includes('pg_secret'), false)
    assert.match(errorText(await guestMcp.raw('tie_get', { id_or_title: 'pg_detail' })), /页面不存在/)
    await request(`/api/v1/shares/${share.id}/view`, owner, { includeSubtree: true }, 'PATCH')
    const tree = JSON.stringify(await guestMcp.call('tie_tree', { depth: 3 }))
    assert.ok(tree.includes('pg_plan') && tree.includes('pg_detail'))
    assert.equal(tree.includes('pg_secret'), false)
    const found = await guestMcp.call('tie_search', { query: '私密' })
    assert.equal(found.results.length, 0)
    assert.match(errorText(await guestMcp.raw('tie_get', { id_or_title: 'pg_secret' })), /页面不存在/)
    assert.equal((await guestMcp.call('tie_get', { id_or_title: '细节' })).id, 'pg_detail')

    const detail = await guestMcp.call('tie_get', { id_or_title: 'pg_detail' })
    const edited = (await guestMcp.call('tie_write', { pageId: 'pg_detail', markdown: '来宾改过', expectedUpdatedAt: detail.updatedAt })).page
    assert.equal(edited.id, 'pg_detail')
    const child = (await guestMcp.call('tie_write', { title: '来宾新页', markdown: '新内容', parentId: 'pg_plan' })).page
    assert.ok(child.id)
    assert.match(errorText(await guestMcp.raw('tie_write', { title: '越界', markdown: 'x', parentId: 'pg_secret' })), /编辑权限/)
    assert.match(errorText(await guestMcp.raw('tie_write', { title: '顶层', markdown: 'x' })), /parentId/)
    const root = await guestMcp.call('tie_get', { id_or_title: 'pg_plan' })
    assert.match(errorText(await guestMcp.raw('tie_write', { pageId: 'pg_plan', parentId: 'pg_secret', expectedUpdatedAt: root.updatedAt })), /不能移动/)
    assert.match(errorText(await guestMcp.raw('tie_write', { pageId: 'pg_secret', markdown: 'x' })), /页面不存在/)

    const guestId = share.members?.[0]?.accountId ?? (await request(`/api/v1/shares/${share.id}`, owner, null, 'GET')).members[0].accountId
    await request(`/api/v1/shares/${share.id}/members/${guestId}`, owner, { role: 'reader' }, 'PATCH')
    assert.equal((await guestMcp.list()).includes('tie_write'), false)
    errorText(await guestMcp.raw('tie_write', { pageId: 'pg_detail', markdown: '只读', expectedUpdatedAt: edited.updatedAt }))

    await request(`/api/v1/shares/${share.id}`, owner, null, 'DELETE')
    const revoked = await fetch(`${endpoint}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })
    assert.equal(revoked.status, 404)
  } finally {
    closeLive()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
