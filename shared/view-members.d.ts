export interface ResolvedViewMember {
  id: string
  title: string
  reason: 'anchor' | 'subtree' | 'link' | 'pin'
  note?: string
}

export function resolveViewMembers(
  pages: readonly {
    id: string
    title?: string
    parentId?: string | null
    sortKey?: number
    markdown?: string
    deletedAt?: string | null
  }[],
  view: {
    anchors?: readonly string[]
    includeSubtree?: boolean
    linkDepth?: number
    pins?: readonly string[]
    excludes?: readonly string[]
    excludedPages?: readonly string[]
    notes?: Readonly<Record<string, string>>
  },
): ResolvedViewMember[]
