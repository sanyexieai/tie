// 视图解析。成员规则在 shared/view-members.js，与 tie-local `resolve_members` 一致。
import type { Page, PageId } from '@/types'
import { resolveViewMembers } from '../../shared/view-members.js'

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

/** 与 Rust `resolve_members` 相同的顺序和原因。 */
export function resolveView(pages: readonly Page[], view: ViewDefinition): ViewMember[] {
  return resolveViewMembers(pages, view)
}

export function memberIds(members: readonly ViewMember[]) {
  return new Set<PageId>(members.map((member) => member.id))
}
