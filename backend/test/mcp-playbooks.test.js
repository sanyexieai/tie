import assert from 'node:assert/strict'
import test from 'node:test'
import { appendPlaybooks } from '../src/mcp-playbooks.js'

test('extension failure preserves the original write and only receives its metadata', async () => {
  const message = { method: 'tools/call', params: { name: 'tie_write', arguments: { password: 'fixture', markdown: 'private' } } }
  const page = { id: 'pg_1', title: 'Log', tags: ['op:a', 'run:2'], updatedAt: 'today', markdown: 'private' }
  const content = { type: 'text', text: JSON.stringify({ page }) }
  const calls = []
  await appendPlaybooks(message, { content: [content] }, async (input, mode) => {
    calls.push({ input, mode })
    throw new Error('timeout')
  })
  const value = JSON.parse(content.text)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].mode, 'playbook-receipt')
  assert.equal(calls[0].input.id, page.id)
  assert.equal('markdown' in calls[0].input || 'password' in calls[0].input, false)
  assert.deepEqual(value.page, page)
  assert.match(value.playbookWarning, /已保存/)
})

test('native receipts and other MCP methods do not invoke the extension', async () => {
  let calls = 0
  for (const name of ['tie_write', 'tie_get', 'tie_secret_use']) {
    const value = { page: { id: 'pg_1', tags: ['op:a'] }, playbooks: [] }
    await appendPlaybooks({ method: 'tools/call', params: { name } },
      { content: [{ type: 'text', text: JSON.stringify(value) }] }, () => { ++calls })
  }
  assert.equal(calls, 0)
})
