export type PageId = string
export type StorageKind = 'local' | 'smb' | 's3' | 'backend'

export interface StorageSource {
  id: string
  name: string
  kind: StorageKind
  path: string
  available?: boolean
  temporary?: boolean
}

export interface Page {
  id: PageId
  title: string
  icon: string
  parentId: PageId | null
  sortKey: number
  markdown: string
  tags: string[]
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  /** 主存储源：多客户端协作的唯一真相源；日常保存只写入这里 */
  storageSourceId: string
  /** 页面目前落在哪些工作区。保存只写主源，不再扇出到其它源。 */
  storageSourceIds?: string[]
}

export interface Workspace {
  id: string
  name: string
  sources: StorageSource[]
}

export interface PageTreeNode extends Page {
  children: PageTreeNode[]
}

export interface PageLink {
  fromPageId: PageId
  toPageId: PageId
}

export interface PageRevision {
  id: string
  savedAt: string
  title: string
}

export interface SearchResult {
  page: Page
  score: number
  snippet: string
  /** snippet / title 中的命中区间（UTF-16 偏移） */
  highlights?: [number, number][]
  titleHighlights?: [number, number][]
  sourceName: string
  sourceKind: StorageKind
}

export interface TagSummary {
  name: string
  count: number
}

export interface WorkspaceSnapshot {
  workspace: Workspace
  pages: Page[]
}

export interface WorkspacePreferences {
  favoritePageIds: PageId[]
  recentPageIds: PageId[]
  collapsedPageIds: PageId[]
  spellcheckEnabled: boolean
  sourceMode: boolean
  liveMarkdownEnabled?: boolean
  storageSourceOrder: string[]
  skillsSectionCollapsed: boolean
  /** 侧栏「我的视图」是否收起 */
  viewsSectionCollapsed?: boolean
  /** 本机正在看的视图。空表示整个工作区 */
  activeViewId?: string | null
}
