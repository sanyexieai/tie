import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Page } from '@/types'
import { syncQueue, queueScope, requireQueueScope } from '@/services/storage/sync-queue'
import { createPinia, setActivePinia } from 'pinia'
import { useBackendStore } from '@/stores/backend'

class MemoryStorage {
  private store = new Map<string, string>()

  getItem(key: string) {
    return this.store.get(key) ?? null
  }

  setItem(key: string, value: string) {
    this.store.set(key, value)
  }

  removeItem(key: string) {
    this.store.delete(key)
  }

  clear() {
    this.store.clear()
  }
}

function demoPage(id: string, sourceId = 'file:local'): Page {
  const stamp = '2026-01-02T00:00:00.000Z'
  return {
    id,
    title: id,
    icon: '',
    markdown: `# ${id}`,
    tags: [],
    parentId: null,
    sortKey: 0,
    createdAt: stamp,
    updatedAt: stamp,
    deletedAt: null,
    storageSourceId: sourceId,
  }
}

describe('syncQueue', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', new MemoryStorage())
    vi.stubGlobal('window', { dispatchEvent: vi.fn() })
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('deduplicates save entries for the same page', () => {
    const page = demoPage('pg_a')
    syncQueue.enqueueSave(page, '2026-01-01T00:00:00.000Z')
    syncQueue.enqueueSave({ ...page, markdown: '# updated' }, '2026-01-02T00:00:00.000Z')
    const items = syncQueue.list()
    expect(items).toHaveLength(1)
    expect(items[0]?.page.markdown).toBe('# updated')
    expect(items[0]?.expectedUpdatedAt).toBe('2026-01-02T00:00:00.000Z')
  })

  it('quarantines old entries, separates workspaces and pauses account/server changes', () => {
    setActivePinia(createPinia())
    const backend = useBackendStore()
    backend.profile = { endpoint: 'https://tie.test', accessToken: 'session', refreshToken: null,
      accessExpiresAt: null, user: { id: 'alice', email: 'a@example.test', name: 'Alice', createdAt: '' } }
    const alice = queueScope()
    const page = demoPage('pg_a', 'backend:one')
    localStorage.setItem('tie-sync-queue-v1', JSON.stringify([{ id: 'legacy', page, sourceId: page.storageSourceId }]))
    expect(syncQueue.legacyCount()).toBe(1)
    expect(syncQueue.list()).toEqual([])
    syncQueue.enqueueSave(page)
    syncQueue.enqueueSave(demoPage('pg_a', 'backend:two'))
    expect(syncQueue.count()).toBe(2)
    syncQueue.removeForPage('pg_a', 'backend:two')
    backend.profile.user!.id = 'bob'
    expect(syncQueue.list()).toEqual([])
    expect(() => requireQueueScope(alice)).toThrow()
    syncQueue.enqueueSave({ ...page, title: 'Bob' })
    backend.profile.user!.id = 'alice'
    backend.profile.endpoint = 'https://second.test'
    expect(syncQueue.count()).toBe(0)
    backend.profile.endpoint = 'https://tie.test/'
    expect(syncQueue.list().map((entry) => entry.page)).toEqual([page])
    expect(syncQueue.legacyCount()).toBe(1)
    setActivePinia(undefined)
  })

  it('tracks pending counts by source', () => {
    syncQueue.enqueueSave(demoPage('pg_a', 'file:a'))
    syncQueue.enqueueSave(demoPage('pg_b', 'file:a'))
    syncQueue.enqueueSave(demoPage('pg_c', 's3:b'))
    expect(syncQueue.count('file:a')).toBe(2)
    expect(syncQueue.count('s3:b')).toBe(1)
    expect(syncQueue.pendingCountsBySource()).toEqual(new Map([
      ['file:a', 2],
      ['s3:b', 1],
    ]))
  })

  it('marks failed items and removes completed ones', () => {
    const item = syncQueue.enqueueSave(demoPage('pg_a'))
    syncQueue.markFailed(item.id, 'network down')
    expect(syncQueue.list()[0]?.lastError).toBe('network down')
    expect(syncQueue.list()[0]?.retryCount).toBe(1)
    syncQueue.remove(item.id)
    expect(syncQueue.list()).toHaveLength(0)
  })
})
