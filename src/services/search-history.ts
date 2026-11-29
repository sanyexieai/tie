// 搜索历史与结果点击次数，仅存本机。
const STORAGE_KEY = 'tie-search-history-v1'
const MAX_QUERIES = 20
const MAX_CLICKED_PAGES = 500

export interface SearchHistory {
  queries: string[]
  clicks: Record<string, number>
}

function empty(): SearchHistory { return { queries: [], clicks: {} } }

export function loadSearchHistory(): SearchHistory {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<SearchHistory> | null
    if (!parsed || typeof parsed !== 'object') return empty()
    const queries = Array.isArray(parsed.queries) ? parsed.queries.filter((item): item is string => typeof item === 'string').slice(0, MAX_QUERIES) : []
    const clicks: Record<string, number> = {}
    if (parsed.clicks && typeof parsed.clicks === 'object') {
      for (const [id, count] of Object.entries(parsed.clicks)) if (typeof count === 'number' && count > 0) clicks[id] = count
    }
    return { queries, clicks }
  } catch {
    return empty()
  }
}

function save(history: SearchHistory) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(history)) } catch { /* 存储不可用时只保留内存状态 */ }
  return history
}

/** query 为空时只记点击 */
export function recordSearchOpen(history: SearchHistory, query: string, pageId: string): SearchHistory {
  const text = query.trim()
  const queries = text ? [text, ...history.queries.filter((item) => item !== text)].slice(0, MAX_QUERIES) : history.queries
  let clicks = { ...history.clicks, [pageId]: (history.clicks[pageId] ?? 0) + 1 }
  const entries = Object.entries(clicks)
  if (entries.length > MAX_CLICKED_PAGES) {
    clicks = Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, MAX_CLICKED_PAGES))
  }
  return save({ queries, clicks })
}

export function removeSearchQuery(history: SearchHistory, query: string): SearchHistory {
  return save({ ...history, queries: history.queries.filter((item) => item !== query) })
}

export function clearSearchHistory(): SearchHistory {
  return save(empty())
}
