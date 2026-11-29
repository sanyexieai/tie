// 页面搜索引擎（UI 内存版）。查询语法、字符折叠、分词边界与 Rust `tie-local/src/search` 一致，
// 两边共用 shared/search-golden.json。设计见 docs/search.md。

export interface ParsedQuery {
  terms: string[]
  phrases: string[]
  excludes: string[]
  tags: string[]
}

export interface SearchDoc {
  id: string
  title: string
  tags: string[]
  /** null 表示正文不可读（加密且未解锁），只搜标题和标签 */
  markdown: string | null
  updatedAt: string
}

export interface SearchSignals {
  favorites?: readonly string[]
  /** 最近打开，越靠前越近 */
  recent?: readonly string[]
  /** 从搜索结果打开的次数 */
  clicks?: Readonly<Record<string, number>>
}

export interface SearchOptions {
  signals?: SearchSignals
  /** title：只搜标题和标签（命令面板） */
  scope?: 'all' | 'title'
  limit?: number
  now?: number
}

export type Range = [number, number]

export interface SearchHit {
  id: string
  score: number
  snippet: string
  highlights: Range[]
  titleHighlights: Range[]
}

export const LOCKED_SNIPPET = '正文已锁定'

const WEIGHTS = { title: 4, tags: 3, headings: 2, body: 1 } as const
type Field = keyof typeof WEIGHTS
const TITLE_FIELDS: Field[] = ['title', 'tags']
const ALL_FIELDS: Field[] = ['title', 'tags', 'headings', 'body']
const K1 = 1.2
const B = 0.75
const PREFIX_WEIGHT = 0.3
const PINYIN_WEIGHT = 0.6
const EXACT_TITLE_BONUS = 6
const TITLE_PREFIX_BONUS = 2
const RECENCY_BONUS = 1
const RECENCY_DAYS = 90
const DAY_MS = 86_400_000
const SNIPPET_BEFORE = 30
const SNIPPET_AFTER = 130
const SNIPPET_PLAIN = 160
const DENSE_WINDOW = 140

export function isCjk(code: number) {
  return (code >= 0x3040 && code <= 0x30ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xac00 && code <= 0xd7af)
    || (code >= 0x20000 && code <= 0x2fa1f)
}

/** 全角 ASCII 折成半角，再小写；始终返回单个码点 */
export function foldChar(character: string) {
  const code = character.codePointAt(0)!
  const folded = code >= 0xff01 && code <= 0xff5e ? String.fromCodePoint(code - 0xfee0) : code === 0x3000 ? ' ' : character
  const lower = folded.toLowerCase()
  return String.fromCodePoint(lower.codePointAt(0) ?? code)
}

/** 小写、折全角、合并空白（Rust `normalize`） */
export function normalize(text: string) {
  return text.split(/\s+/u).filter(Boolean).map((word) => Array.from(word, foldChar).join('')).join(' ')
}

const WORD = /[\p{L}\p{N}]/u
type CharClass = 'cjk' | 'word' | 'sep'
function classify(folded: string): CharClass {
  if (isCjk(folded.codePointAt(0)!)) return 'cjk'
  return WORD.test(folded) ? 'word' : 'sep'
}

function closingQuote(open: string) {
  return open === '"' ? '"' : open === '“' ? '”' : open === '「' ? '」' : null
}

export function parseQuery(raw: string): ParsedQuery {
  const parsed: ParsedQuery = { terms: [], phrases: [], excludes: [], tags: [] }
  const chars = Array.from(raw)
  const space = (character: string | undefined) => character !== undefined && /\s/u.test(character)
  let index = 0
  while (index < chars.length) {
    if (space(chars[index])) { index += 1; continue }
    const negate = chars[index] === '-' && index + 1 < chars.length && !space(chars[index + 1])
    if (negate) index += 1
    const close = closingQuote(chars[index])
    let text: string
    if (close) {
      const start = index + 1
      const found = chars.indexOf(close, start)
      const end = found < 0 ? chars.length : found
      text = chars.slice(start, end).join('')
      index = end + 1
    } else {
      const start = index
      while (index < chars.length && !space(chars[index])) index += 1
      text = chars.slice(start, index).join('')
    }
    text = normalize(text)
    if (!text) continue
    const tag = text.startsWith('tag:') ? text.slice(4) : text.startsWith('#') ? text.slice(1) : ''
    if (negate) parsed.excludes.push(text)
    else if (close) parsed.phrases.push(text)
    else if (tag) parsed.tags.push(tag)
    else parsed.terms.push(text)
  }
  return parsed
}

