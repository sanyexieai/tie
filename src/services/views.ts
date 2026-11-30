// 视图解析。规则与 tie-local `views.rs` 一致：锚点、子树、出链、固定收入，再应用单页和分支排除。
import type { Page, PageId } from '@/types'
import { isEncryptedMarkdown } from '@/services/encrypted-markdown'

export type ViewReason = 'anchor' | 'subtree' | 'link' | 'pin'

export interface ViewDefinition {
  id: string
  title: string
  anchors: string[]
  includeSubtree: boolean
  linkDepth: number
  pins: string[]
  excludes: string[]
  excludedPages?: string[]
  purpose?: string
  notes?: Record<string, string>
  /** 这份定义写在哪个工作区。浏览器演示工作区为空 */
  sourceId?: string
}

export interface ViewMember {
  id: string
  title: string
  reason: ViewReason
  note?: string
}

export interface ViewMembersPatch {
  add?: string[]
  unpin?: string[]
  exclude?: string[]
  excludeSubtrees?: string[]
  restore?: string[]
  notes?: Record<string, string>
}

export function patchViewMembers(view: ViewDefinition, patch: ViewMembersPatch): ViewDefinition {
  const restore = new Set(patch.restore ?? [])
  const unpin = new Set(patch.unpin ?? [])
  const notes = { ...view.notes }
  for (const [id, note] of Object.entries(patch.notes ?? {})) {
    if (note.trim()) notes[id] = note.trim()
    else delete notes[id]
  }
  return {
    ...view,
    pins: [...new Set([...view.pins.filter((id) => !unpin.has(id)), ...(patch.add ?? [])])],
    excludes: [...new Set([...view.excludes.filter((id) => !restore.has(id)), ...(patch.excludeSubtrees ?? [])])],
    excludedPages: [...new Set([...(view.excludedPages ?? []).filter((id) => !restore.has(id)), ...(patch.exclude ?? [])])],
    notes,
  }
}

export function emptyView(title: string, anchorId: string): ViewDefinition {
  return { id: '', title, anchors: [anchorId], includeSubtree: true, linkDepth: 1, pins: [], excludes: [] }
}

export function renamedView(view: ViewDefinition, title: string): ViewDefinition {
  const next = title.trim()
  if (!next || [...next].length > 80) throw new Error('视图名称需要 1 到 80 个字符')
  return { ...view, title: next }
}

/** 再加一个锚点。这一页会带上子树，并按视图的出链层数展开。 */
export function withAnchor(view: ViewDefinition, pageId: string): ViewDefinition {
  if (view.anchors.includes(pageId)) return view
  return {
    ...view,
    anchors: [...view.anchors, pageId],
    pins: view.pins.filter((id) => id !== pageId),
    excludes: view.excludes.filter((id) => id !== pageId),
    excludedPages: view.excludedPages?.filter((id) => id !== pageId),
  }
}

export function withoutAnchor(view: ViewDefinition, pageId: string): ViewDefinition {
  if (!view.anchors.includes(pageId)) return view
  const anchors = view.anchors.filter((id) => id !== pageId)
  return { ...view, anchors }
}

export function withScope(view: ViewDefinition, scope: { includeSubtree?: boolean, linkDepth?: number }): ViewDefinition {
  const linkDepth = scope.linkDepth === undefined ? view.linkDepth : Math.min(4, Math.max(0, Math.trunc(scope.linkDepth)))
  return { ...view, includeSubtree: scope.includeSubtree ?? view.includeSubtree, linkDepth }
}

function outgoing(page: Page, byId: Map<string, Page>, byTitle: Map<string, string>) {
  if (isEncryptedMarkdown(page.markdown)) return []
  const found = new Set<string>()
  const idPattern = /tie:\/\/page\/([A-Za-z0-9_-]+)/g
  for (const match of page.markdown.matchAll(idPattern)) {
    if (byId.has(match[1])) found.add(match[1])
  }
  const wiki = /\[\[([^\]\n]+)\]\]/g
  for (const match of page.markdown.matchAll(wiki)) {
    const id = byTitle.get(match[1].trim().toLocaleLowerCase())
    if (id) found.add(id)
  }
  return [...found]
}

/** 与 Rust `resolve_members` 相同的顺序和原因。 */
export function resolveView(pages: readonly Page[], view: ViewDefinition): ViewMember[] {
  const live = pages.filter((page) => !page.deletedAt)
  const byId = new Map(live.map((page) => [page.id, page]))
  const byTitle = new Map<string, string>()
  for (const page of live) byTitle.set(page.title.toLocaleLowerCase(), page.id)
  const byParent = new Map<string, Page[]>()
  for (const page of live) {
    if (!page.parentId) continue
    const list = byParent.get(page.parentId) ?? []
    list.push(page)
    byParent.set(page.parentId, list)
  }
  for (const children of byParent.values()) {
    children.sort((a, b) => a.sortKey - b.sortKey || a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
  }

  const excludedBranches = new Set<string>()
  for (const id of view.excludes) {
    const pending = [id]
    while (pending.length) {
      const current = pending.pop()!
      if (!byId.has(current) || excludedBranches.has(current)) continue
      excludedBranches.add(current)
      for (const child of byParent.get(current) ?? []) pending.push(child.id)
    }
  }
  const excluded = new Set([...excludedBranches, ...(view.excludedPages ?? [])])

  const reasons = new Map<string, ViewReason>()
  const order: string[] = []
  const add = (id: string, reason: ViewReason) => {
    if (excluded.has(id) || reasons.has(id) || !byId.has(id)) return
    reasons.set(id, reason)
    order.push(id)
  }

  for (const id of view.anchors) {
    if (!byId.has(id) || excludedBranches.has(id)) continue
    add(id, 'anchor')
    if (!view.includeSubtree) continue
    const queue = [id]
    const visited = new Set<string>()
    while (queue.length) {
      const parent = queue.shift()!
      if (visited.has(parent)) continue
      visited.add(parent)
      for (const child of byParent.get(parent) ?? []) {
        if (excludedBranches.has(child.id)) continue
        add(child.id, 'subtree')
        queue.push(child.id)
      }
    }
  }

  let frontier = [...order]
  const depth = Math.min(Math.max(view.linkDepth, 0), 4)
  for (let hop = 0; hop < depth; hop += 1) {
    const next = new Set<string>()
    for (const id of frontier) {
      const page = byId.get(id)
      if (!page) continue
      for (const target of outgoing(page, byId, byTitle)) {
        if (!reasons.has(target) && !excluded.has(target) && byId.has(target)) next.add(target)
      }
    }
    if (!next.size) break
    frontier = [...next].sort()
    for (const id of frontier) add(id, 'link')
  }

  for (const id of view.pins) add(id, 'pin')
  return order.map((id) => ({
    id, title: byId.get(id)?.title ?? '', reason: reasons.get(id)!,
    ...(view.notes?.[id] ? { note: view.notes[id] } : {}),
  }))
}

export function memberIds(members: readonly ViewMember[]) {
  return new Set<PageId>(members.map((member) => member.id))
}
