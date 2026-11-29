import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { LOCKED_SNIPPET, SearchEngine, highlightParts, loadPinyin, parseQuery, type SearchDoc } from '@/services/search'
import { clearSearchHistory, loadSearchHistory, recordSearchOpen, removeSearchQuery } from '@/services/search-history'

interface GoldenCase {
  name: string
  query: string
  first?: string
  contains?: string[]
  absent?: string[]
  only?: string[]
  none?: boolean
  uiOnly?: boolean
}

const golden = JSON.parse(readFileSync(new URL('../../shared/search-golden.json', import.meta.url), 'utf8')) as {
  pages: Array<{ key: string; title: string; tags: string[]; markdown: string }>
  cases: GoldenCase[]
}
const goldenDocs: SearchDoc[] = golden.pages.map((page) => ({ id: page.key, title: page.title, tags: page.tags, markdown: page.markdown, updatedAt: '2026-01-01T00:00:00.000Z' }))

function doc(id: string, title: string, markdown: string | null, extra: Partial<SearchDoc> = {}): SearchDoc {
  return { id, title, tags: [], markdown, updatedAt: '2026-01-01T00:00:00.000Z', ...extra }
}

beforeAll(async () => {
  expect(await loadPinyin()).toBe(true)
})

describe('shared golden cases', () => {
  for (const item of golden.cases) {
    it(item.name, () => {
      const ids = new SearchEngine().search(goldenDocs, item.query).map((hit) => hit.id)
      if (item.none) expect(ids).toEqual([])
      if (item.first) expect(ids[0]).toBe(item.first)
      for (const id of item.contains ?? []) expect(ids).toContain(id)
      for (const id of item.absent ?? []) expect(ids).not.toContain(id)
      if (item.only) expect([...ids].sort()).toEqual([...item.only].sort())
    })
  }
})

describe('parseQuery', () => {
  it('matches the Rust parser', () => {
    const parsed = parseQuery('Rust  "所有权 转移" -draft -"old note" tag:Memory #ADR c-sharp')
    expect(parsed).toEqual({ terms: ['rust', 'c-sharp'], phrases: ['所有权 转移'], excludes: ['draft', 'old note'], tags: ['memory', 'adr'] })
    expect(parseQuery('- “未闭合 tag: #')).toEqual({ terms: ['-'], phrases: ['未闭合 tag: #'], excludes: [], tags: [] })
  })
})