/**
 * 搜索用文本：折叠后分隔符一律变成单个空格。
 * start / end 记录每个 UTF-16 单元对应的原文区间，用于高亮。
 */
interface Canonical { text: string; start: number[]; end: number[] }

function canonical(text: string): Canonical {
  let out = ''
  const start: number[] = []
  const end: number[] = []
  let offset = 0
  let pendingSpace = -1
  for (const character of text) {
    const folded = foldChar(character)
    const next = offset + character.length
    if (classify(folded) === 'sep') {
      if (pendingSpace < 0 && out) pendingSpace = offset
    } else {
      if (pendingSpace >= 0) { out += ' '; start.push(pendingSpace); end.push(pendingSpace + 1); pendingSpace = -1 }
      for (let unit = 0; unit < folded.length; unit += 1) { start.push(offset); end.push(next) }
      out += folded
    }
    offset = next
  }
  return { text: out, start, end }
}

function canonicalText(text: string) { return canonical(text).text }

function isLatinAt(text: string, index: number) {
  if (index < 0 || index >= text.length) return false
  const code = text.codePointAt(index)!
  if (code >= 0xdc00 && code <= 0xdfff) return isLatinAt(text, index - 1)
  const character = String.fromCodePoint(code)
  return !isCjk(code) && WORD.test(character)
}

interface Occurrences { exact: number[]; prefix: number[] }

/** 词首必须在词边界上；词尾不在边界上的拉丁词算前缀命中 */
function occurrences(haystack: string, needle: string): Occurrences {
  const result: Occurrences = { exact: [], prefix: [] }
  if (!needle || needle.length > haystack.length) return result
  const latinStart = isLatinAt(needle, 0)
  const latinEnd = isLatinAt(needle, needle.length - 1)
  let from = 0
  while (true) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) break
    from = index + 1
    if (latinStart && isLatinAt(haystack, index - 1)) continue
    if (latinEnd && isLatinAt(haystack, index + needle.length)) result.prefix.push(index)
    else result.exact.push(index)
  }
  return result
}

interface Prepared {
  key: string
  markdown: string | null
  title: Canonical
  tagKeys: string[]
  fields: Record<Field, string>
  preview: string
  previewCanonical: Canonical | null
  pinyin: string[] | null
}

// ---- Markdown → 文本（与 Rust `text.rs` 一致） ----

function heading(line: string) {
  const trimmed = line.trimStart()
  let level = 0
  while (trimmed[level] === '#') level += 1
  if (level < 1 || level > 6) return null
  const rest = trimmed.slice(level)
  if (rest && !rest.startsWith(' ') && !rest.startsWith('\t')) return null
  return rest.trim().replace(/#+$/u, '').trim()
}

function stripInline(line: string) {
  const chars = Array.from(line)
  let out = ''
  let index = 0
  while (index < chars.length) {
    const character = chars[index]
    if (character === '!' && chars[index + 1] === '[') { index += 1; continue }
    if (character === ']' && chars[index + 1] === '(') {
      const end = chars.indexOf(')', index + 2)
      index = end < 0 ? index + 1 : end + 1
      out += ' '
      continue
    }
    if (character === '<') {
      const end = chars.indexOf('>', index + 1)
      if (end < 0) { out += character; index += 1; continue }
      const inner = chars.slice(index + 1, end).join('')
      if (inner.includes('://')) out += inner
      out += ' '
      index = end + 1
      continue
    }
    out += '[]*_~`|#>'.includes(character) ? ' ' : character
    index += 1
  }
  return out
}

export function pageText(markdown: string) {
  const headings: string[] = []
  const body: string[] = []
  const preview: string[] = []
  let titleSkipped = false
  let inFence = false
  for (const line of markdown.split(/\r?\n/u)) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) { inFence = !inFence; continue }
    if (inFence) { body.push(line); preview.push(line); continue }
    const text = heading(line)
    if (text !== null) {
      if (!titleSkipped && trimmed.startsWith('# ')) { titleSkipped = true; continue }
      const stripped = stripInline(text)
      headings.push(stripped)
      preview.push(stripped)
      continue
    }
    const stripped = stripInline(trimmed)
    if (stripped.trim()) { body.push(stripped); preview.push(stripped) }
  }
  return { headings: headings.join('\n'), body: body.join('\n'), preview: preview.join(' ').split(/\s+/u).filter(Boolean).join(' ') }
}

