import { computed, shallowRef, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { isEncryptedMarkdown } from './encrypted-markdown'
import { normalize, parseQuery, type SearchHit } from './search'
import type { Page, StorageSource } from '@/types'

export interface VectorHit {
  id: string
  score: number
  updatedAt: string
  snippet: string
}

export function fuseSearchResults(
  lexical: SearchHit[], vectors: VectorHit[], pages: Map<string, Page>, query: string,
): SearchHit[] {
  if (!vectors.length) return lexical
  const text = parseQuery(query).terms.join(' ')
  const ranked = new Map<string, SearchHit>()
  lexical.forEach((hit, i) => {
    const exact = normalize(pages.get(hit.id)?.title ?? '') === text
    ranked.set(hit.id, { ...hit, score: (exact ? 1 : 0) + 1.15 / (20 + i) })
  })
  const seen = new Set<string>()
  for (const hit of vectors) {
    const page = pages.get(hit.id)
    if (!page || page.deletedAt || isEncryptedMarkdown(page.markdown) || page.updatedAt !== hit.updatedAt || seen.has(hit.id)) continue
    const prior = ranked.get(hit.id)
    const score = (prior?.score ?? 0) + 1 / (20 + seen.size)
    seen.add(hit.id)
    ranked.set(hit.id, prior ? { ...prior, score } : {
      id: hit.id, score, snippet: hit.snippet, highlights: [], titleHighlights: [],
    })
  }
  if (!seen.size) return lexical
  return [...ranked.values()].sort((a, b) => b.score - a.score)
    .map(hit => ({ ...hit, score: Math.round(10000 * hit.score) }))
}

// Keep the synchronous lexical path live during typing, rebuilds and offline failures.
export function useSemanticSearch(input: () => {
  query: string
  pages: Map<string, Page>
  sources: StorageSource[]
  scoped: boolean
} | null) {
  const request = computed(() => {
    const state = input()
    if (!state) return null
    const { terms, phrases, excludes } = parseQuery(state.query)
    if (!terms.length || phrases.length || excludes.length) return null
    const sources = new Set(state.sources.filter(s => s.kind === 'local' && s.path && !s.temporary && s.available !== false).map(s => s.id))
    const groups = new Map<string, string[]>()
    for (const page of state.pages.values()) {
      if (!sources.has(page.storageSourceId) || isEncryptedMarkdown(page.markdown)) continue
      const ids = groups.get(page.storageSourceId) ?? []
      ids.push(page.id)
      groups.set(page.storageSourceId, ids)
    }
    return { ...state, groups }
  })
  const current = shallowRef<{ key: typeof request.value, hits: VectorHit[] }>()
  watch(request, (key, _, cleanup) => {
    current.value = undefined
    if (!key?.groups.size) return
    let active = true
    const timer = setTimeout(async () => {
      const batches = await Promise.all([...key.groups].map(async ([sourceId, ids]) => {
        try {
          const hits = await invoke<VectorHit[]>('semantic_workspace_search', {
            sourceId, query: key.query, only: key.scoped ? ids : null,
          })
          return hits.filter(hit => key.pages.get(hit.id)?.storageSourceId === sourceId)
        } catch { return [] }
      }))
      if (active) current.value = { key, hits: batches.flat().sort((a, b) => b.score - a.score) }
    }, 220)
    cleanup(() => { active = false; clearTimeout(timer) })
  }, { immediate: true })
  return computed(() => current.value?.key === request.value ? current.value?.hits ?? [] : [])
}