describe('SearchEngine', () => {
  it('highlights matches in the densest snippet window and in the title', () => {
    const markdown = `# 指南\n\n${'无关内容。'.repeat(30)}Needle 出现在这里，needle 又一次。`
    const [hit] = new SearchEngine().search([doc('a', 'Needle 指南', markdown)], 'needle')
    expect(hit.snippet.startsWith('…')).toBe(true)
    const marked = highlightParts(hit.snippet, hit.highlights).filter((part) => part.mark).map((part) => part.text)
    expect(marked).toEqual(['Needle', 'needle'])
    expect(highlightParts('Needle 指南', hit.titleHighlights)[0]).toEqual({ text: 'Needle', mark: true })
  })

  it('keeps locked pages searchable by title only', () => {
    const docs = [doc('locked', '保密计划', null), doc('open', '公开', '# 公开\n\n保密计划的说明')]
    const hits = new SearchEngine().search(docs, '保密')
    expect(hits.map((hit) => hit.id)).toEqual(['locked', 'open'])
    expect(hits[0].snippet).toBe(LOCKED_SNIPPET)
    expect(new SearchEngine().search([doc('locked', '标题', null)], '正文')).toEqual([])
  })

  it('boosts favorites, recent opens and clicked pages on equal text relevance', () => {
    const docs = [doc('a', '笔记 A', '# 笔记 A\n\n部署'), doc('b', '笔记 B', '# 笔记 B\n\n部署')]
    const engine = new SearchEngine()
    expect(engine.search(docs, '部署', { signals: { favorites: ['b'] } })[0].id).toBe('b')
    expect(engine.search(docs, '部署', { signals: { recent: ['b', 'a'] } })[0].id).toBe('b')
    expect(engine.search(docs, '部署', { signals: { clicks: { b: 3 } } })[0].id).toBe('b')
  })

  it('treats separators like the Rust tokenizer', () => {
    const docs = [doc('code', '代码', '# 代码\n\n调用 `search_scoped` 接口'), doc('word', '其它', '# 其它\n\nresearch scoped')]
    expect(new SearchEngine().search(docs, 'search_scoped').map((hit) => hit.id)).toEqual(['code'])
  })

  it('lists tag matches by recency when the query has no text', () => {
    const docs = [doc('old', '旧', '# 旧', { tags: ['运维'], updatedAt: '2025-01-01T00:00:00.000Z' }), doc('new', '新', '# 新', { tags: ['运维'], updatedAt: '2026-06-01T00:00:00.000Z' }), doc('other', '别的', '# 别的')]
    expect(new SearchEngine().search(docs, 'tag:运维').map((hit) => hit.id)).toEqual(['new', 'old'])
    expect(new SearchEngine().search(docs, '-运维')).toEqual([])
  })

  it('narrows keystroke extensions without changing results', () => {
    const docs = Array.from({ length: 50 }, (_, index) => doc(`p${index}`, `页面 ${index}`, `# 页面 ${index}\n\n${index % 2 ? 'rust 借用检查' : 'rust 所有权'}`))
    const engine = new SearchEngine()
    for (const query of ['rus', 'rust', 'rust ', 'rust 借', 'rust 借用']) {
      expect(engine.search(docs, query).map((hit) => hit.id)).toEqual(new SearchEngine().search(docs, query).map((hit) => hit.id))
    }
    expect(engine.search(docs, 'rust 借用')).toHaveLength(25)
  })

  it('does not narrow from short latin prefixes or tags', () => {
    const docs = [doc('a', 'Rust', '# Rust\n\nrustacean'), doc('b', 'R', '# R\n\nr')]
    const engine = new SearchEngine()
    engine.search(docs, 'r')
    expect(engine.search(docs, 'ru').map((hit) => hit.id)).toEqual(['a'])
    engine.search(docs, 'tag:x')
    expect(engine.search(docs, 'tag:xy')).toEqual([])
  })

  it('re-reads a page after its markdown changes', () => {
    const engine = new SearchEngine()
    expect(engine.search([doc('a', 'A', '# A\n\n旧内容')], '新内容')).toEqual([])
    expect(engine.search([doc('a', 'A', '# A\n\n新内容')], '新内容').map((hit) => hit.id)).toEqual(['a'])
  })

  it('searches only titles and tags in title scope', () => {
    const docs = [doc('a', '部署手册', '# 部署手册\n\n证书'), doc('b', '证书', '# 证书', { tags: ['运维'] })]
    expect(new SearchEngine().search(docs, '证书', { scope: 'title' }).map((hit) => hit.id)).toEqual(['b'])
    expect(new SearchEngine().search(docs, 'bs', { scope: 'title' }).map((hit) => hit.id)).toEqual(['a'])
  })
})

describe('search history', () => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  })
  afterEach(() => store.clear())

  it('keeps the 20 most recent distinct queries and counts clicks', () => {
    let history = loadSearchHistory()
    for (let index = 0; index < 25; index += 1) history = recordSearchOpen(history, `q${index}`, 'page')
    history = recordSearchOpen(history, ' q3 ', 'other')
    history = recordSearchOpen(history, '', 'other')
    const loaded = loadSearchHistory()
    expect(loaded.queries).toHaveLength(20)
    expect(loaded.queries[0]).toBe('q3')
    expect(loaded.queries.filter((item) => item === 'q3')).toHaveLength(1)
    expect(loaded.clicks).toEqual({ page: 25, other: 2 })
    expect(removeSearchQuery(loaded, 'q3').queries).not.toContain('q3')
    expect(clearSearchHistory()).toEqual({ queries: [], clicks: {} })
    expect(loadSearchHistory()).toEqual({ queries: [], clicks: {} })
  })
})