// ---- 拼音（按需加载） ----

type PinyinFn = (text: string, options: Record<string, unknown>) => string[]
let pinyinFn: PinyinFn | null = null
let pinyinLoading: Promise<boolean> | null = null

export function pinyinReady() { return pinyinFn !== null }

export function loadPinyin(): Promise<boolean> {
  pinyinLoading ??= import('pinyin-pro')
    .then((module) => { pinyinFn = module.pinyin as unknown as PinyinFn; return true })
    .catch(() => { pinyinLoading = null; return false })
  return pinyinLoading
}

function pinyinTerm(term: string) { return term.length >= 2 && /^[a-z]+$/u.test(term) }

/** 查询里有纯字母词时才值得加载拼音 */
export function wantsPinyin(raw: string) {
  return parseQuery(raw).terms.some(pinyinTerm)
}

function pinyinForms(text: string): string[] {
  if (!pinyinFn || !Array.from(text).some((character) => isCjk(character.codePointAt(0)!))) return []
  let full = ''
  let initials = ''
  for (const run of text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu) ?? []) {
    if (/^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(run)) {
      for (const syllable of pinyinFn(run, { toneType: 'none', type: 'array' })) {
        const chunk = canonicalText(syllable).replace(/ /gu, '')
        full += chunk
        initials += chunk.slice(0, 1)
      }
    } else {
      const chunk = canonicalText(run).replace(/ /gu, '')
      full += chunk
      initials += chunk
    }
  }
  return [full, initials]
}

// ---- 打分 ----

function saturate(tf: number, length: number, average: number) {
  return (tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * length) / Math.max(average, 1)))
}

function mergeRanges(ranges: Range[]) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Range[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  return merged
}

function matchRanges(source: Canonical, needles: string[]): Range[] {
  const ranges: Range[] = []
  for (const needle of needles) {
    const found = occurrences(source.text, needle)
    for (const index of [...found.exact, ...found.prefix]) {
      ranges.push([source.start[index], source.end[index + needle.length - 1]])
    }
  }
  return mergeRanges(ranges)
}

function clip(text: string, ranges: Range[]): { snippet: string; highlights: Range[] } {
  if (!ranges.length) {
    const head = Array.from(text).slice(0, SNIPPET_PLAIN).join('')
    return { snippet: head.length < text.length ? `${head}…` : head, highlights: [] }
  }
  let best = 0
  let bestCount = 0
  let tail = 0
  for (let head = 0; head < ranges.length; head += 1) {
    while (tail < ranges.length && ranges[tail][0] < ranges[head][0] + DENSE_WINDOW) tail += 1
    if (tail - head > bestCount) { bestCount = tail - head; best = head }
  }
  const anchor = ranges[best][0]
  let start = Math.max(0, anchor - SNIPPET_BEFORE)
  let end = Math.min(text.length, anchor + SNIPPET_AFTER)
  if (start > 0 && /[\udc00-\udfff]/u.test(text[start])) start -= 1
  if (end < text.length && /[\udc00-\udfff]/u.test(text[end])) end += 1
  const prefix = start > 0 ? '…' : ''
  const shift = prefix.length - start
  const highlights = ranges
    .filter(([from, to]) => from < end && to > start)
    .map(([from, to]): Range => [Math.max(from, start) + shift, Math.min(to, end) + shift])
  return { snippet: `${prefix}${text.slice(start, end)}${end < text.length ? '…' : ''}`, highlights }
}

/** 把文本按高亮区间切段，供模板渲染 */
export function highlightParts(text: string, ranges: readonly Range[] = []) {
  const parts: Array<{ text: string; mark: boolean }> = []
  let cursor = 0
  for (const [from, to] of ranges) {
    if (from > cursor) parts.push({ text: text.slice(cursor, from), mark: false })
    if (to > from) parts.push({ text: text.slice(from, to), mark: true })
    cursor = Math.max(cursor, to)
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), mark: false })
  return parts
}

interface Narrowing {
  docs: readonly SearchDoc[]
  raw: string
  scope: 'all' | 'title'
  pinyin: boolean
  ids: Set<string>
}

