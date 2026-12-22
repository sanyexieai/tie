import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { backendRequest, type BackendProfile } from './backend'
import { publishText, publicationProblem } from './knowledge-publication'
import { editDeviceCatalog, readDeviceCatalog, type Directory } from './knowledge-catalog'

const profile: BackendProfile = { endpoint: 'https://tie.example.test', accessToken: 'fixture',
  user: { id: 'a', name: 'Alice', createdAt: '', email: '' }, refreshToken: null, accessExpiresAt: null }
const text = { title: 'Windows 手册', markdown: '确认版本后重试', includeDeviceValues: false }
const enabled = { userId: 'a', workspaceId: 'team', publications: 1, version: 1 }
const noop = () => {}
const storage = new Map<string, string>()

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', {
    getItem: (id: string) => storage.get(id) ?? null,
    setItem: (id: string, data: string) => storage.set(id, data),
  })
})
afterEach(() => vi.unstubAllGlobals())

it('refuses private content before connecting, and checks workspace capability before sending text', async () => {
  const request = vi.fn().mockResolvedValue({ ...enabled, workspaceId: 'wrong' })
  for (const markdown of [String.raw`C:\Users\fixture`, 'https://user:password@example.test', '![图](../assets/photo)', 'secret=example', '[[local]]']) {
    await expect(publishText(profile, 'team', 'private', { ...text, markdown }, noop, request)).rejects.toThrow()
  }
  expect(request).not.toHaveBeenCalled()
  await expect(publishText(profile, 'team', 'private', text, noop, request)).rejects.toThrow(/未发送正文/)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0]?.[1]).toMatch(/capabilities$/)
  expect(request.mock.calls[0]?.[2]).toEqual({})
  expect(publicationProblem(text.title, text.markdown)).toBe('')
})

it('only sends selected portable labels and asks separately before disclosing a device or account', async () => {
  const request = vi.fn().mockResolvedValue(enabled)
  for (const tags of [['op:run'], ['device:work'], ['account:name'], ['secret:example'], ['../file']]) {
    await expect(publishText(profile, 'team', 'source', { ...text, tags }, noop, request)).rejects.toThrow()
  }
  expect(request).not.toHaveBeenCalled()
  const raw = { ...text, includeDeviceValues: true, tags: ['project:Tie', 'device:work'], privateAlias: 'never-upload' }
  const send = vi.fn(async (_: BackendProfile, path: string, init: RequestInit) => {
    if (path.endsWith('/capabilities')) return enabled
    const data = JSON.parse(String(init.body))
    expect(data).toEqual({ ...text, tags: ['device:work', 'project:Tie'], includeDeviceValues: true, opId: expect.any(String) })
    return { pageId: 'pg_published', status: 'saved', opId: data.opId }
  })
  await publishText(profile, 'team', 'source', raw, noop, send as never)
  expect(send).toHaveBeenCalledTimes(2)
})

it('publishes reviewed text only and recovers a lost receipt without resubmitting', async () => {
  let opId = ''
  const wire: string[] = []
  const request = vi.fn(async (_: BackendProfile, path: string, init: RequestInit) => {
    if (path.endsWith('/capabilities')) return enabled
    if (init.method === 'POST') {
      wire.push(String(init.body))
      opId = JSON.parse(wire[0]!).opId
      throw new Error('no response')
    }
    expect(path).toMatch(new RegExp('/' + opId + '$'))
    return { opId, pageId: 'pg_receipt', status: 'saved' }
  }) as unknown as typeof backendRequest
  await expect(publishText(profile, 'team', 'local-page-id', text, noop, request)).rejects.toThrow('no response')
  const receipt = await publishText(profile, 'team', 'local-page-id', text, noop, request)
  expect(receipt.pageId).toBe('pg_receipt')
  expect(wire).toHaveLength(1)
  expect(JSON.parse(wire[0]!)).toEqual({ ...text, opId })
  for (const value of [...storage.keys(), ...storage.values()]) expect(value).not.toMatch(/local-page-id|Windows|确认版本|fixture/)
})

it('leaves device identity and paths out of publication headers', async () => {
  const network = vi.fn().mockResolvedValue(new Response(JSON.stringify({})))
  vi.stubGlobal('fetch', network)
  await backendRequest(profile, '/api/v1/workspaces/team/knowledge/publications', { method: 'POST', body: '{}' }, false)
  const init = network.mock.calls[0]?.[1] as RequestInit
  expect(new Headers(init.headers).has('x-tie-origin')).toBe(false)
  expect(init.redirect).toBe('error')
})

it('keeps two same-name devices separate and rejects stale edits under a local identity', () => {
  const directory: Directory = { sourceId: 's', scope: 'server:a:s', catalog: readDeviceCatalog('server:a:s') }
  for (let i = 0; i < 2; ++i) editDeviceCatalog(directory, 'create', '', { kind: 'device', name: '办公室' })
  const [a, b] = readDeviceCatalog(directory.scope).entities
  expect(a!.id).not.toBe(b!.id)
  editDeviceCatalog(directory, 'link', 'p', { add: [a!.id] }, 'new')
  editDeviceCatalog(directory, 'rename', a!.id, { name: '开发电脑' }, a!.revision)
  expect(readDeviceCatalog(directory.scope).bindings[0]?.entityIds).toEqual([a!.id])
  expect(readDeviceCatalog('server:b:s').entities).toEqual([])
  expect(() => editDeviceCatalog(directory, 'link', 'p', { remove: [a!.id] }, 'new')).toThrow(/变化/)
  expect(() => editDeviceCatalog(directory, 'rename', a!.id, { name: '旧名' }, a!.revision)).toThrow(/变化/)
})
