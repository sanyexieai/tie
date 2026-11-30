import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useWorkspaceStore } from './workspace'
import { workspaceService } from '@/services/workspace'
import type { Page } from '@/types'

function page(id: string, title: string, sourceId: string, markdown = `# ${title}`): Page {
  return { id, title, markdown, parentId: null, sortKey: 0, icon: '', tags: [],
    storageSourceId: sourceId, storageSourceIds: [sourceId], deletedAt: null,
    createdAt: '2026-11-30T00:00:00Z', updatedAt: '2026-11-30T00:00:00Z' }
}

beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) } })
  vi.stubGlobal('window', new EventTarget())
  setActivePinia(createPinia())
  vi.spyOn(workspaceService, 'savePreferences').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('resolves links within the view workspace even when another workspace has the same page title', () => {
  const store = useWorkspaceStore()
  store.pages = [page('pg_a', '起点', 'local:a', '# 起点\n[[参考]]'),
    page('pg_ref_a', '参考', 'local:a'), page('pg_ref_b', '参考', 'local:b')]
  store.views = [{ id: 'view_test', title: '参考集', anchors: ['pg_a'], pins: ['pg_ref_b'],
    excludes: [], includeSubtree: false, linkDepth: 1, sourceId: 'local:a' }]
  store.activeViewId = 'view_test'
  expect(store.viewMembers.map((member) => member.id)).toEqual(['pg_a', 'pg_ref_a'])
})

it('rejects a cross-workspace collection before saving a view', async () => {
  const store = useWorkspaceStore()
  store.workspace = { id: 'test', name: 'Test', sources: ['a', 'b'].map((id) => ({
    id: `local:${id}`, name: id, kind: 'local', path: `/tmp/${id}`,
  })) }
  store.pages = [page('pg_a', '项目A', 'local:a'), page('pg_b', '项目B', 'local:b')]
  await expect(store.createViewFromPages(['pg_a', 'pg_b'])).resolves.toBeNull()
  expect(store.viewError).toContain('同一工作区')
  expect(store.views).toEqual([])
})

it('rejects a child outside the view workspace before creating its original page', async () => {
  const store = useWorkspaceStore()
  store.workspace = { id: 'test', name: 'Test', sources: ['a', 'b'].map((id) => ({
    id: `local:${id}`, name: id, kind: 'local', path: `/tmp/${id}`,
  })) }
  store.pages = [page('pg_a', '项目A', 'local:a'), page('pg_b', '项目B', 'local:b')]
  store.views = [{ id: 'view_test', title: '参考集', anchors: [], pins: ['pg_a'],
    excludes: [], includeSubtree: false, linkDepth: 0, sourceId: 'local:a' }]
  store.activeViewId = 'view_test'
  const create = vi.spyOn(workspaceService, 'createPage')
  await expect(store.createPageInView('pg_b')).resolves.toBeNull()
  expect(store.viewError).toContain('同一工作区')
  expect(create).not.toHaveBeenCalled()
})