export class SearchEngine {
  private cache = new Map<string, Prepared>()
  private averages: { docs: readonly SearchDoc[]; scope: string; value: Record<Field, number> } | null = null
  private narrowing: Narrowing | null = null

  search(docs: readonly SearchDoc[], raw: string, options: SearchOptions = {}): SearchHit[] {
    const scope = options.scope ?? 'all'
    const parsed = parseQuery(raw)
    const terms = parsed.terms.map(canonicalText).filter(Boolean)
    const phrases = parsed.phrases.map(canonicalText).filter(Boolean)
    const excludes = parsed.excludes.map(canonicalText).filter(Boolean)
    if (!terms.length && !phrases.length && !parsed.tags.length) return []
    this.prune(docs)
    const fields = scope === 'title' ? TITLE_FIELDS : ALL_FIELDS
    const usePinyin = pinyinReady() && terms.some(pinyinTerm)

    const candidates = docs.filter((doc) => {
      const prepared = this.prepare(doc, usePinyin)
      if (!parsed.tags.every((tag) => prepared.tagKeys.includes(tag))) return false
      return !excludes.some((needle) => fields.some((field) => occurrences(prepared.fields[field], needle).exact.length > 0))
    })

    if (!terms.length && !phrases.length) {
      this.narrowing = null
      return candidates
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, options.limit ?? candidates.length)
        .map((doc) => this.hit(doc, 1, [], scope))
    }

    const averages = this.averagesFor(docs, scope)
    const evaluate = (doc: SearchDoc) => {
      const prepared = this.cache.get(doc.id)!
      let score = 0
      let matchedTerms = 0
      let matchedPhrases = 0
      for (const [index, needle] of [...phrases, ...terms].entries()) {
        const isPhrase = index < phrases.length
        let matched = false
        for (const field of fields) {
          const text = prepared.fields[field]
          const found = occurrences(text, needle)
          const prefixAllowed = !isPhrase && needle.length >= 2 && (needle.length > 2 || field === 'title' || field === 'tags')
          let tf = found.exact.length + (prefixAllowed ? PREFIX_WEIGHT * found.prefix.length : 0)
          if (!tf && !isPhrase && usePinyin && pinyinTerm(needle) && (field === 'title' || field === 'tags')) {
            if (prepared.pinyin?.some((form) => form.includes(needle))) tf = PINYIN_WEIGHT
          }
          if (!tf) continue
          matched = true
          score += WEIGHTS[field] * saturate(tf, text.length, averages[field])
        }
        if (matched) { if (isPhrase) matchedPhrases += 1; else matchedTerms += 1 }
      }
      return { score, matchedTerms, matchedPhrases }
    }

    const pool = this.narrowed(docs, raw, scope, usePinyin, parsed)
    const andHits: Array<{ doc: SearchDoc; score: number }> = []
    for (const doc of candidates) {
      if (pool && !pool.has(doc.id)) continue
      const result = evaluate(doc)
      if (result.matchedPhrases === phrases.length && result.matchedTerms === terms.length) andHits.push({ doc, score: result.score })
    }
    this.narrowing = { docs, raw, scope, pinyin: usePinyin, ids: new Set(andHits.map((item) => item.doc.id)) }

    let hits = andHits
    if (!hits.length && terms.length + phrases.length > 1) {
      hits = []
      for (const doc of candidates) {
        const result = evaluate(doc)
        if (result.matchedPhrases === phrases.length && (result.matchedTerms > 0 || !terms.length)) hits.push({ doc, score: result.score })
      }
    }

