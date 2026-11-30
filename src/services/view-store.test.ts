import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useBackendStore } from '@/stores/backend'
import type { StorageSource } from '@/types'
import { deleteView, loadViews, saveView, updateViewMembers } from './view-store'
import type { ViewDefinition } from './views'

const view: ViewDefinition = { id: 'view_0123456789abcdef', title: 'Related projects', anchors: [], pins: ['pg_a'],
  excludes: [], excludedPages: ['pg_b'], includeSubtree: false, linkDepth: 0 }
const source = (id: string): StorageSource => ({ id, kind: 'backend', name: id, enabled: true, createdAt: '' })

beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } })
  vi.stubGlobal('window', new EventTarget())
  setActivePinia(createPinia())
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('updates the latest browser definition without clearing exclusions or requiring notes', async () => {
  const saved = await saveView(view, 'browser')
  await updateViewMembers(saved, { notes: { pg_a: 'Optional agent note' } }, 'browser')
  await updateViewMembers(saved, { add: ['pg_b'] }, 'browser')
  const [latest] = await loadViews([], 'browser')
  expect(latest).toMatchObject({ pins: ['pg_a', 'pg_b'], excludedPages: ['pg_b'], notes: { pg_a: 'Optional agent note' } })
  await updateViewMembers(latest!, { restore: ['pg_b'] }, 'browser')
  expect((await loadViews([], 'browser'))[0]?.excludedPages).toEqual([])
  await deleteView(saved, 'browser')
  expect(await loadViews([], 'browser')).toEqual([])
})

it('uses workspace HTTP views and incremental PATCH while excluding sources received through a page share', async () => {
  const backend = useBackendStore()
  backend.profile = { endpoint: 'https://views.example.test', accessToken: 'fixture-token', refreshToken: null, accessExpiresAt: null,
    user: { id: 'usr_views', name: 'Reader', email: 'reader@example.test', createdAt: '' } }
  backend.workspaces = [{ id: 'ws_member', name: 'Team', ownerId: 'usr_owner', kind: 'team', role: 'editor', createdAt: '' }]
  const requests: { path: string; method: string; body: unknown }[] = []
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname
    requests.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (path.endsWith('/members')) return Response.json({ ...view, pins: ['pg_a', 'pg_b'], notes: { pg_a: 'Optional' } })
    return Response.json([view])
  })
  vi.stubGlobal('fetch', fetcher)
  const listed = await loadViews([source('backend:ws_member'), source('backend:ws_page_share')], 'local')
  expect(listed).toEqual([{ ...view, sourceId: 'backend:ws_member' }])
  expect(requests).toHaveLength(1)
  expect(requests[0]?.path).toBe('/api/v1/workspaces/ws_member/views')
  const patch = { add: ['pg_b'], notes: { pg_a: 'Optional' } }
  const updated = await updateViewMembers(listed[0]!, patch, 'local')
  expect(requests[1]).toEqual({ path: `/api/v1/workspaces/ws_member/views/${view.id}/members`, method: 'PATCH', body: patch })
  expect(updated.excludedPages).toEqual(['pg_b'])
  expect(updated.sourceId).toBe('backend:ws_member')
})
