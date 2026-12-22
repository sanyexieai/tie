import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tie-sharing-test-'))
process.env.TIE_DATA_DIR = dataDir
process.env.TIE_JWT_SECRET = 'tie-test-secret-for-ci-with-enough-length'
process.env.TIE_ALLOW_WEAK_SECRET = '1'

const { createApp } = await import('../src/app.js')

describe('teams, invites and live shares', { concurrency: 1 }, () => {
  let server = null
  let baseUrl = ''
  const tokens = {}
  const ids = {}

  before(async () => {
    server = createApp({ jwtSecret: process.env.TIE_JWT_SECRET }).listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`
    for (const name of ['owner', 'admin', 'editor', 'reader', 'outsider']) {
      const { body } = await request('/api/v1/auth/register', '', {
        method: 'POST',
        body: JSON.stringify({ email: `${name}@example.com`, password: 'secret123', name }),
      })
      tokens[name] = body.accessToken
      ids[name] = body.user?.id ?? (await request('/api/v1/me', body.accessToken)).body.id
    }
  })

  after(async () => {
    await new Promise((resolve, reject) => server?.close((error) => error ? reject(error) : resolve(undefined)))
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  async function request(pathname, token, options = {}) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      ...options,
      headers: {
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...options.headers,
      },
    })
    const body = (response.headers.get('content-type') ?? '').includes('application/json') ? await response.json() : null
    return { response, body }
  }

  async function joinByLink(path, who, role) {
    const created = await request(path, tokens.owner, { method: 'POST', body: JSON.stringify({ type: 'link', role, days: 7 }) })
    assert.equal(created.response.status, 201)
    assert.ok(created.body.token)
    const accepted = await request(`/api/v1/invite-links/${created.body.token}/accept`, tokens[who], { method: 'POST' })
    assert.equal(accepted.response.status, 200)
    return accepted.body
  }

  let teamId = ''

  it('creates an empty team and adds members only through accepted invites', async () => {
    const created = await request('/api/v1/teams', tokens.owner, { method: 'POST', body: JSON.stringify({ name: '方案团队' }) })
    assert.equal(created.response.status, 201)
    assert.equal(created.body.kind, 'team')
    assert.equal(created.body.role, 'owner')
    teamId = created.body.id

    const link = await request(`/api/v1/teams/${teamId}/invites`, tokens.owner, { method: 'POST', body: JSON.stringify({ type: 'link', role: 'admin' }) })
    const preview = await request(`/api/v1/invite-links/${link.body.token}`, tokens.admin)
    assert.equal(preview.body.name, '方案团队')
    assert.equal(preview.body.role, 'admin')
    await request(`/api/v1/invite-links/${link.body.token}/accept`, tokens.admin, { method: 'POST' })

    const unknown = await request(`/api/v1/teams/${teamId}/invites`, tokens.owner, { method: 'POST', body: JSON.stringify({ type: 'email', email: 'nobody@example.com', role: 'reader' }) })
    const known = await request(`/api/v1/teams/${teamId}/invites`, tokens.owner, { method: 'POST', body: JSON.stringify({ type: 'email', email: 'Editor@Example.com', role: 'editor' }) })
    assert.equal(unknown.response.status, 201)
    assert.equal(known.response.status, 201)
    assert.deepEqual(Object.keys(unknown.body).sort(), Object.keys(known.body).sort())

    const before = await request('/api/v1/workspaces', tokens.editor)
    assert.equal(before.body.some((item) => item.id === teamId), false)
    const inbox = await request('/api/v1/invites', tokens.editor)
    assert.equal(inbox.body.length, 1)
    assert.equal(inbox.body[0].invitedBy, 'owner')
    await request(`/api/v1/invites/${inbox.body[0].id}/accept`, tokens.editor, { method: 'POST' })
    const after = await request('/api/v1/workspaces', tokens.editor)
    const team = after.body.find((item) => item.id === teamId)
    assert.equal(team.role, 'editor')
    assert.equal(team.members, undefined)

    const reused = await request(`/api/v1/invites/${inbox.body[0].id}/accept`, tokens.outsider, { method: 'POST' })
    assert.equal(reused.response.status, 404)
  })

  it('shows names to members but emails only to managers, and enforces who manages whom', async () => {
    const asEditor = await request(`/api/v1/teams/${teamId}/members`, tokens.editor)
    assert.deepEqual(asEditor.body.map((item) => item.role).sort(), ['admin', 'editor', 'owner'])
    assert.equal(asEditor.body.some((item) => 'email' in item), false)
    const asAdmin = await request(`/api/v1/teams/${teamId}/members`, tokens.admin)
    assert.ok(asAdmin.body.every((item) => item.email))

    const outsider = await request(`/api/v1/teams/${teamId}/members`, tokens.outsider)
    assert.equal(outsider.response.status, 404)
    const editorInvites = await request(`/api/v1/teams/${teamId}/invites`, tokens.editor, { method: 'POST', body: JSON.stringify({ type: 'link', role: 'reader' }) })
    assert.equal(editorInvites.response.status, 404)
    const adminGrantsAdmin = await request(`/api/v1/teams/${teamId}/invites`, tokens.admin, { method: 'POST', body: JSON.stringify({ type: 'link', role: 'admin' }) })
    assert.equal(adminGrantsAdmin.response.status, 403)

    await joinByLink(`/api/v1/teams/${teamId}/invites`, 'reader', 'reader')
    const demote = await request(`/api/v1/teams/${teamId}/members/${ids.editor}`, tokens.admin, { method: 'PATCH', body: JSON.stringify({ role: 'commenter' }) })
    assert.equal(demote.response.status, 200)
    const touchOwner = await request(`/api/v1/teams/${teamId}/members/${ids.owner}`, tokens.admin, { method: 'DELETE' })
    assert.equal(touchOwner.response.status, 403)
    await request(`/api/v1/teams/${teamId}/members/${ids.editor}`, tokens.admin, { method: 'PATCH', body: JSON.stringify({ role: 'editor' }) })

    const readerWrite = await request(`/api/v1/workspaces/${teamId}/pages/pg_team_a`, tokens.reader, {
      method: 'PUT', body: JSON.stringify({ id: 'pg_team_a', title: 'A', markdown: 'x', parentId: null }),
    })
    assert.equal(readerWrite.response.status, 403)
    const leave = await request(`/api/v1/teams/${teamId}/members/${ids.reader}`, tokens.reader, { method: 'DELETE' })
    assert.equal(leave.response.status, 204)
    const ownerLeave = await request(`/api/v1/teams/${teamId}/members/${ids.owner}`, tokens.owner, { method: 'DELETE' })
    assert.equal(ownerLeave.response.status, 400)
  })

  it('requires a version for team saves and rejects stale ones', async () => {
    const page = { id: 'pg_team_a', title: 'A', markdown: '初稿', parentId: null, updatedAt: '2026-01-01T00:00:00.000Z' }
    const created = await request(`/api/v1/workspaces/${teamId}/pages/${page.id}`, tokens.editor, { method: 'PUT', body: JSON.stringify(page) })
    assert.equal(created.response.status, 200)
    const missing = await request(`/api/v1/workspaces/${teamId}/pages/${page.id}`, tokens.admin, { method: 'PUT', body: JSON.stringify({ ...page, markdown: '无版本' }) })
    assert.equal(missing.response.status, 400)
    const saved = await request(`/api/v1/workspaces/${teamId}/pages/${page.id}`, tokens.admin, {
      method: 'PUT', headers: { 'if-unmodified-since': created.body.updatedAt }, body: JSON.stringify({ ...page, markdown: '管理员改过', updatedAt: '2026-01-02T00:00:00.000Z' }),
    })
    assert.equal(saved.response.status, 200)
    const stale = await request(`/api/v1/workspaces/${teamId}/pages/${page.id}`, tokens.editor, {
      method: 'PUT', headers: { 'if-unmodified-since': created.body.updatedAt }, body: JSON.stringify({ ...page, markdown: '旧版本' }),
    })
    assert.equal(stale.response.status, 409)
  })

  it('transfers ownership and only deletes a team after its name is confirmed', async () => {
    const transfer = await request(`/api/v1/teams/${teamId}/transfer`, tokens.owner, { method: 'POST', body: JSON.stringify({ accountId: ids.admin }) })
    assert.equal(transfer.response.status, 200)
    const roles = Object.fromEntries(transfer.body.map((item) => [item.name, item.role]))
    assert.equal(roles.admin, 'owner')
    assert.equal(roles.owner, 'admin')
    const unconfirmed = await request(`/api/v1/workspaces/${teamId}`, tokens.admin, { method: 'DELETE', body: JSON.stringify({}) })
    assert.equal(unconfirmed.response.status, 400)
    const deleted = await request(`/api/v1/workspaces/${teamId}`, tokens.admin, { method: 'DELETE', body: JSON.stringify({ confirmName: '方案团队' }) })
    assert.equal(deleted.response.status, 204)
  })

  it('shares a live page subtree with a chosen permission', async () => {
    const personal = (await request('/api/v1/workspaces', tokens.owner)).body.find((item) => item.kind === 'personal')
    const save = (page) => request(`/api/v1/workspaces/${personal.id}/pages/${page.id}`, tokens.owner, { method: 'PUT', body: JSON.stringify(page) })
    await save({ id: 'pg_root', title: '方案', markdown: '根', parentId: null })
    await save({ id: 'pg_child', title: '细节', markdown: '子', parentId: 'pg_root' })
    await save({ id: 'pg_private', title: '私密', markdown: '别看', parentId: null })

    const share = await request('/api/v1/shares', tokens.owner, { method: 'POST', body: JSON.stringify({ workspaceId: personal.id, pageId: 'pg_root' }) })
    assert.equal(share.response.status, 201)
    const again = await request('/api/v1/shares', tokens.owner, { method: 'POST', body: JSON.stringify({ workspaceId: personal.id, pageId: 'pg_root' }) })
    assert.equal(again.body.id, share.body.id)

    const before = await request(`/api/v1/workspaces/${personal.id}/pages`, tokens.editor)
    assert.equal(before.response.status, 404)
    await joinByLink(`/api/v1/shares/${share.body.id}/invites`, 'editor', 'editor')
    await joinByLink(`/api/v1/shares/${share.body.id}/invites`, 'reader', 'reader')

    const listed = await request(`/api/v1/workspaces/${personal.id}/pages`, tokens.editor)
    assert.deepEqual(listed.body.map((page) => page.id), ['pg_root'])
    assert.equal(listed.body.find((page) => page.id === 'pg_root').shareRoot, true)
    assert.equal(listed.body[0].access, 'editor')
    const hidden = await request(`/api/v1/workspaces/${personal.id}/pages/pg_private`, tokens.editor)
    assert.equal(hidden.response.status, 404)
    const childHidden = await request(`/api/v1/workspaces/${personal.id}/pages/pg_child`, tokens.editor)
    assert.equal(childHidden.response.status, 404)

    await save({ id: 'pg_later', title: '后来的', markdown: '新', parentId: 'pg_child' })
    const beforeScope = await request(`/api/v1/workspaces/${personal.id}/pages`, tokens.reader)
    assert.equal(beforeScope.body.some((page) => page.id === 'pg_later'), false)
    const widened = await request(`/api/v1/shares/${share.body.id}/view`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ includeSubtree: true }) })
    assert.equal(widened.body.view.includeSubtree, true)
    assert.equal(widened.body.view.linkDepth, 0)
    const grown = await request(`/api/v1/workspaces/${personal.id}/pages`, tokens.reader)
    assert.deepEqual(grown.body.map((page) => page.id).sort(), ['pg_child', 'pg_later', 'pg_root'])

    const child = grown.body.find((page) => page.id === 'pg_child')
    const edited = await request(`/api/v1/workspaces/${personal.id}/pages/pg_child`, tokens.editor, {
      method: 'PUT', headers: { 'if-unmodified-since': child.updatedAt }, body: JSON.stringify({ ...child, markdown: '协作者改过' }),
    })
    assert.equal(edited.response.status, 200)
    const ownerView = await request(`/api/v1/workspaces/${personal.id}/pages/pg_child`, tokens.owner)
    assert.equal(ownerView.body.markdown, '协作者改过')

    const created = await request(`/api/v1/workspaces/${personal.id}/pages/pg_new`, tokens.editor, {
      method: 'PUT', body: JSON.stringify({ id: 'pg_new', title: '新页', markdown: '', parentId: 'pg_root' }),
    })
    assert.equal(created.response.status, 200)
    const escape = await request(`/api/v1/workspaces/${personal.id}/pages/pg_out`, tokens.editor, {
      method: 'PUT', body: JSON.stringify({ id: 'pg_out', title: '外面', markdown: '', parentId: null }),
    })
    assert.equal(escape.response.status, 403)
    const root = grown.body.find((page) => page.id === 'pg_root')
    const moveRoot = await request(`/api/v1/workspaces/${personal.id}/pages/pg_root`, tokens.editor, {
      method: 'PUT', headers: { 'if-unmodified-since': root.updatedAt }, body: JSON.stringify({ ...root, parentId: 'pg_private' }),
    })
    assert.equal(moveRoot.response.status, 403)
    const deleteRoot = await request(`/api/v1/workspaces/${personal.id}/pages`, tokens.editor, { method: 'POST', body: JSON.stringify({ pageIds: ['pg_root'] }) })
    assert.equal(deleteRoot.response.status, 403)

    const readerEdit = await request(`/api/v1/workspaces/${personal.id}/pages/pg_child`, tokens.reader, {
      method: 'PUT', headers: { 'if-unmodified-since': edited.body.updatedAt }, body: JSON.stringify({ ...edited.body, markdown: '读者改' }),
    })
    assert.equal(readerEdit.response.status, 403)

    const detail = await request(`/api/v1/shares/${share.body.id}`, tokens.owner)
    assert.equal(detail.body.members.length, 2)
    assert.ok(detail.body.members.every((item) => item.email))
    const asMember = await request(`/api/v1/shares/${share.body.id}`, tokens.reader)
    assert.equal(asMember.body.members.some((item) => 'email' in item), false)

    const received = await request('/api/v1/shares', tokens.reader)
    assert.equal(received.body[0].title, '方案')
    assert.equal(received.body[0].role, 'reader')

    await request(`/api/v1/shares/${share.body.id}/members/${ids.reader}`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ role: 'commenter' }) })
    const comment = await request(`/api/v1/workspaces/${personal.id}/pages/pg_child/signals`, tokens.reader, {
      method: 'POST', body: JSON.stringify({ opinionKind: 'correction', body: '这里要改', actor: '冒充' }),
    })
    assert.equal(comment.response.status, 200)
    assert.equal(comment.body.entries.at(-1).actor, 'reader')

    const revoked = await request(`/api/v1/shares/${share.body.id}`, tokens.owner, { method: 'DELETE' })
    assert.equal(revoked.response.status, 204)
    const gone = await request(`/api/v1/workspaces/${personal.id}/pages`, tokens.editor)
    assert.equal(gone.response.status, 404)
  })

  it('creates a reusable share link whose permission the owner maintains afterwards', async () => {
    const personal = (await request('/api/v1/workspaces', tokens.owner)).body.find((item) => item.kind === 'personal')
    await request(`/api/v1/workspaces/${personal.id}/pages/pg_link`, tokens.owner, { method: 'PUT', body: JSON.stringify({ id: 'pg_link', title: '链接页', markdown: '', parentId: null }) })
    const share = (await request('/api/v1/shares', tokens.owner, { method: 'POST', body: JSON.stringify({ workspaceId: personal.id, pageId: 'pg_link' }) })).body
    assert.equal(share.link.role, 'reader')
    const token = share.link.token

    const preview = await request(`/api/v1/invite-links/${token}`, tokens.outsider)
    assert.equal(preview.body.name, '链接页')
    assert.equal((await request(`/api/v1/invite-links/${token}/accept`, tokens.outsider, { method: 'POST' })).body.rootPageId, 'pg_link')
    assert.equal((await request(`/api/v1/invite-links/${token}/accept`, tokens.reader, { method: 'POST' })).response.status, 200)

    const raised = await request(`/api/v1/shares/${share.id}/link`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ role: 'editor' }) })
    assert.equal(raised.body.link.token, token)
    assert.equal(raised.body.link.role, 'editor')
    assert.ok(raised.body.members.every((item) => item.role === 'reader'))
    const memberView = await request(`/api/v1/shares/${share.id}`, tokens.outsider)
    assert.equal('link' in memberView.body, false)
    assert.equal((await request(`/api/v1/shares/${share.id}/link`, tokens.outsider, { method: 'PATCH', body: JSON.stringify({ reset: true }) })).response.status, 403)

    const reset = await request(`/api/v1/shares/${share.id}/link`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ reset: true }) })
    assert.notEqual(reset.body.link.token, token)
    assert.equal((await request(`/api/v1/invite-links/${token}`, tokens.editor)).response.status, 404)
    const closed = await request(`/api/v1/shares/${share.id}/link`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    assert.equal(closed.body.link, null)
    assert.equal((await request(`/api/v1/invite-links/${reset.body.link.token}/accept`, tokens.editor, { method: 'POST' })).response.status, 404)
    assert.equal((await request(`/api/v1/shares/${share.id}`, tokens.outsider)).body.role, 'reader')
  })

  it('opens a shared page in the browser without an account', async () => {
    const personal = (await request('/api/v1/workspaces', tokens.owner)).body.find((item) => item.kind === 'personal')
    await request(`/api/v1/workspaces/${personal.id}/pages/pg_web`, tokens.owner, { method: 'PUT', body: JSON.stringify({ id: 'pg_web', title: '网页', markdown: '# 网页\n\n正文 <script>alert(1)</script>\n\n[子页](tie://page/pg_web_child)', parentId: null }) })
    await request(`/api/v1/workspaces/${personal.id}/pages/pg_web_child`, tokens.owner, { method: 'PUT', body: JSON.stringify({ id: 'pg_web_child', title: '子页', markdown: '子页正文', parentId: 'pg_web' }) })
    await request(`/api/v1/workspaces/${personal.id}/pages/pg_web_outside`, tokens.owner, { method: 'PUT', body: JSON.stringify({ id: 'pg_web_outside', title: '外面', markdown: '不能看见', parentId: null }) })
    await request(`/api/v1/workspaces/${personal.id}/pages/pg_web_locked`, tokens.owner, { method: 'PUT', body: JSON.stringify({ id: 'pg_web_locked', title: '加密', markdown: '-----BEGIN TIE ENCRYPTED MARKDOWN-----\ncipher', parentId: 'pg_web' }) })
    const share = (await request('/api/v1/shares', tokens.owner, { method: 'POST', body: JSON.stringify({ workspaceId: personal.id, pageId: 'pg_web' }) })).body
    const token = share.link.token

    const page = await request(`/s/${token}`, '', { redirect: 'manual' })
    assert.equal(page.response.status, 302)
    assert.equal(page.response.headers.get('location'), `/#/s/${token}`)
    const outline = await request(`/api/v1/public/shares/${token}`)
    assert.equal(outline.response.status, 200)
    assert.deepEqual(outline.body.pages.map((item) => item.id), ['pg_web'])
    const body = await request(`/api/v1/public/shares/${token}/pages/pg_web`)
    assert.match(body.body.markdown, /正文/)
    assert.equal((await request(`/api/v1/public/shares/${token}/pages/pg_web_child`)).response.status, 404)
    assert.equal((await request(`/api/v1/public/shares/${token}/pages/pg_web_locked`)).response.status, 404)
    assert.equal((await request(`/api/v1/public/shares/${token}/pages/pg_web_outside`)).response.status, 404)

    const linked = await request(`/api/v1/shares/${share.id}/view`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ linkDepth: 1 }) })
    assert.equal(linked.body.view.linkDepth, 1)
    const byLink = await request(`/api/v1/public/shares/${token}`)
    assert.deepEqual(byLink.body.pages.map((item) => item.id).sort(), ['pg_web', 'pg_web_child'])
    const subtree = await request(`/api/v1/shares/${share.id}/view`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ includeSubtree: true, linkDepth: 0 }) })
    assert.equal(subtree.body.view.includeSubtree, true)
    const withChildren = await request(`/api/v1/public/shares/${token}`)
    assert.deepEqual(withChildren.body.pages.map((item) => item.id).sort(), ['pg_web', 'pg_web_child', 'pg_web_locked'])
    const locked = await request(`/api/v1/public/shares/${token}/pages/pg_web_locked`)
    assert.equal(locked.body.encrypted, true)
    assert.equal(locked.body.markdown, undefined)
    assert.equal((await request(`/api/v1/public/shares/${token}/pages/pg_web_outside`)).response.status, 404)

    const closed = await request(`/api/v1/shares/${share.id}/link`, tokens.owner, { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    assert.equal((await request(`/api/v1/public/shares/${closed.body.link?.token ?? token}`)).response.status, 404)
  })
})