    const text = canonicalText([...parsed.terms, ...parsed.phrases].join(' '))
    const signals = options.signals ?? {}
    const favorites = new Set(signals.favorites ?? [])
    const recent = new Map((signals.recent ?? []).map((id, index) => [id, index]))
    const recentSize = Math.max(recent.size, 1)
    const now = options.now ?? Date.now()
    const ranked = hits.map(({ doc, score }) => {
      const title = this.cache.get(doc.id)!.title.text
      if (title === text) score += EXACT_TITLE_BONUS
      else if (title.startsWith(text)) score += TITLE_PREFIX_BONUS
      const updated = Date.parse(doc.updatedAt)
      if (Number.isFinite(updated)) score += RECENCY_BONUS * Math.exp(-Math.max(0, now - updated) / DAY_MS / RECENCY_DAYS)
      let boost = 1
      if (favorites.has(doc.id)) boost += 0.15
      const rank = recent.get(doc.id)
      if (rank !== undefined) boost += 0.2 * (1 - rank / recentSize)
      const clicks = signals.clicks?.[doc.id] ?? 0
      if (clicks > 0) boost += Math.min(0.3, 0.1 * Math.log2(1 + clicks))
      return { doc, score: score * boost }
    })
    ranked.sort((a, b) => b.score - a.score || b.doc.updatedAt.localeCompare(a.doc.updatedAt))
    const needles = [...phrases, ...terms]
    return ranked
      .slice(0, options.limit ?? ranked.length)
      .map(({ doc, score }) => this.hit(doc, Math.max(1, Math.round(score * 100)), needles, scope))
  }

  /** 查询是上一次的延长时，AND 命中集只会缩小，直接在上一次的结果里过滤 */
  private narrowed(docs: readonly SearchDoc[], raw: string, scope: string, pinyin: boolean, parsed: ParsedQuery) {
    const last = this.narrowing
    if (!last || last.docs !== docs || last.scope !== scope || last.pinyin !== pinyin || parsed.tags.length) return null
    if (!raw.startsWith(last.raw) || raw === last.raw) return null
    const previous = parseQuery(last.raw)
    if (previous.tags.length || previous.phrases.length || previous.excludes.length) return null
    const safe = previous.terms.map(canonicalText).filter(Boolean).every((term) => !isLatinAt(term, term.length - 1) || term.length >= 3)
    return safe && previous.terms.length ? last.ids : null
  }

  private hit(doc: SearchDoc, score: number, needles: string[], scope: 'all' | 'title'): SearchHit {
    const prepared = this.cache.get(doc.id)!
    const titleHighlights = matchRanges(prepared.title, needles)
    if (scope === 'title') return { id: doc.id, score, snippet: '', highlights: [], titleHighlights }
    if (!prepared.previewCanonical) return { id: doc.id, score, snippet: LOCKED_SNIPPET, highlights: [], titleHighlights }
    const { snippet, highlights } = clip(prepared.preview, matchRanges(prepared.previewCanonical, needles))
    return { id: doc.id, score, snippet, highlights, titleHighlights }
  }

  private prepare(doc: SearchDoc, withPinyin: boolean): Prepared {
    const key = `${doc.updatedAt}\u0000${doc.title}\u0000${doc.tags.join('\u0000')}`
    let prepared = this.cache.get(doc.id)
    if (!prepared || prepared.key !== key || prepared.markdown !== doc.markdown) {
      const text = doc.markdown === null ? null : pageText(doc.markdown)
      const title = canonical(doc.title)
      prepared = {
        key,
        markdown: doc.markdown,
        title,
        tagKeys: doc.tags.map(normalize),
        fields: {
          title: title.text,
          tags: canonicalText(doc.tags.join(' ')),
          headings: text ? canonicalText(text.headings) : '',
          body: text ? canonicalText(text.body) : '',
        },
        preview: text?.preview ?? '',
        previewCanonical: text ? canonical(text.preview) : null,
        pinyin: null,
      }
      this.cache.set(doc.id, prepared)
      this.averages = null
    }
    if (withPinyin && !prepared.pinyin) prepared.pinyin = [doc.title, ...doc.tags].flatMap(pinyinForms)
    return prepared
  }

  private averagesFor(docs: readonly SearchDoc[], scope: string) {
    if (this.averages?.docs === docs && this.averages.scope === scope) return this.averages.value
    const value: Record<Field, number> = { title: 0, tags: 0, headings: 0, body: 0 }
    for (const doc of docs) {
      const prepared = this.cache.get(doc.id)
      if (!prepared) continue
      for (const field of ALL_FIELDS) value[field] += prepared.fields[field].length
    }
    for (const field of ALL_FIELDS) value[field] /= Math.max(docs.length, 1)
    this.averages = { docs, scope, value }
    return value
  }

  private prune(docs: readonly SearchDoc[]) {
    if (this.cache.size <= docs.length * 2 + 64) return
    const keep = new Set(docs.map((doc) => doc.id))
    for (const id of this.cache.keys()) if (!keep.has(id)) this.cache.delete(id)
  }
}
