import { describe, it, expect, vi, afterEach } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { fuseSearchResults, useSemanticSearch, type VectorHit } from './hybrid-search'
import type { Page, StorageSource } from '@/types'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const page = (id: string) => ({ id, title: id, updatedAt: 'v1', storageSourceId: 'local', markdown: 'text' } as Page)
const pages = new Map(['exact', 'other', 'new'].map(id => [id, page(id)]))
const vector = (id: string): VectorHit => ({ id, updatedAt: 'v1', score: 100, snippet: 'from vector' })
const lexical = ['exact', 'other'].map(id => ({ id, score: 1, highlights: [], titleHighlights: [], snippet: 'from full text' }))

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks() })

describe('local hybrid search', () => {
  it('keeps exact matches and lexical highlights, drops stale and invisible hits', () => {
    const found = fuseSearchResults(lexical, [vector('other'), vector('new'), vector('outside'), vector('new')], pages, 'exact')
    expect(found.map(row => row.id)).toEqual(['exact', 'other', 'new'])
    expect(found[1].snippet).toBe('from full text')
    expect(fuseSearchResults(lexical, [{ ...vector('new'), updatedAt: 'old' }], pages, 'exact')).toBe(lexical)
  })

  it('debounces, limits native scope and rejects late replies after a strict query', async () => {
    vi.useFakeTimers()
    const scope = effectScope()
    const query = ref('recover')
    const sources: StorageSource[] = [{ id: 'local', name: 'Local', path: '/workspace', kind: 'local' }]
    let finish!: (rows: VectorHit[]) => void
    vi.mocked(invoke).mockReturnValueOnce(new Promise<VectorHit[]>(resolve => { finish = resolve }))
    const hits = scope.run(() => useSemanticSearch(() => ({ query: query.value, sources, pages, scoped: true })))!
    query.value = 'recover account'
    await nextTick()
    await vi.advanceTimersByTimeAsync(225)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('semantic_workspace_search', {
      sourceId: 'local', query: 'recover account', only: [...pages.keys()],
    })
    query.value = '"exact"'
    await nextTick()
    finish([vector('other')])
    await vi.advanceTimersByTimeAsync(300)
    expect(hits.value).toEqual([])
    expect(invoke).toHaveBeenCalledTimes(1)
    scope.stop()
  })
})
