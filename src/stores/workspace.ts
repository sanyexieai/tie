import { computed, ref, watch } from 'vue'
import { acceptHMRUpdate, defineStore } from 'pinia'
import { backendService, backendWorkspaceSource, isBackendRemoteSourceId, isBackendSourceId, type ShareSummary } from '@/services/backend'
import { backendSyncScope, changedManifestIds, holdBrowserManifest, rememberBrowserManifest, rememberedBrowserManifest, removedManifestIds, type LocalSyncVersions } from '@/services/backend-sync'
import { invalidateRegisteredFiles } from '@/services/files'
import { mergePageSourceIds, mergePagesById, normalizePageSources, pageBoundToSource, pageContentEqual, pageSourceIds, pageWriteEqual, prunePageSources, remapPageSourceIds, withPageSources } from '@/services/page-sources'
import { connectPublication, linkedCopy, synchronizePublication, type LinkResult, type Resolution } from '@/services/knowledge-links'
import { sameText, type TextPair } from '@/services/knowledge-merge'
import type { PublicationReceipt } from '@/services/knowledge-publication'
import { reconcileSaveAgainstRemote } from '@/services/save-reconcile'
import { isLocalWinningConflict } from '@/services/storage/sync-merge'
import { loadLocalS3Providers, loadS3ProviderMetadata, refreshS3Providers, s3StorageSource, takeS3SourceIdRemap, buildS3SourceIdHealingRemap } from '@/services/s3'
import { captureStartupPages, mergeStartupPages, pageChangedSinceStartup } from '@/services/startup-pages'
import { containsCredential } from '@/services/knowledge-safety'
import { isPrivateSourceId, isCloudStorageSourceId, isLocalStorageSourceId, isTemporaryStorageSourceId } from '@/services/storage-identity'
import { dedupeStorageSources, isWorkspaceFileSource, uniqueSourceIds } from '@/services/storage-sources'
import { sourceStatusStore, syncQueue, storageRegistry } from '@/services/storage'
import { transferPreservesHistory } from '@/services/transfer-policy'
import { isMobileSupportedStorageKind, isMobileSupportedStorageSource, usesMobileUi } from '@/services/platform'
import { migratePageWorkspaceHrefs } from '@/services/link-runtime'
import { runFileHrefMigrationOnce } from '@/services/workspace-migrations'
import { workspaceService } from '@/services/workspace'
import { useBackendStore } from '@/stores/backend'
import { encryptMarkdown, isEncryptedMarkdown, lockAllWorkspaceEncryption } from '@/services/encrypted-markdown'
import { cacheProtectedPage, clearProtectedPages, protectedPageAuthorization, protectedPageView } from '@/services/protected-pages'
import { fuseSearchResults, useSemanticSearch } from '@/services/hybrid-search'
import { SearchEngine, loadPinyin, pinyinReady, wantsPinyin, type SearchDoc } from '@/services/search'
import { deleteView as deleteStoredView, loadViews, saveView, updateViewMembers } from '@/services/view-store'
import { emptyView, memberIds, renamedView, resolveView, withAnchor, withoutAnchor, withScope, type ViewDefinition, type ViewMember, type ViewMembersPatch } from '@/services/views'
import { copyPagesWithNewIds, pageAndDescendants } from '@/services/share-set'
import { pickAccountWorkspace as pickPersonalWorkspace } from '@/services/browser-backend'
import { clearSearchHistory as clearStoredSearchHistory, loadSearchHistory, recordSearchOpen as recordStoredSearchOpen, removeSearchQuery } from '@/services/search-history'
import type { SyncConflict, SyncResult } from '@/services/storage/types'
import {
  connectSkill,
  disconnectSkill,
  listSkillConnections,
  type SkillConnection,
} from '@/services/codex-mcp'
import type { Page, PageId, PageLink, PageRevision, PageTreeNode, SearchResult, StorageKind, StorageSource, TagSummary, Workspace } from '@/types'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

interface BackendSyncProgress {
  sourceId: string
  stage: 'connecting' | 'pages' | 'assets' | 'files' | 'reviews'
  completed: number
  total: number
}

interface BackendSyncReport {
  mode?: string
  pushed: number
  pulled: number
  conflicts: string[]
  message?: string
  protectionConflicts?: (SyncConflict & { localEncrypted: boolean; remoteEncrypted: boolean })[]
  changed?: boolean
  changedPages?: Page[]
  removedPageIds?: string[]
  reviewPageIds?: string[]
  assetPageIds?: string[]
  fileIds?: string[]
  viewIds?: string[]
  viewConflicts?: string[]
  localVersions?: LocalSyncVersions
}

function sortSourcesByOrder(sources: StorageSource[], order: string[]) {
  const index = new Map(order.map((id, position) => [id, position]))
  return [...sources].sort((a, b) => {
    const left = index.get(a.id) ?? Number.MAX_SAFE_INTEGER
    const right = index.get(b.id) ?? Number.MAX_SAFE_INTEGER
    return left - right || a.name.localeCompare(b.name, 'zh-CN')
  })
}

/** 未绑定任何云端源：只有本机目录/SMB，不存在跨端「远端」。 */
function pageIsLocalOnly(page: Pick<Page, 'storageSourceId' | 'storageSourceIds'>) {
  return pageSourceIds(page).every((id) => isLocalStorageSourceId(id))
}

export const useWorkspaceStore = defineStore('workspace', () => {
  const backend = useBackendStore()
  function protectionAccountKey() { return JSON.stringify([backend.profile.endpoint, backend.profile.user?.id, Boolean(backend.profile.accessToken)]) }
  watch(protectionAccountKey, () => { clearProtectedPages(); lockAllWorkspaceEncryption() }, { flush: 'sync' })
  const workspace = ref<Workspace | null>(null)
  const pages = ref<Page[]>([])
  const pagesChangingProtection = new Map<PageId, Set<() => void>>()

  function holdPageForProtectionChange(pageId: PageId) {
    const holds = pagesChangingProtection.get(pageId) ?? new Set<() => void>()
    const releaseManifest = desktopCanSync() ? () => {} : holdBrowserManifest()
    holds.add(releaseManifest)
    pagesChangingProtection.set(pageId, holds)
    return () => {
      if (!holds.delete(releaseManifest)) return
      releaseManifest()
      if (holds.size || pagesChangingProtection.get(pageId) !== holds) return
      pagesChangingProtection.delete(pageId)
      const deferred = deferredBackendPages.get(pageId)
      if (deferred) {
        const apply = async () => {
          if (deferredBackendPages.get(pageId) === deferred) await applyBackendPageChanges([deferred.before], [deferred.after], [])
        }
        // The in-flight report may contain a newer copy of this deferred page.
        void (backendSyncFlight ? backendSyncFlight.then(apply, apply) : apply()).catch((reason) => {
          backend.error = reason instanceof Error ? reason.message : '页面更新尚未载入'
        })
      }
      scheduleBackendSync()
    }
  }
  const activePageId = ref<PageId | null>(null)
  const treeRevealRequest = ref(0)
  const storageSourceOrder = ref<string[]>([])
  const showingTrash = ref(false)
  const showingSearch = ref(false)
  const showingTags = ref(false)
  const showingGraph = ref(false)
  const showingRecent = ref(false)
  const showingFavorites = ref(false)
  const showingSkills = ref(false)
  const showingEncryptedDraft = ref(false)
  const encryptedDraftSourceId = ref('')
  const showingSkillManager = ref(false)
  const activeSkillId = ref<string | null>(null)
  const skillConnections = ref<SkillConnection[]>([])
  const skillsLoading = ref(false)
  const showingCommandPalette = ref(false)
  const selectedTag = ref<string | null>(null)
  const tagStorageSourceId = ref<string | null>(null)
  const searchQuery = ref('')
  const searchOutsideView = ref(false)
  const views = ref<ViewDefinition[]>([])
  const activeViewId = ref<string | null>(null)
  const pageSelectionMode = ref(false)
  const selectedPageIds = ref<PageId[]>([])
  const viewPickerPageIds = ref<PageId[]>([])
  const viewPickerTargetId = ref<string | null>(null)
  const viewNotice = ref('')
  const viewError = ref('')
  const viewSyncConflicts = ref<string[]>([])
  const lastViewExclusion = ref<{ viewId: string; pageIds: string[] } | null>(null)
  const viewCollapsedPageIds = ref<Record<string, string[]>>({})
  const searchStorageSourceId = ref<string | null>(null)
  const commandQuery = ref('')
  const outlineScrollTarget = ref<number | null>(null)
  const outlineScrollRequest = ref(0)
  const saving = ref(false)
  const reloading = ref(false)
  const initialized = ref(false)
  const publicShare = ref(false)
  const initializationStage = ref('正在准备应用…')
  const backgroundStarted = ref(false)
  let editorSaveHandler: (() => Promise<boolean>) | undefined
  let editorHasUnsavedChanges: (() => boolean) | undefined
  let editorLeaveHandler: (() => Promise<boolean>) | undefined
  function registerEditorLeaveHandler(handler: () => Promise<boolean>) {
    editorLeaveHandler = handler
    return () => { if (editorLeaveHandler === handler) editorLeaveHandler = undefined }
  }
  function registerEditorSaveHandler(handler: () => Promise<boolean>, isDirty?: () => boolean) {
    editorSaveHandler = handler
    editorHasUnsavedChanges = isDirty
    return () => { if (editorSaveHandler === handler) { editorSaveHandler = undefined; editorHasUnsavedChanges = undefined } }
  }
  const favoritePageIds = ref<PageId[]>([])
  const recentPageIds = ref<PageId[]>([])
  const collapsedPageIds = ref<PageId[]>([])
  const spellcheckEnabled = ref(true)
  const sourceMode = ref(false)
  const liveMarkdownEnabled = ref(false)
  const skillsSectionCollapsed = ref(true)
  const viewsSectionCollapsed = ref(false)
  // A -> B -> A also invalidates work that began under the original session.
  let accountEpoch = 0
  watch(protectionAccountKey, (_, previous) => {
    const fromGuest = !JSON.parse(previous)[2]
    accountEpoch++
    publicationStates.value = {}
    for (const holds of pagesChangingProtection.values()) for (const release of holds) release()
    pagesChangingProtection.clear()
    if (backendSyncTimer) window.clearTimeout(backendSyncTimer)
    backendSyncTimer = undefined
    backendSyncFlight = null
    teamRefreshFlight = null
    backendSyncWorkspaceId = ''
    backendSyncMode.value = 'idle'
    backendSyncRunning.value = false
    backendSyncProgress.value = null
    backendSyncLastCompletedAt.value = null
    backendSyncCursor.value = {}
    backendViewVersions.clear()
    backendConflictIds.clear()
    deferredBackendPages.clear()
    syncConflicts.value = new Map()
    teamSources.value = []
    sharedSources.value = []
    sharedPageRoles.value = {}
    sharedRootIds.value = []
    teamRoles.value = {}
    shareList.value = []
    sourceStatusStore.clear()
    syncQueueVersion.value++
    if (!workspace.value) return
    selectedTag.value = null
    tagStorageSourceId.value = null
    searchQuery.value = ''
    commandQuery.value = ''
    clearPageSelection()
    // While signed out, native snapshots only expose unbound/Git folders.
    const anonymous = new Set(fromGuest ? workspace.value.sources
      .filter((s) => s.available !== false && !isPrivateSourceId(s.id) && (s.kind === 'local' || s.kind === 'smb'))
      .map((s) => s.id) : [])
    const keep = (id: string) => isTemporaryStorageSourceId(id) || id === 'source-demo-local' || anonymous.has(id)
    if (!pages.value.some((p) => p.id === activePageId.value && keep(p.storageSourceId))) activePageId.value = null
    activeViewId.value = null
    views.value = []
    workspace.value = { ...workspace.value, sources: workspace.value.sources.filter((s) => keep(s.id)) }
    pages.value = pages.value.filter((p) => keep(p.storageSourceId))
  }, { flush: 'sync' })
  const teamSources = ref<StorageSource[]>([])
  const teamRoles = ref<Record<string, string>>({})
  const sharedSources = ref<StorageSource[]>([])
  const sharedPageRoles = ref<Record<PageId, string>>({})
  const sharedRootIds = ref<PageId[]>([])
  const shareList = ref<ShareSummary[]>([])
  const s3ProvidersVersion = ref(0)
  const syncQueueVersion = ref(0)
  const syncConflicts = ref<Map<PageId, SyncConflict & { sourceId: string }>>(new Map())
  const syncConflictsCount = computed(() => syncConflicts.value.size)
  let updatingStartupSources = false
  const syncConflictPages = computed(() => [...syncConflicts.value.entries()]
    .map(([pageId, conflict]) => {
      const page = pages.value.find((item) => item.id === pageId)
      const source = allSources.value.find((item) => item.id === conflict.sourceId)
      return page && !page.deletedAt ? { pageId, conflict, page, source } : null
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item)))

  const rawSources = computed(() => dedupeStorageSources([
    ...(workspace.value?.sources ?? []).filter((source) => (
      isWorkspaceFileSource(source) || (!desktopCanSync() && isBackendSourceId(source.id))
    )),
    ...teamSources.value,
    ...sharedSources.value,
    // 桌面端只显示本地目录，后台由同步进程对齐；网页直接使用后台工作区。
    // 存量直连 S3 只读兼容（设置页已禁止新建）。
    ...(s3ProvidersVersion.value >= 0 ? loadLocalS3Providers().map(s3StorageSource) : []),
  ]))

  if (typeof window !== 'undefined') {
    window.addEventListener('tie:s3-providers-changed', () => { s3ProvidersVersion.value += 1 })
    window.addEventListener('tie:sync-queue-changed', () => { syncQueueVersion.value += 1 })
  }
  const allSources = computed(() => sortSourcesByOrder(rawSources.value, storageSourceOrder.value))
  function isTeamSourceId(sourceId: string | null | undefined) {
    return Boolean(sourceId && teamSources.value.some((source) => source.id === sourceId))
  }
  function teamRole(sourceId: string | null | undefined) {
    return sourceId ? teamRoles.value[sourceId] ?? null : null
  }
  function isSharedSourceId(sourceId: string | null | undefined) {
    return Boolean(sourceId && sharedSources.value.some((source) => source.id === sourceId))
  }
  function isCollabSourceId(sourceId: string | null | undefined) {
    return isTeamSourceId(sourceId) || isSharedSourceId(sourceId)
  }
  function canEditSource(sourceId: string | null | undefined) {
    if (publicShare.value) return false
    if (isSharedSourceId(sourceId)) return false
    const role = teamRole(sourceId)
    return !role || role === 'owner' || role === 'admin' || role === 'editor'
  }
  function pageRole(pageId: PageId | null | undefined) {
    const page = pageId ? pages.value.find((item) => item.id === pageId) : null
    if (!page) return null
    if (publicShare.value) return 'reader'
    if (isSharedSourceId(page.storageSourceId)) return sharedPageRoles.value[page.id] ?? 'reader'
    return teamRole(page.storageSourceId) ?? 'owner'
  }
  function canEditPage(pageId: PageId | null | undefined) {
    if (publicShare.value) return false
    const page = pageId ? pages.value.find((item) => item.id === pageId) : null
    if (!page) return false
    if (isSharedSourceId(page.storageSourceId)) return sharedPageRoles.value[page.id] === 'editor'
    return canEditSource(page.storageSourceId)
  }
  function isSharedRoot(pageId: PageId | null | undefined) {
    return Boolean(pageId && sharedRootIds.value.includes(pageId))
  }
  const pendingSyncCount = computed(() => syncQueueVersion.value >= 0 ? syncQueue.count() : 0)
  function pageHasPendingRemoteSave(pageId: PageId | null | undefined) {
    void syncQueueVersion.value
    if (!pageId) return false
    return syncQueue.list().some((item) => item.operation === 'save' && item.page.id === pageId)
  }
  function sourceRuntimeStatus(sourceId: string) {
    void syncQueueVersion.value
    return sourceStatusStore.get(sourceId)
  }
  const defaultStorageSourceId = computed(() => {
    const visible = usesMobileUi.value
      ? allSources.value.filter((source) => isMobileSupportedStorageSource(source))
      : allSources.value
    const candidates = visible.filter((source) => !source.temporary && !isPrivateSourceId(source.id) && !isCollabSourceId(source.id))
    const pool = candidates.filter((source) => source.available !== false)
    return pool.find((source) => isCloudStorageSourceId(source.id))?.id
      ?? pool[0]?.id
      ?? null
  })
  const activeStorageSourceId = defaultStorageSourceId
  const activeSkill = computed(() => skillConnections.value.find((item) => item.id === activeSkillId.value) ?? null)
  const skillsWorkspaceSource = computed(() => {
    const preferred = defaultStorageSourceId.value
      ? allSources.value.find((source) => source.id === defaultStorageSourceId.value)
      : null
    if (preferred && (preferred.kind === 'local' || preferred.kind === 'smb') && preferred.available !== false && preferred.path) {
      return preferred
    }
    return allSources.value.find((source) => (
      !source.temporary
      && (source.kind === 'local' || source.kind === 'smb')
      && source.available !== false
      && Boolean(source.path)
    )) ?? null
  })

  const activePage = computed(() => pages.value.find((page) => page.id === activePageId.value && !page.deletedAt) ?? null)
  const trashedPages = computed(() => pages.value
    .filter((page) => page.deletedAt)
    .sort((a, b) => b.deletedAt!.localeCompare(a.deletedAt!)))
  const favoritePages = computed(() => favoritePageIds.value.map((id) => pages.value.find((page) => page.id === id && !page.deletedAt)).filter((page): page is Page => Boolean(page)))
  const recentPages = computed(() => recentPageIds.value.map((id) => pages.value.find((page) => page.id === id && !page.deletedAt)).filter((page): page is Page => Boolean(page)))
  const links = computed<PageLink[]>(() => {
    const linkPattern = /\]\(tie:\/\/page\/([A-Za-z0-9_-]+)\)/g
    return pages.value.filter((page) => !page.deletedAt).flatMap((page) => {
      const view = protectedPageView(page)
      const matches = [...(view?.markdown ?? '').matchAll(linkPattern)]
      return matches.map((match) => ({ fromPageId: page.id, toPageId: match[1] }))
    })
  })
  const searchEngine = new SearchEngine()
  const titleSearchEngine = new SearchEngine()
  const pinyinVersion = ref(0)
  const searchHistory = ref(loadSearchHistory())
  function preparePinyin(query: string) {
    if (!pinyinReady() && wantsPinyin(query)) void loadPinyin().then((ok) => { if (ok) pinyinVersion.value += 1 })
  }
  watch([searchQuery, commandQuery], ([search, command]) => { preparePinyin(search); preparePinyin(command) })
  const searchSignals = computed(() => ({ favorites: favoritePageIds.value, recent: recentPageIds.value, clicks: searchHistory.value.clicks }))
  const activeView = computed(() => views.value.find((view) => view.id === activeViewId.value) ?? null)
  const treeCollapsedPageIds = computed(() => activeViewId.value
    ? viewCollapsedPageIds.value[activeViewId.value] ?? []
    : collapsedPageIds.value)
  const viewMembers = computed<ViewMember[]>(() => {
    if (!activeView.value) return []
    const readable = pages.value.filter((page) => !activeView.value?.sourceId || pageBoundToSource(page, activeView.value.sourceId)).map((page) => {
      const unlocked = protectedPageView(page)
      return unlocked ? { ...page, markdown: unlocked.markdown } : page
    })
    return resolveView(readable, activeView.value)
  })
  const viewMemberIdSet = computed(() => activeView.value ? memberIds(viewMembers.value) : null)
  function pageInActiveView(pageId: PageId) {
    return !viewMemberIdSet.value || viewMemberIdSet.value.has(pageId)
  }
  const searchPages = computed(() => {
    const byId = new Map<PageId, Page>()
    for (const page of pages.value) {
      if (!page.deletedAt && !byId.has(page.id) && (!searchStorageSourceId.value || pageBoundToSource(page, searchStorageSourceId.value)) && (searchOutsideView.value || pageInActiveView(page.id))) byId.set(page.id, page)
    }
    return byId
  })
  const searchDocs = computed<SearchDoc[]>(() => [...searchPages.value.values()].map((page) => ({
    id: page.id,
    title: page.title,
    tags: page.tags,
    markdown: protectedPageView(page)?.markdown ?? null,
    updatedAt: page.updatedAt,
  })))
  const semanticHits = useSemanticSearch(() => {
    if (!searchQuery.value.trim() || !desktopCanSync()) return null
    return {
      query: searchQuery.value, pages: searchPages.value, sources: allSources.value,
      scoped: !!activeView.value && !searchOutsideView.value,
    }
  })
  const searchResults = computed<SearchResult[]>(() => {
    if (!searchQuery.value.trim()) return []
    void pinyinVersion.value
    const lexical = searchEngine.search(searchDocs.value, searchQuery.value, { signals: searchSignals.value })
    return fuseSearchResults(lexical, semanticHits.value, searchPages.value, searchQuery.value).flatMap((hit) => {
      const page = searchPages.value.get(hit.id)
      if (!page) return []
      const source = allSources.value.find((item) => item.id === page.storageSourceId)
      return [{ page, score: hit.score, snippet: hit.snippet, highlights: hit.highlights, titleHighlights: hit.titleHighlights, sourceName: source?.name ?? '未知来源', sourceKind: source?.kind ?? 'local' }]
    })
  })
  const titleSearchDocs = computed<SearchDoc[]>(() => mergePagesById(pages.value.filter((page) => !page.deletedAt && pageInActiveView(page.id)))
    .map((page) => ({ id: page.id, title: page.title, tags: page.tags, markdown: null, updatedAt: page.updatedAt })))
  /** 命令面板：同一引擎，只搜标题和标签 */
  function searchPagesByTitle(query: string, limit: number) {
    void pinyinVersion.value
    const hits = titleSearchEngine.search(titleSearchDocs.value, query, { scope: 'title', limit, signals: searchSignals.value })
    return hits.flatMap((hit) => {
      const page = pages.value.find((item) => item.id === hit.id && !item.deletedAt)
      return page ? [{ page, titleHighlights: hit.titleHighlights }] : []
    })
  }
  function recordSearchOpen(query: string, pageId: PageId) {
    const page = pages.value.find((item) => item.id === pageId)
    // 加密页面的查询词可能就是正文内容，不落盘
    const keepQuery = page && !isPrivateSourceId(page.storageSourceId) && !isEncryptedMarkdown(page.markdown) ? query : ''
    searchHistory.value = recordStoredSearchOpen(searchHistory.value, keepQuery, pageId)
  }
  function removeSearchHistoryQuery(query: string) { searchHistory.value = removeSearchQuery(searchHistory.value, query) }
  function clearSearchHistory() { searchHistory.value = clearStoredSearchHistory() }
  const tagIndex = computed<TagSummary[]>(() => {
    const counts = new Map<string, number>()
    pages.value.filter((page) => !page.deletedAt && pageInActiveView(page.id) && (!tagStorageSourceId.value || pageBoundToSource(page, tagStorageSourceId.value))).forEach((page) => page.tags.forEach((tag) => counts.set(tag, (counts.get(tag) ?? 0) + 1)))
    return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
  })
  const dimensionPages = computed(() => pages.value.filter((page) =>
    !page.deletedAt && pageInActiveView(page.id) && (!tagStorageSourceId.value || pageBoundToSource(page, tagStorageSourceId.value))))
  const taggedPages = computed(() => selectedTag.value ? pages.value.filter((page) => !page.deletedAt && pageInActiveView(page.id) && (!tagStorageSourceId.value || pageBoundToSource(page, tagStorageSourceId.value)) && page.tags.includes(selectedTag.value!)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : [])
  const tree = computed<PageTreeNode[]>(() => {
    const scopedPages = mergePagesById(pages.value.filter((page) => !page.deletedAt && pageInActiveView(page.id)))
    const children = new Map<PageId | null, Page[]>()
    scopedPages.forEach((page) => {
      let parentId = page.parentId
      if (parentId) {
        const parent = scopedPages.find((item) => item.id === parentId)
        // 多源绑定后父子可能主源不同，只要父页仍在工作区就保留层级
        if (!parent || isPrivateSourceId(parent.storageSourceId) !== isPrivateSourceId(page.storageSourceId)) parentId = null
      }
      const list = children.get(parentId) ?? []
      list.push({ ...page, parentId })
      children.set(parentId, list)
    })
    const build = (parentId: PageId | null): PageTreeNode[] => (children.get(parentId) ?? [])
      .sort((a, b) => a.sortKey - b.sortKey || a.title.localeCompare(b.title, 'zh-CN'))
      .map((page) => ({ ...page, children: build(page.id) }))
    return build(null)
  })

  function syncStorageSourceOrder(sources: StorageSource[] = rawSources.value) {
    const ids = new Set(sources.map((source) => source.id))
    const next = uniqueSourceIds(storageSourceOrder.value.filter((id) => ids.has(id)))
    sources.forEach((source) => {
      if (!next.includes(source.id)) next.push(source.id)
    })
    // 内容未变时不要赋新数组，否则设置页模板里 canMove 会在渲染期触发无限更新。
    if (next.length === storageSourceOrder.value.length && next.every((id, index) => id === storageSourceOrder.value[index])) {
      return
    }
    storageSourceOrder.value = next
  }

  /** 设置页可见的源顺序（移动端会过滤不支持的 kind）。 */
  function visibleStorageSourceOrder() {
    const byId = new Map(rawSources.value.map((source) => [source.id, source]))
    return storageSourceOrder.value.filter((id) => {
      const source = byId.get(id)
      if (!source) return false
      if (usesMobileUi.value && !isMobileSupportedStorageSource(source)) return false
      return true
    })
  }

  function canMoveStorageSource(sourceId: string, direction: -1 | 1) {
    // 只读判断，禁止在渲染路径里写 storageSourceOrder。
    const order = visibleStorageSourceOrder()
    const index = order.indexOf(sourceId)
    if (index === -1) return false
    const target = index + direction
    return target >= 0 && target < order.length
  }

  function moveStorageSource(sourceId: string, direction: -1 | 1) {
    syncStorageSourceOrder()
    const visible = visibleStorageSourceOrder()
    const index = visible.indexOf(sourceId)
    if (index === -1) return false
    const swapWith = visible[index + direction]
    if (!swapWith) return false
    const next = [...storageSourceOrder.value]
    const from = next.indexOf(sourceId)
    const to = next.indexOf(swapWith)
    if (from === -1 || to === -1) return false
    ;[next[from], next[to]] = [next[to], next[from]]
    storageSourceOrder.value = next
    persistPreferences()
    return true
  }

  function reorderStorageSource(sourceId: string, targetId: string, position: 'before' | 'after') {
    syncStorageSourceOrder()
    if (sourceId === targetId) return false
    const order = [...storageSourceOrder.value]
    const from = order.indexOf(sourceId)
    const targetIndex = order.indexOf(targetId)
    if (from === -1 || targetIndex === -1) return false
    order.splice(from, 1)
    const insertAt = order.indexOf(targetId)
    order.splice(position === 'after' ? insertAt + 1 : insertAt, 0, sourceId)
    storageSourceOrder.value = uniqueSourceIds(order)
    persistPreferences()
    return true
  }

  watch(() => rawSources.value.map((source) => source.id).join('\n'), () => {
    const previous = storageSourceOrder.value.join('\n')
    syncStorageSourceOrder()
    if (storageSourceOrder.value.join('\n') !== previous) persistPreferences()
    // 源列表就绪或变更后清掉异机/已删源留下的幽灵绑定。
    const known = knownStorageSourceIds()
    if (updatingStartupSources || !known.size || !pages.value.length) return
    const next = pages.value.map((page) => prunePageSources(page, known))
    if (next.some((page, index) => pageSourceIds(page).join('\0') !== pageSourceIds(pages.value[index]!).join('\0'))) {
      pages.value = next
    }
  })

  function knownStorageSourceIds() {
    return new Set(allSources.value.map((source) => source.id))
  }

  function setPages(next: Page[]) {
    const known = knownStorageSourceIds()
    const current = new Map(pages.value.map((page) => [page.id, page]))
    // A conversion dialog must finish authorizing its result before a remote mode change remounts the editor.
    const visible = next.filter((p) => !isPrivateSourceId(p.storageSourceId) || known.has(p.storageSourceId))
    pages.value = mergePagesById(visible).map((page) => prunePageSources(
      pagesChangingProtection.has(page.id) ? current.get(page.id) ?? page : page,
      known,
    ))
  }

  function publicShareToken() {
    const hash = typeof window === 'undefined' ? '' : window.location?.hash ?? ''
    return hash.match(/^#\/s\/([A-Za-z0-9_-]{16,128})\/?$/)?.[1] ?? null
  }

  async function loadPublicShare(token: string) {
    publicShare.value = true
    initializationStage.value = '正在打开分享…'
    const outlineResponse = await fetch(`/api/v1/public/shares/${token}`, { cache: 'no-store' })
    if (!outlineResponse.ok) throw new Error('分享不存在或已收回')
    const outline = await outlineResponse.json() as { title: string; rootPageId: string; pages: { id: string; parentId: string | null; title: string }[] }
    const bodies = await Promise.all(outline.pages.map(async (item) => {
      const response = await fetch(`/api/v1/public/shares/${token}/pages/${encodeURIComponent(item.id)}`, { cache: 'no-store' })
      if (!response.ok) return { id: item.id, title: item.title, encrypted: true, markdown: '' }
      return await response.json() as { id: string; title: string; encrypted: boolean; markdown?: string }
    }))
    const byId = new Map(bodies.map((item) => [item.id, item]))
    const sourceId = 'public-share'
    const now = new Date().toISOString()
    const loaded = outline.pages.map((item, index) => {
      const body = byId.get(item.id)
      const encrypted = !body || body.encrypted
      return {
        id: item.id,
        title: body?.title || item.title || '无标题',
        icon: '',
        parentId: item.parentId,
        sortKey: index,
        markdown: encrypted ? '-----BEGIN TIE ENCRYPTED MARKDOWN-----\n' : (body.markdown ?? ''),
        tags: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        storageSourceId: sourceId,
        storageSourceIds: [sourceId],
      }
    })
    workspace.value = {
      id: sourceId,
      name: '分享',
      sources: [{ id: sourceId, name: '分享', kind: 'local', path: '' }],
    }
    setPages(loaded)
    activePageId.value = loaded.some((page) => page.id === outline.rootPageId) ? outline.rootPageId : loaded[0]?.id ?? null
    backgroundStarted.value = true
  }

  async function initialize() {
    const token = publicShareToken()
    if (token) {
      try { await loadPublicShare(token) }
      catch (error) {
        publicShare.value = true
        viewError.value = error instanceof Error ? error.message : '分享不存在或已收回'
      } finally {
        initialized.value = true
      }
      return
    }
    try {
      initializationStage.value = '正在读取存储配置…'
      const metadataRemap = await loadS3ProviderMetadata()
      const s3Remap = new Map([
        ...buildS3SourceIdHealingRemap([]),
        ...metadataRemap,
      ])
      initializationStage.value = '正在读取知识库文件…'
      const snapshot = await workspaceService.loadLocal()
      initializationStage.value = '正在恢复页面…'
      // loadLocal 已做过 healing；这里再合并一次 take 的瞬时 remap，避免竞态漏映射。
      const healed = s3Remap.size
        ? snapshot.pages.map((page) => remapPageSourceIds(page, s3Remap))
        : snapshot.pages
      workspace.value = snapshot.workspace
      setPages(healed)
      const preferences = workspaceService.loadPreferences(snapshot.workspace.id)
      favoritePageIds.value = preferences.favoritePageIds
      recentPageIds.value = preferences.recentPageIds
      collapsedPageIds.value = preferences.collapsedPageIds
      spellcheckEnabled.value = preferences.spellcheckEnabled
      sourceMode.value = preferences.sourceMode
      liveMarkdownEnabled.value = preferences.liveMarkdownEnabled === true
      skillsSectionCollapsed.value = preferences.skillsSectionCollapsed
      viewsSectionCollapsed.value = preferences.viewsSectionCollapsed === true
      activeViewId.value = preferences.activeViewId ?? null
      storageSourceOrder.value = preferences.storageSourceOrder.map((id) => s3Remap.get(id) ?? id)
      activePageId.value = preferences.recentPageIds
        .map((pageId) => healed.find((page) => page.id === pageId && !page.deletedAt)?.id)
        .find((pageId): pageId is PageId => Boolean(pageId))
        ?? healed.find((page) => !page.deletedAt)?.id
        ?? null
      syncStorageSourceOrder()
      if (s3Remap.size) persistPreferences()
      if (activePageId.value) expandPageAncestors(activePageId.value)
    } catch (error) {
      console.error('工作区初始化失败', error)
    } finally {
      initialized.value = true
    }
  }

  let backgroundInitialization: Promise<void> | null = null
  function initializeBackground() {
    if (publicShare.value) return Promise.resolve()
    backgroundStarted.value = true
    if (backgroundInitialization) return backgroundInitialization
    backgroundInitialization = (async () => {
      void refreshViews(false).catch((error) => { console.warn('视图加载失败', error) })
      updatingStartupSources = true
      try {
        await refreshS3Providers({ migrateLegacy: true })
        const remap = new Map([...buildS3SourceIdHealingRemap(pages.value), ...takeS3SourceIdRemap()])
        if (remap.size) {
          setPages(pages.value.map((page) => remapPageSourceIds(page, remap)))
          storageSourceOrder.value = storageSourceOrder.value.map((id) => remap.get(id) ?? id)
          syncStorageSourceOrder()
          persistPreferences()
        }
      } finally {
        updatingStartupSources = false
      }
      await persistLegacyWorkspaceHrefs(captureStartupPages(pages.value))
      await runPendingWorkspaceMigrations()
      await refreshBackendSyncCursor()
      await bootstrapRemoteSync()
      await refreshTeamPages().catch((error) => { console.warn('团队库加载失败', error) })
    })()
    return backgroundInitialization
  }

  function applySyncResults(results: SyncResult[]) {
    const next = new Map(syncConflicts.value)
    for (const result of results) {
      for (const [pageId, conflict] of next) {
        if (conflict.sourceId === result.sourceId && conflict.kind !== 'protection' && !backendConflictIds.has(pageId) && !result.conflicts.some((item) => item.pageId === pageId)) {
          next.delete(pageId)
        }
      }
      for (const conflict of result.conflicts) {
        if (backendConflictIds.has(conflict.pageId) || next.get(conflict.pageId)?.kind === 'protection') continue
        next.set(conflict.pageId, { ...conflict, sourceId: result.sourceId })
      }
    }
    syncConflicts.value = next
  }

  function clearSyncConflict(pageId: PageId | null | undefined) {
    if (!pageId || !syncConflicts.value.has(pageId)) return
    const next = new Map(syncConflicts.value)
    next.delete(pageId)
    syncConflicts.value = next
  }

  function clearLocalSaveConflict(pageId: PageId) {
    // A local save cannot resolve a server conflict or authorize a protection change.
    if (backendConflictIds.has(pageId) || syncConflicts.value.get(pageId)?.kind === 'protection') return
    clearSyncConflict(pageId)
  }

  async function bootstrapRemoteSync() {
    const epoch = accountEpoch
    try {
      const beforeFlush = captureStartupPages(pages.value)
      const flushed = await workspaceService.flushSyncQueue()
      if (epoch !== accountEpoch) return
      if (flushed.length) {
        setPages(mergeStartupPages(beforeFlush, flushed, pages.value))
      }
      const before = captureStartupPages(pages.value)
      const initialWorkspace = workspace.value
      const { snapshot, syncResults } = await workspaceService.loadWithSync(before)
      if (epoch !== accountEpoch) return
      if (workspace.value === initialWorkspace) workspace.value = snapshot.workspace
      setPages(mergeStartupPages(before, snapshot.pages, pages.value))
      void persistLegacyWorkspaceHrefs(snapshot.pages)
      applySyncResults(syncResults)
      syncStorageSourceOrder()
    } catch (error) {
      console.warn('远程存储源同步失败', error)
    }
  }

  async function applyWorkspaceReload() {
    const epoch = accountEpoch
    const before = captureStartupPages(pages.value)
    const initialWorkspace = workspace.value
    const beforeById = new Map(before.map((page) => [page.id, page]))
    const { snapshot, syncResults } = await workspaceService.loadWithSync(before)
    if (epoch !== accountEpoch) return false
    if (workspace.value === initialWorkspace) workspace.value = snapshot.workspace
    const conflictById = new Map(
      syncResults.flatMap((result) => result.conflicts.map((item) => [item.pageId, item] as const)),
    )
    const incoming = snapshot.pages.map((page) => {
      const local = beforeById.get(page.id)
      const conflict = conflictById.get(page.id)
      // 仅本地更新领先时保留本地；远程更新必须写入内存，否则多客户端无法收敛。
      if (local && conflict && isLocalWinningConflict(conflict)) return local
      if (local) {
        const known = knownStorageSourceIds()
        return prunePageSources({
          ...page,
          storageSourceId: local.storageSourceId || page.storageSourceId,
          storageSourceIds: mergePageSourceIds(local, page, { knownSourceIds: known }),
        }, known)
      }
      return page
    })
    const incomingIds = new Set(incoming.map((page) => page.id))
    // 快照未带回的本机页（同步缺口、仅内存）不能静默丢掉。
    const retained = [...beforeById.values()].filter((page) => !incomingIds.has(page.id))
    setPages(mergeStartupPages(before, [...incoming, ...retained], pages.value))
    void persistLegacyWorkspaceHrefs(incoming)
    applySyncResults(syncResults)
    const availablePageIds = new Set(pages.value.filter((page) => !page.deletedAt).map((page) => page.id))
    favoritePageIds.value = favoritePageIds.value.filter((pageId) => availablePageIds.has(pageId))
    recentPageIds.value = recentPageIds.value.filter((pageId) => availablePageIds.has(pageId))
    collapsedPageIds.value = collapsedPageIds.value.filter((pageId) => availablePageIds.has(pageId))
    // 手机首页以空页面表示，后台刷新不能替用户打开第一页。
    if (activePageId.value ? !availablePageIds.has(activePageId.value) : !usesMobileUi.value) {
      activePageId.value = pages.value.find((page) => !page.deletedAt)?.id ?? null
    }
    syncStorageSourceOrder()
    persistPreferences()
    return true
  }

  async function reloadWorkspace() {
    if (publicShare.value) return false
    if (reloading.value) return false
    reloading.value = true
    try {
      const ok = await applyWorkspaceReload()
      await refreshViews()
      return ok
    } finally { reloading.value = false }
  }

  async function syncBackendSources() {
    if (!backend.connected) throw new Error('请先连接云服务')
    const connected = await backend.sync()
    if (!connected) throw new Error(backend.error || '后台同步失败')
    return reloadWorkspace()
  }

  const backendSyncMode = ref<'idle' | 'synced' | 'conflict' | 'error'>('idle')
  const backendSyncRunning = ref(false)
  const backendSyncProgress = ref<BackendSyncProgress | null>(null)
  const backendSyncLastCompletedAt = ref<string | null>(null)
  const backendSyncCursor = ref<Record<string, { local: string; remote: string }>>({})
  let backendSyncWorkspaceId = ''
  let backendSyncFlight: Promise<{ pushed: number; pulled: number; conflicts: string[] }> | null = null
  let backendSyncTimer: number | undefined
  const backendConflictIds = new Set<string>()
  const deferredBackendPages = new Map<PageId, { before: Page; after: Page }>()
  const backendViewVersions = new Map<string, LocalSyncVersions>()

  function desktopCanSync() {
    return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  }

  watch(
    () => `${backend.connected}|${backend.workspaces.map((item) => `${item.id}:${item.kind ?? ''}:${item.role ?? ''}`).join(',')}`,
    () => { if (initialized.value && !publicShare.value) void refreshTeamPages().catch((error) => { console.warn('团队库刷新失败', error) }) },
  )
  let teamRefreshFlight: Promise<void> | null = null
  function refreshTeamPages() {
    const epoch = accountEpoch
    teamRefreshFlight ??= loadTeamPages().finally(() => { if (epoch === accountEpoch) teamRefreshFlight = null })
    return teamRefreshFlight
  }

  async function loadTeamPages() {
    if (publicShare.value) return
    const epoch = accountEpoch
    const profile = { ...backend.profile }
    const online = backend.connected && Boolean(profile.accessToken)
    const teams = online ? backend.workspaces.filter((item) => item.kind === 'team') : []
    const shares = online ? await backendService.listShares(profile).catch((error) => {
      console.warn('分享列表加载失败', error)
      return null
    }) : []
    if (publicShare.value || epoch !== accountEpoch) return
    const ownWorkspaceIds = new Set(backend.workspaces.map((item) => item.id))
    const received = (shares ?? []).filter((share) => !share.mine && !ownWorkspaceIds.has(share.workspaceId))
    const sharedWorkspaces = [...new Map(received.map((share) => [share.workspaceId, share])).values()]
    const nextTeamSources = teams.map((team) => ({ ...backendWorkspaceSource(team, profile.endpoint), id: `backend:${team.id}` }))
    const nextSharedSources = sharedWorkspaces.map((share) => backendWorkspaceSource(
      { id: share.workspaceId, name: `${share.ownerName} 的分享`, ownerId: '', createdAt: share.createdAt }, profile.endpoint,
    ))
    const nextIds = new Set([...nextTeamSources, ...(shares === null ? sharedSources.value : nextSharedSources)].map((source) => source.id))
    const roles: Record<PageId, string> = shares === null ? { ...sharedPageRoles.value } : {}
    const roots: PageId[] = shares === null ? [...sharedRootIds.value] : []
    const loaded = await Promise.all([...teams.map((team) => team.id), ...sharedWorkspaces.map((share) => share.workspaceId)].map(async (workspaceId) => {
      const sourceId = `backend:${workspaceId}`
      try {
        const listed = await backendService.listPages(profile, workspaceId) as (Page & { access?: string; shareRoot?: boolean })[]
        return {
          sourceId,
          pages: listed.map(({ access, shareRoot, ...page }) => {
            if (access) roles[page.id] = access
            if (shareRoot) roots.push(page.id)
            return normalizePageSources({ ...page, storageSourceId: sourceId, storageSourceIds: [sourceId] })
          }),
        }
      } catch (error) {
        console.warn('协作页面加载失败', workspaceId, error)
        return null
      }
    }))
    if (publicShare.value || epoch !== accountEpoch || backendSyncScope(backend.profile, '') !== backendSyncScope(profile, '')) return
    const previousTeamIds = new Set([...teamSources.value, ...sharedSources.value].map((source) => source.id))
    teamSources.value = nextTeamSources
    sharedSources.value = shares === null ? sharedSources.value : nextSharedSources
    if (shares !== null) shareList.value = shares
    sharedPageRoles.value = roles
    sharedRootIds.value = roots
    teamRoles.value = Object.fromEntries(teams.map((team) => [`backend:${team.id}`, team.role ?? 'reader']))
    const dirtyId = editorHasUnsavedChanges?.() ? activePageId.value : null
    const current = new Map(pages.value.map((page) => [page.id, page]))
    const refreshed = new Set(loaded.filter((item) => item).map((item) => item!.sourceId))
    const incoming = new Map<string, Page>()
    for (const item of loaded) {
      if (!item) continue
      for (const page of item.pages) {
        const local = current.get(page.id)
        const keepLocal = local && (local.id === dirtyId || local.updatedAt > page.updatedAt || pageHasPendingRemoteSave(local.id))
        incoming.set(page.id, keepLocal ? local! : page)
      }
    }
    const kept = pages.value.filter((page) => {
      if (incoming.has(page.id)) return false
      const sourceId = page.storageSourceId
      if (!isBackendSourceId(sourceId) || page.id === dirtyId) return true
      if (refreshed.has(sourceId)) return false
      return !(previousTeamIds.has(sourceId) && !nextIds.has(sourceId))
    })
    setPages([...kept, ...incoming.values()])
    if (activePageId.value && !pages.value.some((page) => page.id === activePageId.value && !page.deletedAt)) {
      activePageId.value = pages.value.find((page) => !page.deletedAt && !isCollabSourceId(page.storageSourceId))?.id ?? null
    }
    await refreshViews()
  }

  async function openSharedPage(workspaceId: string, pageId: PageId) {
    await refreshTeamPages()
    const sourceId = `backend:${workspaceId}`
    const page = pages.value.find((item) => item.id === pageId && item.storageSourceId === sourceId)
    if (page) openPage(page.id)
    return Boolean(page)
  }

  const publicationPage = ref<Page | null>(null)
  watch(protectionAccountKey, () => { publicationPage.value = null }, { flush: 'sync' })

  async function copyPageTree(pageId: PageId, targetSourceId: string | null) {
    const epoch = accountEpoch
    if (editorSaveHandler && !await editorSaveHandler()) return []
    if (epoch !== accountEpoch) return []
    const source = pageById(pageId)
    if (source && isPrivateSourceId(source.storageSourceId)) {
      if (!backend.connected) throw new Error('请先登录后选择目标库')
      if (isEncryptedMarkdown(source.markdown)) throw new Error('请单独整理需要发布的普通文本')
      publicationPage.value = source
      return []
    }
    const targetId = targetSourceId ?? defaultStorageSourceId.value
    if (!targetId || isTemporaryStorageSourceId(targetId)) throw new Error('请先打开一个正式工作区')
    if (!canEditSource(targetId)) throw new Error('你在这个团队库里没有编辑权限')
    const sourcePages = pageAndDescendants(pages.value, pageId)
    if (!sourcePages.length) throw new Error('页面不存在')
    if (sourcePages.some((p) => isPrivateSourceId(p.storageSourceId)) && !isPrivateSourceId(targetId)) {
      throw new Error('请先整理通用内容，再单独新建云端页面')
    }
    const copies = copyPagesWithNewIds(sourcePages, targetId, () => `pg_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`)
    copies[0] = { ...copies[0]!, sortKey: pages.value.filter((page) => !page.deletedAt && page.parentId === null && page.storageSourceId === targetId).length }
    const saved: Page[] = []
    for (const copy of copies) saved.push(await workspaceService.savePage(copy))
    pages.value = mergePagesById([...pages.value, ...saved])
    if (saved[0]) {
      activePageId.value = saved[0].id
      markRecentlyOpened(saved[0].id)
    }
    clearSpecialViews()
    if (!isCollabSourceId(targetId)) scheduleBackendSync()
    return saved
  }

  const publicationStates = ref<Record<string, { state: string; message: string }>>({})
  const syncingPublications = new Set<string>()

  function linkedStatus(page: Page) {
    if (!isPrivateSourceId(page.storageSourceId)) return null
    try { return linkedCopy(backend.profile, page) } catch { return null }
  }

  async function syncPublication(id: string, options: {
    activation?: { workspaceId: string; receipt: PublicationReceipt }; resolution?: Resolution; inspect?: boolean
  } = {}): Promise<LinkResult> {
    const epoch = accountEpoch
    const profile = { ...backend.profile }
    const source = pages.value.find(p => p.id === id)
    if (!source || !isPrivateSourceId(source.storageSourceId) || syncingPublications.has(id))
      throw new Error('当前原件不可用或正在同步')
    const initial = { ...source }
    let expected = initial
    const check = () => {
      const current = pages.value.find(p => p.id === id)
      if (epoch !== accountEpoch || !backend.connected || !current || current.deletedAt || pageChangedSinceStartup(current, expected) ||
          pagesChangingProtection.has(id) || activePageId.value === id && editorHasUnsavedChanges?.())
        throw new Error('账号或本地原件有变化，请保存后核对')
    }
    const run = { profile, page: initial, check, apply: async (text: TextPair) => {
      check()
      await persist({ ...initial, ...text }, { onlyIfUnchanged: initial, sync: false, guard: check })
      const saved = pages.value.find(p => p.id === id)
      if (!saved || saved.storageSourceId !== initial.storageSourceId || !sameText(saved, text)) throw new Error('本地写入未确认')
      expected = { ...saved }
    } }
    syncingPublications.add(id)
    try {
      check()
      const result = options.activation
        ? await connectPublication(run, options.activation.workspaceId, options.activation.receipt)
        : await synchronizePublication(run, options.resolution, options.inspect)
      check()
      if (result.state !== 'review') publicationStates.value[id] = {
        state: result.state, message: result.state === 'conflict' ? '两边修改重叠，请对照处理' : result.state === 'paused' ? '已暂停' :
          result.action === 'merge' ? '已合并两侧修改' : result.action === 'pull' ? '已接收云端修改' : result.action === 'push' ? '已送达云端' : '已同步',
      }
      return result
    } catch (error) {
      if (accountEpoch === epoch) publicationStates.value[id] = { state: 'error', message: error instanceof Error ? error.message : '暂时无法同步' }
      throw error
    } finally { syncingPublications.delete(id) }
  }

  async function syncLinkedPublications(epoch: number) {
    for (const page of [...pages.value]) {
      if (epoch !== accountEpoch) break
      if (page.deletedAt || !isPrivateSourceId(page.storageSourceId)) continue
      const link = linkedStatus(page)
      if (!link || link.paused || syncingPublications.has(page.id)) continue
      if (!backend.workspaces.some(w => w.id === link.workspaceId)) {
        publicationStates.value[page.id] = { state: 'error', message: '原目标库不可用，请核对成员权限或解除关联' }
        continue
      }
      await syncPublication(page.id).catch(() => { /* each page keeps its own visible status */ })
    }
  }

  const linkedIssues = computed(() => pages.value.filter(p => !p.deletedAt &&
    ['conflict', 'error'].includes(publicationStates.value[p.id]?.state ?? '') && linkedStatus(p) && !linkedStatus(p)?.paused).length)

  function syncBackendNow(options?: { quiet?: boolean }): Promise<{ pushed: number; pulled: number; conflicts: string[] }> {
    if (publicShare.value) return Promise.resolve({ pushed: 0, pulled: 0, conflicts: [] })
    if (backendSyncFlight) return backendSyncFlight
    const epoch = accountEpoch
    backendSyncFlight = runBackendSync(Boolean(options?.quiet)).finally(() => {
      if (epoch === accountEpoch) backendSyncFlight = null
    })
    return backendSyncFlight
  }

  function scheduleBackendSync() {
    if (publicShare.value || !backend.connected || typeof window === 'undefined') return
    if (backendSyncTimer) window.clearTimeout(backendSyncTimer)
    const epoch = accountEpoch
    backendSyncTimer = window.setTimeout(() => {
      backendSyncTimer = undefined
      const run = () => {
        if (epoch !== accountEpoch) return
        void syncBackendNow().catch((error) => {
          if (epoch !== accountEpoch) return
          backend.error = error instanceof Error ? error.message : '同步失败'
        })
      }
      if (backendSyncFlight) void backendSyncFlight.then(run, run)
      else run()
    }, 400)
  }

  async function applyBackendPageChanges(before: Page[], incoming: Page[], removals: { id: string; sourceId: string }[]) {
    const epoch = accountEpoch
    const deferred = [...deferredBackendPages.entries()].filter(([id]) => !pagesChangingProtection.has(id))
    before = [...before, ...deferred.map(([, value]) => value.before)]
    incoming = [...deferred.map(([, value]) => value.after), ...incoming]
    const baseline = new Map(before.map((page) => [page.id, page]))
    const active = activePage.value
    const candidate = incoming.filter((page) => page.id === active?.id).at(-1)
    const oldActive = active && baseline.get(active.id)
    const replacesEditor = active && oldActive && !pageChangedSinceStartup(active, oldActive) && !pagesChangingProtection.has(active.id)
      && (removals.some((item) => item.id === active.id && item.sourceId === active.storageSourceId)
        || candidate && ((!active.deletedAt && candidate.deletedAt) || isEncryptedMarkdown(active.markdown) !== isEncryptedMarkdown(candidate.markdown)))
    const account = protectionAccountKey()
    if (active && candidate && desktopCanSync() && editorHasUnsavedChanges?.() && !pageWriteEqual(active, candidate)) {
      registerSyncConflict(active.id, active.storageSourceId, active.updatedAt, candidate.updatedAt)
      backendConflictIds.add(active.id)
    }
    if (replacesEditor && desktopCanSync() && editorHasUnsavedChanges?.()) {
      registerSyncConflict(active.id, active.storageSourceId, active.updatedAt, candidate?.updatedAt ?? '')
      backendConflictIds.add(active.id)
      throw new Error('当前页面有未保存修改，已保留草稿；请先对照服务器的删除或保护状态变化')
    }
    if (replacesEditor && editorSaveHandler && !await editorSaveHandler()) throw new Error('当前页面有未保存修改，已保留草稿并暂缓载入服务器更新')
    if (epoch !== accountEpoch || account !== protectionAccountKey() || incoming.some((page) => !knownStorageSourceIds().has(page.storageSourceId))) return false
    const liveBeforeApply = new Map(pages.value.map((page) => [page.id, page]))
    const next = new Map(liveBeforeApply)
    const known = knownStorageSourceIds()
    for (const page of incoming) {
      const old = baseline.get(page.id)
      if (old && pagesChangingProtection.has(page.id)) {
        deferredBackendPages.set(page.id, { before: old, after: page })
        continue
      }
      const current = liveBeforeApply.get(page.id)
      if ((old && !current) || (current && (!old || pageChangedSinceStartup(current, old)))) continue
      // The manifest version is authoritative even when an external edit kept
      // the page's old updatedAt; only a save made during this request wins.
      const combined = next.get(page.id) ?? current
      next.set(page.id, { ...page,
        storageSourceId: combined?.storageSourceId ?? page.storageSourceId,
        storageSourceIds: mergePageSourceIds(combined ?? page, page, { knownSourceIds: known }),
      })
    }
    setPages([...next.values()].flatMap((page) => {
      const old = baseline.get(page.id)
      const removedSources = new Set(removals.filter((item) => item.id === page.id).map((item) => item.sourceId))
      const live = liveBeforeApply.get(page.id)
      if (!removedSources.size || !old || (live && pageChangedSinceStartup(live, old))) return [page]
      const remaining = pageSourceIds(page).filter((id) => !removedSources.has(id))
      return remaining.length ? [withPageSources(page, remaining.includes(page.storageSourceId) ? page.storageSourceId : remaining[0]!, remaining)] : []
    }))
    if (activePageId.value && !pages.value.some((page) => page.id === activePageId.value && !page.deletedAt)) {
      activePageId.value = pages.value.find((page) => !page.deletedAt)?.id ?? null
    }
    for (const [id] of deferred) deferredBackendPages.delete(id)
    return true
  }

  function notifyChangedReviews(sourceId: string, pageIds: string[]) {
    for (const pageId of pageIds) window.dispatchEvent(new CustomEvent('tie:reviews-changed', { detail: { sourceId, pageId } }))
  }

  function notifyChangedResources(sourceId: string, assetPageIds: string[], fileIds: string[]) {
    if (!assetPageIds.length && !fileIds.length) return
    invalidateRegisteredFiles(sourceId, fileIds)
    window.dispatchEvent(new CustomEvent('tie:resources-synced', { detail: { sourceId, assetPageIds, fileIds } }))
  }

  function changedLocalVersions(previous: Record<string, string> | undefined, current: Record<string, string>) {
    return [...new Set([...Object.keys(current).filter((id) => previous?.[id] !== current[id]), ...Object.keys(previous ?? {}).filter((id) => current[id] === undefined)])]
  }

  async function syncBrowserBackend(workspaceId: string) {
    const empty = { pushed: 0, pulled: 0, conflicts: [] as string[] }
    // Keep the old version cursor until a protection dialog releases its view.
    if (pagesChangingProtection.size) return empty
    const profile = { ...backend.profile }
    const scope = backendSyncScope(profile, workspaceId)
    const previous = rememberedBrowserManifest(profile, workspaceId)
    const manifest = await backendService.syncManifest(profile, workspaceId, previous?.revision)
    if (!manifest || backendSyncScope(backend.profile, workspaceId) !== scope || pagesChangingProtection.size) return empty
    const before = captureStartupPages(pages.value)
    const ids = changedManifestIds(previous?.pages, manifest.pages)
    const incoming = await Promise.all(ids.map(async (pageId) => {
      const page = await backendService.getPage(profile, workspaceId, pageId)
      const sourceId = `backend:${workspaceId}`
      return { ...page, storageSourceId: sourceId, storageSourceIds: [sourceId] }
    }))
    if (backendSyncScope(backend.profile, workspaceId) !== scope || pagesChangingProtection.size) return empty
    const sourceId = `backend:${workspaceId}`
    const removed = removedManifestIds(previous?.pages, manifest.pages)
      .filter((id) => before.some((page) => page.id === id && pageBoundToSource(page, sourceId)))
    if (!await applyBackendPageChanges(before, incoming, removed.map((id) => ({ id, sourceId })))) return empty
    if (backendSyncScope(backend.profile, workspaceId) !== scope || pagesChangingProtection.size) return empty
    notifyChangedReviews(sourceId, changedManifestIds(previous?.reviews, manifest.reviews))
    notifyChangedResources(sourceId, [...changedManifestIds(previous?.assets, manifest.assets), ...removedManifestIds(previous?.assets, manifest.assets)],
      [...changedManifestIds(previous?.files, manifest.files), ...removedManifestIds(previous?.files, manifest.files)])
    const changedViews = manifest.views && [...changedManifestIds(previous?.views, manifest.views), ...removedManifestIds(previous?.views, manifest.views)]
    if (changedViews?.length) await refreshViews()
    rememberBrowserManifest(profile, workspaceId, manifest)
    if (ids.length || removed.length || changedManifestIds(previous?.reviews, manifest.reviews).length
      || changedManifestIds(previous?.assets, manifest.assets).length || changedManifestIds(previous?.files, manifest.files).length || changedViews?.length) {
      backendSyncLastCompletedAt.value = new Date().toISOString()
    }
    return { pushed: 0, pulled: incoming.length, conflicts: [] as string[] }
  }

  async function runBackendSync(quiet = false) {
    const empty = { pushed: 0, pulled: 0, conflicts: [] as string[] }
    if (!backend.connected || !backend.profile.accessToken || (typeof navigator !== 'undefined' && navigator.onLine === false)
      || (!desktopCanSync() && !(workspace.value?.sources.some((source) => isBackendSourceId(source.id))))) {
      backendSyncMode.value = 'idle'
      return empty
    }
    let activeSourceId = ''
    let unlisten: UnlistenFn | undefined
    const profile = { ...backend.profile }
    const accountScope = backendSyncScope(profile, '')
    const epoch = accountEpoch
    const currentAccount = () => epoch === accountEpoch && backendSyncScope(backend.profile, '') === accountScope
    backendSyncRunning.value = !quiet
    backendSyncProgress.value = null
    try {
      if (desktopCanSync() && editorSaveHandler && !await editorSaveHandler()) throw new Error('当前页面尚未保存，已保留草稿并暂缓同步')
      if (!currentAccount()) return empty
      const workspaces = await backendService.listWorkspaces(profile)
      if (!currentAccount()) return empty
      backend.workspaces = workspaces
      await syncLinkedPublications(epoch)
      if (!currentAccount()) return empty
      void refreshTeamPages().catch((error) => { console.warn('团队库刷新失败', error) })
      const target = pickPersonalWorkspace(workspaces)
      if (!target) return empty
      backendSyncWorkspaceId = target.id
      if (!desktopCanSync()) {
        const report = await syncBrowserBackend(target.id)
        if (!currentAccount()) return empty
        backendSyncMode.value = syncConflicts.value.size ? 'conflict' : 'synced'
        if (!syncConflicts.value.size) backend.error = ''
        return report
      }
      const sources = (workspace.value?.sources ?? []).filter((source) => !source.temporary && !isPrivateSourceId(source.id) && (source.kind === 'local' || source.kind === 'smb'))
      const before = captureStartupPages(pages.value)
      const changedPages: Page[] = []
      const removedPageIds: { id: string; sourceId: string }[] = []
      const viewUpdates = new Map<string, LocalSyncVersions>()
      const reviewUpdates: { sourceId: string; pageIds: string[] }[] = []
      const resourceUpdates: { sourceId: string; assetPageIds: string[]; fileIds: string[] }[] = []
      let viewDefinitionsChanged = false
      const viewConflictIds = new Set<string>()
      let changed = false
      let pushed = 0
      let pulled = 0
      const conflicts: string[] = []
      const conflictDetails = new Map<string, SyncConflict & { sourceId: string }>()
      const conflictMessages: string[] = []
      let syncFailure: { reason: unknown } | undefined
      unlisten = await listen<BackendSyncProgress>('backend-sync-progress', ({ payload }) => {
        if (!currentAccount() || payload.sourceId !== activeSourceId) return
        if (quiet && (payload.stage === 'connecting' || payload.total === 0)) return
        backendSyncRunning.value = true
        backendSyncProgress.value = payload
      })
      let completed = 0
      const paused: string[] = []
      for (const source of sources) {
        if (!currentAccount()) return empty
        if (source.available === false) { paused.push(source.name); continue }
        activeSourceId = source.id
        backendSyncProgress.value = null
        const viewKey = backendSyncScope(profile, `${target.id}:${source.id}`)
        const previousVersions = backendViewVersions.get(viewKey)
        let report: BackendSyncReport
        try {
          report = await invoke<BackendSyncReport>('sync_backend_workspace', {
            sourceId: source.id,
            url: profile.endpoint,
            workspaceId: target.id,
            userId: profile.user?.id,
            viewPageVersions: previousVersions?.pages ?? {},
          })
        } catch (reason) {
          if (/TIE_(UNCLAIMED|SCOPE):/.test(String(reason))) {
            paused.push(source.name)
            continue
          }
          syncFailure = { reason }
          break
        }
        completed++
        if (!currentAccount() || !workspace.value?.sources.some((item) => item.id === source.id)) return empty
        pushed += report.pushed
        pulled += report.pulled
        changed ||= report.changed ?? Boolean(report.pushed || report.pulled)
        changedPages.push(...report.changedPages ?? [])
        removedPageIds.push(...(report.removedPageIds ?? []).map((id) => ({ id, sourceId: source.id })))
        reviewUpdates.push({ sourceId: source.id, pageIds: [...new Set([...(report.reviewPageIds ?? []),
          ...(report.localVersions ? changedLocalVersions(previousVersions?.reviews, report.localVersions.reviews) : [])])] })
        resourceUpdates.push({ sourceId: source.id,
          assetPageIds: [...new Set([...(report.assetPageIds ?? []), ...(report.localVersions ? changedLocalVersions(previousVersions?.assets, report.localVersions.assets) : [])])],
          fileIds: [...new Set([...(report.fileIds ?? []), ...(report.localVersions ? changedLocalVersions(previousVersions?.files, report.localVersions.files) : [])])],
        })
        viewDefinitionsChanged ||= Boolean(report.viewIds?.length || (report.localVersions?.views && changedLocalVersions(previousVersions?.views, report.localVersions.views).length))
        for (const id of report.viewConflicts ?? []) viewConflictIds.add(id)
        if (report.localVersions) viewUpdates.set(viewKey, report.localVersions)
        conflicts.push(...report.conflicts)
        if (report.conflicts.length && report.message) conflictMessages.push(report.message)
        for (const id of report.conflicts) {
          const protection = report.protectionConflicts?.find((item) => item.pageId === id)
          conflictDetails.set(id, protection
            ? { ...protection, kind: 'protection', sourceId: source.id }
            : { pageId: id, sourceId: source.id, localUpdatedAt: pages.value.find((item) => item.id === id)?.updatedAt ?? '', remoteUpdatedAt: '' })
        }
        if (report.mode === 'error') {
          syncFailure = { reason: new Error(report.message || '尚未同步到其他设备') }
          break
        }
      }
      if (!currentAccount()) return empty
      if (paused.length && !completed && !syncFailure) {
        backendSyncMode.value = 'idle'
        backend.error = '目录同步已暂停，请在设置 → 存储核对绑定'
        return empty
      }
      if ((changedPages.length || removedPageIds.length || deferredBackendPages.size)
        && !await applyBackendPageChanges(before, changedPages, removedPageIds)) return empty
      if (!currentAccount()) return empty
      if (viewDefinitionsChanged) await refreshViews()
      if (!currentAccount()) return empty
      viewSyncConflicts.value = syncFailure
        ? [...new Set([...viewSyncConflicts.value, ...viewConflictIds])]
        : [...viewConflictIds]
      for (const update of reviewUpdates) notifyChangedReviews(update.sourceId, update.pageIds)
      for (const update of resourceUpdates) notifyChangedResources(update.sourceId, update.assetPageIds, update.fileIds)
      for (const [key, value] of viewUpdates) backendViewVersions.set(key, value)
      const activeDraft = activePageId.value && editorHasUnsavedChanges?.() ? syncConflicts.value.get(activePageId.value) : undefined
      if (activeDraft && backendConflictIds.has(activeDraft.pageId) && !conflicts.includes(activeDraft.pageId)) {
        conflicts.push(activeDraft.pageId)
        conflictDetails.set(activeDraft.pageId, activeDraft)
      }
      const next = new Map(syncConflicts.value)
      for (const id of backendConflictIds) {
        if (!syncFailure && !conflicts.includes(id)) next.delete(id)
      }
      if (!syncFailure) backendConflictIds.clear()
      for (const id of conflicts) {
        next.set(id, conflictDetails.get(id)!)
        backendConflictIds.add(id)
      }
      syncConflicts.value = next
      // A failed transfer may already have changed local files. Apply that
      // snapshot before reporting failure so the next save uses its version.
      if (syncFailure) throw syncFailure.reason
      backendSyncMode.value = conflicts.length ? 'conflict' : 'synced'
      backend.error = conflicts.length ? conflictMessages.join('\n') || '有页面暂时无法自动对齐（例如保护状态不同）' : ''
      if (paused.length && !conflicts.length) backend.error = `有 ${paused.length} 个目录暂停同步，请在设置 → 存储核对绑定`
      await refreshBackendSyncCursor()
      if (!currentAccount()) return empty
      if (!quiet || changed) backendSyncLastCompletedAt.value = new Date().toISOString()
      return { pushed, pulled, conflicts }
    } catch (reason) {
      if (!currentAccount()) return empty
      backendSyncMode.value = 'error'
      backend.error = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '同步失败'
      throw reason
    } finally {
      activeSourceId = ''
      unlisten?.()
      if (currentAccount()) {
        backendSyncProgress.value = null
        backendSyncRunning.value = false
      }
    }
  }

  async function resolveBackendConflict(sourceId: string, pageId: string, keepLocal: boolean) {
    if (syncConflicts.value.get(pageId)?.kind === 'protection') throw new Error('页面保护状态不同，请先解锁并对齐保护状态')
    if (!desktopCanSync() || !backendSyncWorkspaceId) return false
    if (backendSyncTimer) {
      window.clearTimeout(backendSyncTimer)
      backendSyncTimer = undefined
    }
    await invoke('resolve_backend_sync_conflict', { sourceId, pageId, keepLocal })
    clearSyncConflict(pageId)
    backendConflictIds.delete(pageId)
    backendSyncMode.value = backendConflictIds.size ? 'conflict' : 'synced'
    if (!backendConflictIds.size) backend.error = ''
    return true
  }

  async function syncSource(sourceId: string) {
    const result = await workspaceService.syncSource(sourceId, pages.value)
    const known = knownStorageSourceIds()
    known.add(sourceId)
    const remoteById = new Map(result.pages.map((page) => [page.id, normalizePageSources(page)]))
    const conflictById = new Map(result.conflicts.map((item) => [item.pageId, item]))
    const untouched = pages.value.filter((page) => !pageBoundToSource(page, sourceId))
    const reconciled = pages.value.filter((page) => pageBoundToSource(page, sourceId)).flatMap((page) => {
      const remote = remoteById.get(page.id)
      if (remote) {
        remoteById.delete(page.id)
        const conflict = conflictById.get(page.id)
        if (conflict && isLocalWinningConflict(conflict)) return [page]
        return mergePagesById([page, prunePageSources({
          ...remote,
          storageSourceId: page.storageSourceId || remote.storageSourceId,
          storageSourceIds: mergePageSourceIds(page, remote, { knownSourceIds: known, syncSourceId: sourceId }),
        }, known)])
      }
      const remaining = pageSourceIds(page).filter((id) => id !== sourceId)
      if (!remaining.length) {
        // 远端索引暂时没有时不要丢掉本机唯一副本（未上云 / 索引滞后）。
        return [page]
      }
      return [withPageSources(page, page.storageSourceId === sourceId ? remaining[0]! : page.storageSourceId, remaining)]
    })
    pages.value = mergePagesById([
      ...untouched,
      ...reconciled,
      ...[...remoteById.values()].map((page) => prunePageSources({
        ...page,
        storageSourceId: known.has(page.storageSourceId) ? page.storageSourceId : sourceId,
        storageSourceIds: mergePageSourceIds(
          { storageSourceId: sourceId, storageSourceIds: [sourceId] },
          page,
          { knownSourceIds: known, syncSourceId: sourceId },
        ),
      }, known)),
    ]).map((page) => prunePageSources(page, knownStorageSourceIds()))
    applySyncResults([result])
    return result
  }

  async function syncRemoteSources() {
    if (reloading.value) return false
    reloading.value = true
    try {
      await workspaceService.flushSyncQueue()
      if (backend.connected) {
        const connected = await backend.sync()
        if (!connected) throw new Error(backend.error || '后台同步失败')
        await syncBackendNow()
      }
      const ok = await applyWorkspaceReload()
      syncQueueVersion.value += 1
      return ok
    } finally {
      reloading.value = false
    }
  }

  async function flushOfflineQueue() {
    const epoch = accountEpoch
    const flushed = await workspaceService.flushSyncQueue()
    if (epoch !== accountEpoch) return 0
    setPages([...pages.value.filter((item) => !flushed.some((page) => page.id === item.id)), ...flushed])
    syncQueueVersion.value += 1
    return flushed.length
  }

  async function addStorageSource(kind: StorageKind = 'local') {
    if (usesMobileUi.value && kind === 'smb') {
      throw new Error('移动端不支持 SMB 挂载目录')
    }
    if (usesMobileUi.value && !isMobileSupportedStorageKind(kind)) {
      throw new Error('移动端仅支持本地目录、S3 与自定义后台')
    }
    const snapshot = await workspaceService.addStorageSource(kind)
    if (!snapshot) return false
    workspace.value = snapshot.workspace
    setPages(snapshot.pages)
    if (backend.connected) scheduleBackendSync()
    syncStorageSourceOrder()
    const preferences = workspaceService.loadPreferences(snapshot.workspace.id)
    favoritePageIds.value = preferences.favoritePageIds
    recentPageIds.value = preferences.recentPageIds
    collapsedPageIds.value = preferences.collapsedPageIds
    spellcheckEnabled.value = preferences.spellcheckEnabled
    sourceMode.value = preferences.sourceMode
    liveMarkdownEnabled.value = preferences.liveMarkdownEnabled === true
    skillsSectionCollapsed.value = preferences.skillsSectionCollapsed
    viewsSectionCollapsed.value = preferences.viewsSectionCollapsed === true
    activeViewId.value = preferences.activeViewId ?? null
    persistPreferences()
    showingTrash.value = false
    showingSearch.value = false
    showingTags.value = false
    showingGraph.value = false
    showingRecent.value = false
    showingFavorites.value = false
    showingSkills.value = false
    return true
  }

  async function importMarkdownFiles() {
    const targetSourceId = defaultStorageSourceId.value
    if (!targetSourceId) return false
    const snapshot = await workspaceService.importMarkdownFiles(targetSourceId)
    if (!snapshot) return false
    workspace.value = snapshot.workspace
    setPages(snapshot.pages)
    return true
  }

  function applySnapshot(snapshot: { workspace: Workspace; pages: Page[] }) {
    workspace.value = snapshot.workspace
    setPages(snapshot.pages)
    syncStorageSourceOrder()
    persistPreferences()
  }

  let openFilesFlight: Promise<unknown> = Promise.resolve()
  function openFromFiles(paths?: string[]) {
    const work = openFilesFlight.then(async () => {
      if (editorSaveHandler && !await editorSaveHandler()) return false
      const result = await workspaceService.openMarkdownFiles(paths)
      if (!result) return false
      applySnapshot(result.snapshot)
      const pageId = result.openedPageIds.find((id) => result.snapshot.pages.some((page) => page.id === id && !page.deletedAt))
        ?? result.openedPageIds[0]
        ?? result.snapshot.pages.find((page) => !page.deletedAt)?.id
        ?? null
      if (pageId) activatePage(pageId)
      return true
    })
    openFilesFlight = work.catch(() => undefined)
    return work
  }

  async function openTieEntry() {
    if (editorSaveHandler && !await editorSaveHandler()) return false
    const result = await workspaceService.openTieEntry()
    if (!result) return false
    applySnapshot(result.snapshot)
    const pageId = result.rootPageId && result.snapshot.pages.some((page) => page.id === result.rootPageId && !page.deletedAt)
      ? result.rootPageId
      : result.snapshot.pages.find((page) => !page.deletedAt)?.id ?? null
    if (pageId) openPage(pageId)
    return true
  }

  async function importTiez() {
    if (editorSaveHandler && !await editorSaveHandler()) return false
    const result = await workspaceService.importTiez()
    if (!result) return false
    applySnapshot(result.snapshot)
    const pageId = result.rootPageId && result.snapshot.pages.some((page) => page.id === result.rootPageId && !page.deletedAt)
      ? result.rootPageId
      : result.snapshot.pages.find((page) => !page.deletedAt)?.id ?? null
    if (pageId) openPage(pageId)
    return true
  }

  async function packCurrentSourceTiez(sourceId?: string) {
    if (editorSaveHandler && !await editorSaveHandler()) return false
    const id = sourceId
      ?? activeStorageSourceId.value
      ?? defaultStorageSourceId.value
      ?? allSources.value.find((source) => source.kind === 'local' || source.kind === 'smb')?.id
    if (!id) return false
    const result = await workspaceService.packWorkspaceTiez(id)
    return Boolean(result)
  }

  /** Browser demo: import `.tiez` into localStorage workspace. */
  async function importTiezBrowser() {
    if (editorSaveHandler && !await editorSaveHandler()) return false
    const { pickTiezFile, unpackTiezFile } = await import('@/services/tiez-browser')
    const file = await pickTiezFile()
    if (!file) return false
    const packed = await unpackTiezFile(file)
    const sourceId = 'source-demo-local'
    const name = packed.solutionName || '浏览器演示工作区'
    const snapshot = {
      workspace: {
        id: 'local-demo',
        name,
        sources: [{ id: sourceId, name, path: 'localStorage', kind: 'local' as const, available: true }],
      },
      pages: packed.pages.map((page) => ({
        ...page,
        storageSourceId: sourceId,
        storageSourceIds: [sourceId],
      })),
    }
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify(snapshot))
    applySnapshot(snapshot)
    const pageId = snapshot.pages.find((page) => !page.deletedAt)?.id ?? null
    if (pageId) openPage(pageId)
    return true
  }

  async function exportTiezBrowser() {
    if (editorSaveHandler && !await editorSaveHandler()) return false
    const { packPagesToTiez, downloadBlob } = await import('@/services/tiez-browser')
    const packed = packPagesToTiez(pages.value, { name: workspace.value?.name })
    downloadBlob(packed.blob, packed.filename)
    return true
  }

  async function removeStorageSource(sourceId: string) {
    if (activePage.value && pageBoundToSource(activePage.value, sourceId)) {
      if (editorSaveHandler && !await editorSaveHandler()) return false
    }
    const snapshot = await workspaceService.removeStorageSource(sourceId)
    if (!snapshot) return false
    workspace.value = snapshot.workspace
    setPages(snapshot.pages.filter((page) => !pageBoundToSource(page, sourceId)))
    const available = new Set(pages.value.filter((page) => !page.deletedAt).map((page) => page.id))
    favoritePageIds.value = favoritePageIds.value.filter((id) => available.has(id))
    recentPageIds.value = recentPageIds.value.filter((id) => available.has(id))
    collapsedPageIds.value = collapsedPageIds.value.filter((id) => available.has(id))
    if (activePageId.value && !available.has(activePageId.value)) {
      activePageId.value = recentPageIds.value[0] ?? pages.value.find((page) => !page.deletedAt)?.id ?? null
    }
    syncStorageSourceOrder()
    persistPreferences()
    return true
  }

  async function renameStorageSource(sourceId: string, name: string) {
    const cleanName = name.trim()
    if (!cleanName || cleanName.length > 80) return false
    const snapshot = await workspaceService.renameStorageSource(sourceId, cleanName)
    workspace.value = snapshot.workspace
    setPages(snapshot.pages)
    return true
  }

  async function renameWorkspace(name: string) {
    const cleanName = name.trim()
    if (!cleanName || cleanName.length > 80) return false
    const snapshot = await workspaceService.renameWorkspace(cleanName)
    workspace.value = snapshot.workspace
    setPages(snapshot.pages)
    return true
  }

  function persistPreferences() {
    if (!workspace.value) return
    const temporaryPageIds = new Set(pages.value.filter((page) => isTemporaryStorageSourceId(page.storageSourceId)).map((page) => page.id))
    const temporarySourceIds = new Set(allSources.value.filter((source) => source.temporary).map((source) => source.id))
    workspaceService.savePreferences(workspace.value.id, {
      favoritePageIds: favoritePageIds.value.filter((id) => !temporaryPageIds.has(id)),
      recentPageIds: recentPageIds.value.filter((id) => !temporaryPageIds.has(id)),
      collapsedPageIds: collapsedPageIds.value.filter((id) => !temporaryPageIds.has(id)),
      spellcheckEnabled: spellcheckEnabled.value,
      sourceMode: sourceMode.value,
      liveMarkdownEnabled: liveMarkdownEnabled.value,
      storageSourceOrder: storageSourceOrder.value.filter((id) => !temporarySourceIds.has(id)),
      skillsSectionCollapsed: skillsSectionCollapsed.value,
      viewsSectionCollapsed: viewsSectionCollapsed.value,
      activeViewId: activeViewId.value,
    })
  }

  async function refreshViews(clearMissing = true) {
    if (!workspace.value) return
    const epoch = accountEpoch
    const loaded = await loadViews(allSources.value.filter((source) => source.available !== false), workspace.value.id)
    if (epoch !== accountEpoch) return
    views.value = loaded
    if (clearMissing && activeViewId.value && !views.value.some((view) => view.id === activeViewId.value)) {
      activeViewId.value = null
      persistPreferences()
    }
  }

  function setActiveView(viewId: string | null) {
    clearPageSelection()
    activeViewId.value = viewId && views.value.some((view) => view.id === viewId) ? viewId : null
    searchOutsideView.value = false
    persistPreferences()
    const current = activePageId.value
    if (activeViewId.value && current && !pageInActiveView(current)) {
      const first = viewMembers.value[0]?.id
      if (first) openPage(first)
    }
  }

  function clearPageSelection() {
    selectedPageIds.value = []
    pageSelectionMode.value = false
  }

  function togglePageSelection(pageId: PageId) {
    pageSelectionMode.value = true
    selectedPageIds.value = selectedPageIds.value.includes(pageId)
      ? selectedPageIds.value.filter((id) => id !== pageId)
      : [...selectedPageIds.value, pageId]
  }

  function openViewPicker(pageIds: PageId[]) {
    viewError.value = ''
    viewPickerTargetId.value = null
    viewPickerPageIds.value = [...new Set(pageIds)].filter((id) => pages.value.some((page) => page.id === id && !page.deletedAt))
  }

  function openViewPagePicker(viewId: string) {
    viewError.value = ''
    viewPickerPageIds.value = []
    viewPickerTargetId.value = viewId
  }

  function rememberView(view: ViewDefinition) {
    views.value = [...views.value.filter((item) => item.id !== view.id), view]
      .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
    scheduleBackendSync()
  }

  function canEditView(viewId: string) {
    const view = views.value.find((item) => item.id === viewId)
    return Boolean(view && canEditSource(view.sourceId))
  }

  function viewSourceForPages(pageIds: PageId[], targetSourceId?: string) {
    const selected = pageIds.map((id) => pages.value.find((page) => page.id === id && !page.deletedAt))
    if (selected.some((page) => !page)) throw new Error('部分页面已不存在，请重新选择')
    const sourceId = targetSourceId || selected[0]?.storageSourceId || defaultStorageSourceId.value
    const source = allSources.value.find((item) => item.id === sourceId)
    if (!source || source.temporary) throw new Error('请先选择正式工作区中的页面')
    if (!canEditSource(source.id)) throw new Error('你在这个工作区里没有整理视图的权限')
    if (selected.some((page) => !pageBoundToSource(page!, source.id))) throw new Error('请在同一工作区内选择页面；不同项目可以收入同一视图')
    return source.id
  }

  async function createViewFromPages(pageIds: PageId[], focused = false) {
    if (!workspace.value) return null
    viewError.value = ''
    try {
      const ids = [...new Set(pageIds)]
      const sourceId = viewSourceForPages(ids)
      const first = pages.value.find((page) => page.id === ids[0])
      const title = [...(ids.length > 1 ? `${first?.title || '页面'}等 ${ids.length} 页` : first?.title || '新视图')].slice(0, 80).join('')
      const definition = focused && first
        ? emptyView(title, first.id)
        : { id: '', title, anchors: [], includeSubtree: false, linkDepth: 0, pins: ids, excludes: [] }
      const saved = await saveView({ ...definition, sourceId }, workspace.value.id)
      rememberView(saved)
      setActiveView(saved.id)
      lastViewExclusion.value = null
      viewNotice.value = `已创建视图「${saved.title}」`
      return saved
    } catch (error) {
      viewError.value = error instanceof Error ? error.message : '保存视图失败'
      return null
    }
  }

  function createViewFromPage(pageId: PageId) {
    return createViewFromPages([pageId], true)
  }

  async function saveViewChanges(next: ViewDefinition) {
    const current = views.value.find((view) => view.id === next.id)
    if (!current || !workspace.value) return false
    viewError.value = ''
    if (!canEditView(current.id)) { viewError.value = '你没有修改此视图的权限'; return false }
    try {
      rememberView(await saveView({ ...next, sourceId: current.sourceId }, workspace.value.id))
      return true
    } catch (error) {
      viewError.value = error instanceof Error ? error.message : '更新视图失败'
      return false
    }
  }

  async function patchStoredView(view: ViewDefinition, patch: ViewMembersPatch) {
    if (!workspace.value) return null
    viewError.value = ''
    if (!canEditView(view.id)) { viewError.value = '你没有修改此视图的权限'; return null }
    try {
      const saved = await updateViewMembers(view, patch, workspace.value.id)
      rememberView(saved)
      return saved
    } catch (error) {
      viewError.value = error instanceof Error ? error.message : '更新视图失败'
      return null
    }
  }

  async function addPagesToView(viewId: string, pageIds: PageId[]) {
    const view = views.value.find((item) => item.id === viewId)
    if (!view) return false
    try { if (view.sourceId) viewSourceForPages(pageIds, view.sourceId) }
    catch (error) { viewError.value = error instanceof Error ? error.message : '页面不在该工作区'; return false }
    for (const id of pageIds) {
      const seen = new Set<string>()
      let parent = pages.value.find((page) => page.id === id)?.parentId
      while (parent && !seen.has(parent)) {
        if (view.excludes.includes(parent)) {
          viewError.value = `请先在视图设置中恢复「${pages.value.find((page) => page.id === parent)?.title || '上级页面'}」分支`
          return false
        }
        seen.add(parent)
        parent = pages.value.find((page) => page.id === parent)?.parentId
      }
    }
    const saved = await patchStoredView(view, { restore: pageIds, add: pageIds })
    if (!saved) return false
    lastViewExclusion.value = null
    viewNotice.value = `已加入视图「${saved.title}」`
    clearPageSelection()
    return true
  }

  async function excludePagesFromView(pageIds: PageId[], includeSubtree = false) {
    const view = activeView.value
    if (!view) return false
    const previous = includeSubtree ? view.excludes : view.excludedPages ?? []
    const added = [...new Set(pageIds)].filter((id) => !previous.includes(id))
    const saved = await patchStoredView(view, includeSubtree ? { excludeSubtrees: pageIds } : { exclude: pageIds })
    if (!saved) return false
    lastViewExclusion.value = { viewId: view.id, pageIds: added }
    viewNotice.value = `已从当前视图移出 ${pageIds.length} 页${includeSubtree ? '及其子页' : ''}`
    clearPageSelection()
    return true
  }

  async function undoViewExclusion() {
    const last = lastViewExclusion.value
    const view = views.value.find((item) => item.id === last?.viewId)
    if (!last || !view) return
    if (!await patchStoredView(view, { restore: last.pageIds })) return
    lastViewExclusion.value = null
    viewNotice.value = '已恢复视图成员'
  }

  async function restoreViewPages(viewId: string, pageIds: PageId[]) {
    const view = views.value.find((item) => item.id === viewId)
    if (!view || !await patchStoredView(view, { restore: pageIds })) return false
    lastViewExclusion.value = null
    viewNotice.value = '已恢复视图成员'
    return true
  }

  async function pinPagesInView(pageIds: PageId[]) {
    if (activeView.value) await patchStoredView(activeView.value, { add: pageIds })
  }

  async function unpinPagesInView(pageIds: PageId[]) {
    if (activeView.value) await patchStoredView(activeView.value, { unpin: pageIds })
  }

  async function locatePageInWorkspace(pageId: PageId) {
    setActiveView(null)
    await openPage(pageId)
  }

  function viewNote(pageId: PageId) { return activeView.value?.notes?.[pageId] || '' }

  function pageOriginPath(pageId: PageId) {
    const path: string[] = []
    const seen = new Set<string>()
    let page = pages.value.find((item) => item.id === pageId)
    const source = allSources.value.find((item) => item.id === page?.storageSourceId)
    while (page?.parentId && !seen.has(page.id)) {
      seen.add(page.id)
      page = pages.value.find((item) => item.id === page!.parentId)
      if (page) path.unshift(page.title || '无标题')
    }
    if (source) path.unshift(source.name)
    return path.join(' / ')
  }

  async function createPageInView(parentId: PageId | null = null, sourceId?: string) {
    const view = activeView.value
    if (!view) return parentId ? createChildPage(parentId) : createPage(null, sourceId)
    if (!canEditView(view.id)) { viewError.value = '你没有修改此视图的权限'; return null }
    const target = sourceId || view.sourceId || pages.value.find((page) => page.id === view.pins[0] || page.id === view.anchors[0])?.storageSourceId
    try {
      if (sourceId && view.sourceId && sourceId !== view.sourceId) throw new Error('请在当前视图所属工作区中新建页面')
      viewSourceForPages(parentId ? [parentId] : [], target)
    } catch (error) { viewError.value = error instanceof Error ? error.message : '页面不在该工作区'; return null }
    const created = parentId ? await createChildPage(parentId, target) : await createPage(null, target)
    if (created) await addPagesToView(view.id, [created.id])
    return created
  }

  async function persistActiveView(next: ViewDefinition) {
    const current = activeView.value
    if (!current || next === current) return
    await saveViewChanges({ ...next, id: current.id, sourceId: current.sourceId })
  }

  async function renameActiveView(title: string) {
    const current = activeView.value
    if (!current || title.trim() === current.title) return
    try {
      await persistActiveView(renamedView(current, title))
    } catch (error) {
      window.alert(error instanceof Error ? error.message : '更新视图失败')
    }
  }

  async function addViewAnchor(pageId: PageId) {
    const current = activeView.value
    const page = pages.value.find((item) => item.id === pageId && !item.deletedAt)
    if (!current || !page) return
    await persistActiveView(withAnchor(current, pageId))
  }

  async function removeViewAnchor(pageId: PageId) {
    const current = activeView.value
    if (!current) return
    try {
      await persistActiveView(withoutAnchor(current, pageId))
    } catch (error) {
      window.alert(error instanceof Error ? error.message : '更新视图失败')
    }
  }

  async function setActiveViewScope(scope: { includeSubtree?: boolean, linkDepth?: number }) {
    const current = activeView.value
    if (!current) return
    await persistActiveView(withScope(current, scope))
  }

  async function toggleViewMembership(pageId: PageId) {
    if (pageInActiveView(pageId)) await excludePagesFromView([pageId])
    else if (activeView.value) await addPagesToView(activeView.value.id, [pageId])
  }

  async function deleteViewById(viewId: string) {
    const current = views.value.find((view) => view.id === viewId)
    if (!current || !workspace.value) return
    if (!canEditView(viewId)) { viewError.value = '你没有删除此视图的权限'; return }
    if (!window.confirm(`删除视图「${current.title}」？页面仍留在原来的位置。`)) return
    try {
      await deleteStoredView(current, workspace.value.id)
      scheduleBackendSync()
      if (lastViewExclusion.value?.viewId === viewId) lastViewExclusion.value = null
      if (activeViewId.value === viewId) {
        activeViewId.value = null
        persistPreferences()
      }
      await refreshViews()
      viewNotice.value = `已删除视图「${current.title}」`
    } catch (error) {
      window.alert(error instanceof Error ? error.message : '删除视图失败')
    }
  }

  async function deleteActiveView() {
    if (activeView.value) await deleteViewById(activeView.value.id)
  }

  function markRecentlyOpened(pageId: PageId) {
    recentPageIds.value = [pageId, ...recentPageIds.value.filter((id) => id !== pageId)].slice(0, 15)
    persistPreferences()
  }

  function toggleFavorite(pageId: PageId) {
    favoritePageIds.value = favoritePageIds.value.includes(pageId)
      ? favoritePageIds.value.filter((id) => id !== pageId)
      : [pageId, ...favoritePageIds.value]
    persistPreferences()
  }

  function toggleSpellcheck() {
    spellcheckEnabled.value = !spellcheckEnabled.value
    persistPreferences()
  }

  function toggleSourceMode() {
    sourceMode.value = !sourceMode.value
    persistPreferences()
  }

  function toggleLiveMarkdown() {
    liveMarkdownEnabled.value = !liveMarkdownEnabled.value
    persistPreferences()
  }

  function toggleSkillsSectionCollapsed() {
    skillsSectionCollapsed.value = !skillsSectionCollapsed.value
    persistPreferences()
  }

  function toggleViewsSectionCollapsed() {
    viewsSectionCollapsed.value = !viewsSectionCollapsed.value
    persistPreferences()
  }

  function togglePageCollapsed(pageId: PageId) {
    const current = treeCollapsedPageIds.value
    setTreeCollapsedPages(current.includes(pageId) ? current.filter((id) => id !== pageId) : [...current, pageId])
  }

  function expandPage(pageId: PageId) {
    if (!treeCollapsedPageIds.value.includes(pageId)) return
    setTreeCollapsedPages(treeCollapsedPageIds.value.filter((id) => id !== pageId))
  }

  function setTreeCollapsedPages(ids: PageId[]) {
    if (activeViewId.value) viewCollapsedPageIds.value = { ...viewCollapsedPageIds.value, [activeViewId.value]: ids }
    else { collapsedPageIds.value = ids; persistPreferences() }
  }

  function expandPageAncestors(pageId: PageId) {
    const ancestors = new Set<PageId>()
    const seen = new Set<PageId>()
    let current = pages.value.find((page) => page.id === pageId && !page.deletedAt)
    while (current?.parentId && !seen.has(current.id)) {
      seen.add(current.id)
      ancestors.add(current.parentId)
      current = pages.value.find((page) => page.id === current!.parentId && !page.deletedAt)
    }
    const next = treeCollapsedPageIds.value.filter((id) => !ancestors.has(id))
    if (next.length === treeCollapsedPageIds.value.length) return
    setTreeCollapsedPages(next)
  }

  function revealActivePageInTree() {
    if (!activePage.value) return
    expandPageAncestors(activePage.value.id)
    treeRevealRequest.value += 1
  }

  async function createPage(parentId: PageId | null, sourceId?: string) {
    const epoch = accountEpoch
    if (editorSaveHandler && !await editorSaveHandler()) return null
    if (epoch !== accountEpoch) throw new Error('登录已变化，请重新选择目标工作区')
    if (sourceId && !parentId) {
      if (allSources.value.find(s => s.id === sourceId)?.available === false) throw new Error('目标目录尚未核验或暂不可用')
      if (!canEditSource(sourceId)) throw new Error('你在这个团队库里没有编辑权限')
      const page = await workspaceService.createPage(null, sourceId)
      if (epoch !== accountEpoch) throw new Error('登录已变化，请在原账号检查新建结果')
      pages.value = mergePagesById([...pages.value, page])
      activePageId.value = page.id
      markRecentlyOpened(page.id)
      clearSpecialViews()
      return page
    }
    const parent = parentId ? pages.value.find((item) => item.id === parentId) : null
    if (parent && isTemporaryStorageSourceId(parent.storageSourceId)) throw new Error('临时工作区仅编辑当前文件，请在正式工作区创建页面')
    if (parent && !canEditPage(parent.id)) throw new Error('你对这一页没有编辑权限')
    const fallbackPage = pages.value.find((item) => {
      if (item.deletedAt) return false
      if (isTemporaryStorageSourceId(item.storageSourceId) || isPrivateSourceId(item.storageSourceId) || isCollabSourceId(item.storageSourceId)) return false
      const source = allSources.value.find((candidate) => candidate.id === item.storageSourceId)
      return source && source.available !== false && (!usesMobileUi.value || isMobileSupportedStorageSource(source))
    })
    // Children stay in their parent's source even if another folder is bound to the server.
    const storageSourceId = parent?.storageSourceId
      ?? defaultStorageSourceId.value
      ?? fallbackPage?.storageSourceId
    if (!storageSourceId) {
      throw new Error('请先添加一个工作区')
    }
    const page = await workspaceService.createPage(parentId, storageSourceId)
    if (epoch !== accountEpoch) throw new Error('登录已变化，请在原账号检查新建结果')
    pages.value = mergePagesById([...pages.value, page])
    activePageId.value = page.id
    markRecentlyOpened(page.id)
    clearSpecialViews()
    return page
  }

  async function openEncryptedPage() {
    if (editorSaveHandler && !await editorSaveHandler()) return false
    const sourceId = activePage.value?.storageSourceId
    encryptedDraftSourceId.value = sourceId && !isTemporaryStorageSourceId(sourceId) ? sourceId : defaultStorageSourceId.value ?? ''
    clearSpecialViews()
    showingEncryptedDraft.value = true
    return true
  }

  async function saveDeviceExcerpt(sourceId: string, excerpt: string) {
    const epoch = accountEpoch
    const valid = () => epoch === accountEpoch && isPrivateSourceId(sourceId) && allSources.value.some(
      source => source.id === sourceId && source.available !== false && !source.temporary && source.kind === 'local')
    if (!valid() || !excerpt.trim() || containsCredential(excerpt)) throw new Error('请检查本地工作区及内容')
    const title = '设备记录 ' + new Date().toLocaleString('zh-CN', { hour12: false })
    const markdown = '# ' + title + '\n\n' + excerpt
    const page = await workspaceService.createPage(null, sourceId, { title, markdown })
    if (!valid() || page.storageSourceId !== sourceId) throw new Error('本地身份已变化，请在原工作区核对')
    const saved = await workspaceService.readLatestPage(page)
    if (!valid() || saved?.storageSourceId !== sourceId || saved.markdown !== markdown) {
      throw new Error('请核对本机记录，未改动原稿')
    }
    pages.value = mergePagesById([...pages.value, saved])
    return saved.id
  }

  async function createEncryptedPage(title: string, markdown: string, sourceId: string) {
    if (!isEncryptedMarkdown(markdown)) throw new Error('加密页面只能保存密文')
    if (!allSources.value.some((source) => source.id === sourceId && !source.temporary)) throw new Error('请先选择一个正式工作区')
    const account = protectionAccountKey()
    const page = await workspaceService.createPage(null, sourceId, { title: title.trim() || '无标题', markdown })
    if (account !== protectionAccountKey()) return page
    pages.value = mergePagesById([...pages.value, page])
    scheduleBackendSync()
    return page
  }

  function markdownLink(title: string, pageId: PageId) {
    return `[${title.replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]')}](tie://page/${pageId})`
  }

  function markdownWithTitle(markdown: string, title: string) {
    if (!markdown.startsWith('# ')) return markdown
    return markdown.replace(/^# .*/, `# ${title}`)
  }

  function pageLinkPattern(pageId: PageId) {
    const escapedId = pageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`\\[[^\\]]*\\]\\(tie:\\/\\/page\\/${escapedId}\\)`, 'g')
  }

  function unlinkPageMarkdownReference(markdown: string, pageId: PageId) {
    const escapedId = pageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const linkedPage = new RegExp(`\\[([^\\]]*)\\]\\(tie:\\/\\/page\\/${escapedId}\\)`, 'g')
    return markdown.replace(linkedPage, '$1')
  }

  async function createChildPage(parentId: PageId, sourceId?: string) {
    if (editorSaveHandler && !await editorSaveHandler()) return null
    const parent = pages.value.find((page) => page.id === parentId)
    if (!parent) throw new Error('父页面不存在')
    if (isTemporaryStorageSourceId(parent.storageSourceId)) throw new Error('临时工作区仅编辑当前文件，请在正式工作区创建页面')
    if (!canEditPage(parent.id)) throw new Error('你对这一页没有编辑权限')
    if (sourceId && !pageBoundToSource(parent, sourceId)) throw new Error('父页面不在指定工作区')
    const child = await workspaceService.createPage(parentId, sourceId || parent.storageSourceId)
    pages.value.push(child)
    expandPage(parentId)
    activePageId.value = child.id
    markRecentlyOpened(child.id)
    showingTrash.value = false
    return child
  }

  /** 用原文做标题创建子页面，留在父页面，便于正文里就地显示。 */
  async function createChildFromText(parentId: PageId, rawTitle: string) {
    const parent = pages.value.find((page) => page.id === parentId && !page.deletedAt)
    if (!parent) throw new Error('父页面不存在')
    if (isTemporaryStorageSourceId(parent.storageSourceId)) throw new Error('临时工作区仅编辑当前文件，请在正式工作区创建页面')
    const title = rawTitle.trim().replace(/\s+/g, ' ').slice(0, 120)
    if (!title) throw new Error('请先选中要展开的文字')
    const created = await workspaceService.createPage(parentId, parent.storageSourceId)
    const saved = await workspaceService.savePage({
      ...created,
      title,
      markdown: `# ${title}\n\n`,
      updatedAt: new Date().toISOString(),
    })
    const index = pages.value.findIndex((page) => page.id === saved.id)
    if (index === -1) pages.value.push(saved)
    else pages.value[index] = saved
    expandPage(parentId)
    showingTrash.value = false
    return saved
  }

  async function createLinkedPage(title: string) {
    const activeSource = activePage.value?.storageSourceId
    const storageSourceId = activeSource && !isTemporaryStorageSourceId(activeSource) ? activeSource : defaultStorageSourceId.value
    if (!storageSourceId) throw new Error('请先添加一个工作区')
    const created = await workspaceService.createPage(null, storageSourceId)
    const cleanTitle = title.trim() || '无标题'
    const saved = await workspaceService.savePage({ ...created, title: cleanTitle, markdown: `# ${cleanTitle}\n\n`, updatedAt: new Date().toISOString() })
    pages.value.push(saved)
    return saved
  }

  async function duplicatePage(pageId: PageId) {
    if (editorSaveHandler && !await editorSaveHandler()) return null
    const original = pages.value.find((page) => page.id === pageId && !page.deletedAt)
    if (!original) return null
    if (isTemporaryStorageSourceId(original.storageSourceId)) throw new Error('请先将文件导入正式工作区后再复制页面')
    const created = await workspaceService.createPage(original.parentId, original.storageSourceId)
    const title = `${original.title || '无标题'} 副本`
    const hasHeading = original.markdown.startsWith('# ')
    const body = hasHeading ? original.markdown.replace(/^# .*\n?/, '').trimStart() : original.markdown
    const saved = await workspaceService.savePage({
      ...created,
      title,
      markdown: hasHeading ? `# ${title}\n\n${body}` : body,
      tags: [...original.tags],
      updatedAt: new Date().toISOString(),
    })
    pages.value.push(saved)
    await reorderPage(saved.id, original.id, 'after')
    activePageId.value = saved.id
    markRecentlyOpened(saved.id)
    return saved
  }

  async function renamePage(pageId: PageId, title: string) {
    const page = pages.value.find((item) => item.id === pageId && !item.deletedAt)
    const cleanTitle = title.trim()
    if (!page || !cleanTitle || cleanTitle === page.title) return false
    await persist({ ...page, title: cleanTitle, markdown: markdownWithTitle(page.markdown, cleanTitle) })
    return true
  }

  async function linkUnlinkedMention(sourcePageId: PageId, targetPageId: PageId) {
    const source = await pageForLinkWrite(sourcePageId)
    const target = pages.value.find((page) => page.id === targetPageId && !page.deletedAt)
    if (!source || !target || source.id === target.id) return false
    const view = protectedPageView(source)
    if (!view) throw new Error('请先解锁页面')
    const escapedTitle = target.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (!escapedTitle) return false
    const mentionPattern = new RegExp(escapedTitle)
    const protectedLinkPattern = /(\[[^\]]*\]\(tie:\/\/page\/[A-Za-z0-9_-]+\))/g
    const parts = view.markdown.split(protectedLinkPattern)
    let linked = false
    const markdown = parts.map((part, index) => {
      if (linked || index % 2 === 1) return part
      if (!mentionPattern.test(part)) return part
      linked = true
      return part.replace(mentionPattern, markdownLink(target.title, target.id))
    }).join('')
    if (!linked) return false
    await persistLinkedPage(source, markdown)
    return true
  }

  async function unlinkPageReference(sourcePageId: PageId, targetPageId: PageId) {
    const source = await pageForLinkWrite(sourcePageId)
    const target = pages.value.find((page) => page.id === targetPageId && !page.deletedAt)
    if (!source || !target) return false
    const view = protectedPageView(source)
    if (!view) throw new Error('请先解锁页面')
    const markdown = unlinkPageMarkdownReference(view.markdown, targetPageId)
    if (markdown === view.markdown) return false
    await persistLinkedPage(source, markdown)
    return true
  }

  async function pageForLinkWrite(pageId: PageId) {
    const current = pages.value.find((page) => page.id === pageId && !page.deletedAt)
    if (current && isEncryptedMarkdown(current.markdown) && editorSaveHandler) {
      if (!await editorSaveHandler()) return undefined
      return pages.value.find((page) => page.id === pageId && !page.deletedAt)
    }
    return current
  }

  async function persistLinkedPage(source: Page, markdown: string) {
    if (!isEncryptedMarkdown(source.markdown)) {
      await persist({ ...source, markdown })
      return
    }
    const permission = protectedPageAuthorization(source)!
    const key = permission.key
    const account = protectionAccountKey()
    const authorized = () => {
      const current = protectedPageAuthorization(source)
      return account === protectionAccountKey() && current?.key === key && current.ciphertext === permission.ciphertext
        && current.generation === permission.generation && current.epoch === permission.epoch
    }
    const ciphertext = await encryptMarkdown(markdown, key)
    if (!authorized()) throw new Error('页面解锁已取消，请重新解锁')
    const current = pages.value.find((page) => page.id === source.id && page.storageSourceId === source.storageSourceId && !page.deletedAt)
    if (!current || current.markdown !== source.markdown) throw new Error('页面已更新，请重新载入后再修改链接')
    await persist({ ...current, markdown: ciphertext })
    const saved = pages.value.find((page) => page.id === source.id && page.storageSourceId === source.storageSourceId && !page.deletedAt)
    if (saved?.markdown === ciphertext && authorized()) cacheProtectedPage(saved, { ...saved, markdown }, key)
  }

  function registerSyncConflict(pageId: PageId, sourceId: string, localUpdatedAt: string, remoteUpdatedAt: string) {
    const next = new Map(syncConflicts.value)
    next.set(pageId, { pageId, localUpdatedAt, remoteUpdatedAt, sourceId })
    syncConflicts.value = next
  }

  function adoptRemotePage(remote: Page, previous: Page) {
    const known = knownStorageSourceIds()
    pages.value = pages.value.map((item) => (
      item.id === remote.id
        ? prunePageSources({
          ...remote,
          storageSourceIds: mergePageSourceIds(previous, remote, { knownSourceIds: known }),
          storageSourceId: previous.storageSourceId || remote.storageSourceId,
        }, known)
        : item
    ))
    clearLocalSaveConflict(remote.id)
  }

  /** 同一页面的保存串行化，避免自动保存重叠时误用旧 expectedUpdatedAt。 */
  const persistChains = new Map<PageId, Promise<void>>()

  async function persist(page: Page, options?: { force?: boolean; restore?: boolean; sync?: boolean; onlyIfUnchanged?: Page; guard?: () => void }) {
    const epoch = accountEpoch
    const prior = persistChains.get(page.id) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const chained = prior.catch(() => undefined).then(() => gate)
    persistChains.set(page.id, chained)
    await prior.catch(() => undefined)
    saving.value = true
    try {
      if (epoch !== accountEpoch) throw new Error('保存前账号已变化，请先核对原账号')
      if (options?.onlyIfUnchanged) {
        const current = pages.value.find((item) => item.id === page.id)
        if (!current || pageChangedSinceStartup(current, options.onlyIfUnchanged)) return
      }
      options?.guard?.()
      await persistUnlocked(page, options)
    } finally {
      saving.value = false
      release()
      if (persistChains.get(page.id) === chained) persistChains.delete(page.id)
    }
  }

  async function runPendingWorkspaceMigrations() {
    try {
      const originals = captureStartupPages(pages.value.filter((page) => !isTemporaryStorageSourceId(page.storageSourceId)))
      const before = new Map(originals.map((page) => [page.id, page]))
      await runFileHrefMigrationOnce({
        pages: originals,
        sources: allSources.value.filter((source) => !source.temporary),
        persistPage: async (page) => {
          const original = before.get(page.id)
          if (original) await persist(page, { onlyIfUnchanged: original })
        },
      })
    } catch (error) {
      console.warn('[tie] workspace migration failed', error)
    }
  }

  /** Cheap idempotent sourceId backfill only — not file:/// (that is a one-shot update migration). */
  async function persistLegacyWorkspaceHrefs(originals: Page[]) {
    for (const page of originals) {
      if (page.deletedAt || isTemporaryStorageSourceId(page.storageSourceId)) continue
      const migrated = migratePageWorkspaceHrefs(page)
      if (migrated.markdown === page.markdown) continue
      const current = pages.value.find((item) => item.id === page.id)
      if (current && current.markdown !== page.markdown && current.markdown !== migrated.markdown) continue
      try {
        await persist(migrated, { onlyIfUnchanged: page })
      } catch (error) {
        console.warn('旧工作区链接写回失败', page.id, error)
      }
    }
  }

  async function persistUnlocked(page: Page, options?: { force?: boolean; restore?: boolean; sync?: boolean; guard?: () => void }) {
    const epoch = accountEpoch
    const sameAccount = () => {
      if (epoch !== accountEpoch) throw new Error('保存期间账号发生变化，请在原账号下核对')
    }
    const previous = pages.value.find((item) => item.id === page.id)
    if (previous && isEncryptedMarkdown(previous.markdown) && !isEncryptedMarkdown(page.markdown)) throw new Error('加密页面不能保存为普通明文')
    // Re-check after acquiring the per-page save lock: queued editor drafts
    // must not resurrect a page that was trashed while they were waiting.
    if (previous?.deletedAt && !page.deletedAt && !options?.restore) {
      throw new Error('页面已移入回收站，请先恢复页面再编辑')
    }
    // 树层级只认 parent_id（写在 .tie/meta）；正文里的 tie://page 链接只做关联，不回写子页列表。
    const temporary = isTemporaryStorageSourceId(page.storageSourceId)
    const contentDraft = temporary ? page : migratePageWorkspaceHrefs(page)
    // 无正文/标题/标签/删除态/树结构差异时不写盘、不刷新 updatedAt（避免自动保存空转）。
    if (!options?.force && previous && pageWriteEqual(contentDraft, previous)) {
      return
    }
    const draft = { ...contentDraft, updatedAt: new Date().toISOString() }
    let expectedUpdatedAt = options?.force ? undefined : previous?.updatedAt
    let forceWrite = Boolean(options?.force)
    const localOnly = !options?.guard && !linkedStatus(previous ?? draft) && !temporary && pageIsLocalOnly(previous ?? draft) && !backendConflictIds.has(page.id)
    const conflictMessage = temporary
      ? '页面文件已在磁盘上被修改，请重新载入后再保存'
      : '页面已在其他设备更新，请重新载入后再保存'

    if (!forceWrite && backendConflictIds.has(page.id) && syncConflicts.value.get(page.id)?.kind !== 'protection') throw new Error(conflictMessage)

    // 云端协作冲突：本地领先时禁止静默覆盖。纯本地页没有跨端协作面，直接以编辑器为准。
    if (!forceWrite && syncConflicts.value.has(page.id)) {
      const conflict = syncConflicts.value.get(page.id)
      if (conflict && conflict.kind !== 'protection' && isLocalWinningConflict(conflict)) {
        if (localOnly && !backendConflictIds.has(page.id)) {
          forceWrite = true
          expectedUpdatedAt = undefined
          clearLocalSaveConflict(page.id)
        } else {
          throw new Error(conflictMessage)
        }
      }
    }

    if (!forceWrite && previous) {
      const latest = await workspaceService.readLatestPage(previous).catch(() => null)
      sameAccount()
      if (options?.guard && (!latest || !pageWriteEqual(previous, latest) || latest.updatedAt !== previous.updatedAt)) throw new Error('原件已被外部修改，请刷新页面')
      if (latest) {
        const result = reconcileSaveAgainstRemote(previous, draft, latest)
        if (result.action === 'skip') {
          adoptRemotePage(result.page, previous)
          return
        }
        if (result.action === 'conflict') {
          if (localOnly && !backendConflictIds.has(page.id)) {
            // 纯本地：差异只是「编辑器里的稿」vs「磁盘上的 md」，以当前编辑为准覆盖。
            forceWrite = true
            expectedUpdatedAt = undefined
            clearLocalSaveConflict(page.id)
          } else {
            registerSyncConflict(page.id, previous.storageSourceId, draft.updatedAt, result.remote.updatedAt)
            throw new Error(conflictMessage)
          }
        } else {
          expectedUpdatedAt = result.expectedUpdatedAt
          if (result.adoptRemoteTimestamp) {
            pages.value = pages.value.map((item) => (
              item.id === page.id ? { ...item, updatedAt: result.adoptRemoteTimestamp! } : item
            ))
          }
        }
      }
    }

    if (!forceWrite && backendConflictIds.has(page.id) && syncConflicts.value.get(page.id)?.kind !== 'protection') throw new Error(conflictMessage)
    try {
      options?.guard?.()
      const saved = await workspaceService.savePage(
        draft,
        { expectedUpdatedAt, force: forceWrite },
      )
      // The browser demo store and standalone files survive sign-in and
      // do not belong to an account. Reflect a completed file write only
      // on the retained, unchanged page. Never schedule sync or restore a
      // private page or an unlock permission from an old session.
      if (epoch !== accountEpoch && previous && saved.storageSourceId === previous.storageSourceId &&
          pageSourceIds(saved).every(id => id === 'source-demo-local' || isTemporaryStorageSourceId(id))) {
        const retained = pages.value.findIndex(p => p.id === previous.id && p.storageSourceId === previous.storageSourceId &&
          !pageChangedSinceStartup(p, previous))
        if (retained >= 0) { pages.value[retained] = saved; return }
      }
      sameAccount()
      options?.guard?.()
      const index = pages.value.findIndex((item) => item.id === saved.id)
      if (index === -1) pages.value.push(saved)
      else pages.value[index] = saved
      clearLocalSaveConflict(saved.id)
      if (options?.sync !== false && !isTemporaryStorageSourceId(saved.storageSourceId)) {
        const link = linkedStatus(saved)
        if (link && !link.paused) publicationStates.value[saved.id] = { state: 'pending', message: '本机已保存，副本待同步' }
        if (!isPrivateSourceId(saved.storageSourceId) || link && !link.paused) scheduleBackendSync()
      }
      if (!options?.guard && previous && previous.title !== saved.title) {
        const linkPattern = pageLinkPattern(saved.id)
        const targetUrl = `tie://page/${saved.id}`
        const updates = pages.value.filter((item) => item.id !== saved.id && !item.deletedAt && isPrivateSourceId(item.storageSourceId) === isPrivateSourceId(saved.storageSourceId) && item.markdown.includes(targetUrl)).map((item) => ({ ...item, markdown: item.markdown.replace(linkPattern, markdownLink(saved.title, saved.id)), updatedAt: new Date().toISOString() }))
        if (updates.length) {
          const savedLinks = await Promise.all(updates.map((item) => workspaceService.savePage(item, { force: forceWrite })))
          sameAccount()
          pages.value = pages.value.map((item) => savedLinks.find((candidate) => candidate.id === item.id) ?? item)
        }
      }
    } catch (error) {
      sameAccount()
      if (!forceWrite && previous && error instanceof Error && (
        error.message.includes('其他设备')
        || error.message.includes('其他程序')
        || error.message.includes('磁盘上')
      )) {
        const latest = await workspaceService.readLatestPage(previous).catch(() => null)
        sameAccount()
        if (latest && pageContentEqual(latest, draft)) {
          adoptRemotePage(latest, previous)
          clearLocalSaveConflict(latest.id)
          return
        }
        if (localOnly && !backendConflictIds.has(page.id)) {
          // 乐观锁失败：纯本地直接强制覆盖，不再登记「远端冲突」。
          const saved = await workspaceService.savePage(draft, { force: true })
          sameAccount()
          const index = pages.value.findIndex((item) => item.id === saved.id)
          if (index === -1) pages.value.push(saved)
          else pages.value[index] = saved
          clearLocalSaveConflict(saved.id)
          return
        }
        if (latest) registerSyncConflict(page.id, previous.storageSourceId, draft.updatedAt, latest.updatedAt)
      }
      throw error
    }
  }

  async function resolveConflictOverwriteLocal(page: Page) {
    if (syncConflicts.value.get(page.id)?.kind === 'protection') throw new Error('页面保护状态不同，请先解锁并对齐保护状态')
    await persist(page, { force: true, sync: false })
    if (await resolveBackendConflict(page.storageSourceId, page.id, true)) return
  }

  async function resolveConflictLoadRemote(pageId: PageId) {
    const page = pages.value.find((item) => item.id === pageId)
    if (page && await resolveBackendConflict(page.storageSourceId, pageId, false)) {
      await reloadWorkspace()
      return pages.value.find((item) => item.id === pageId) ?? null
    }
    return refreshPage(pageId)
  }

  function canTransferPageTo(targetSourceId: string, fromSourceId = activePage.value?.storageSourceId) {
    if (!fromSourceId || isTemporaryStorageSourceId(fromSourceId) || isTemporaryStorageSourceId(targetSourceId)) return false
    if (isPrivateSourceId(fromSourceId) || isPrivateSourceId(targetSourceId)) return false
    return storageRegistry.canTransfer(fromSourceId, targetSourceId)
  }

  function transferHistoryNotice(fromSourceId: string, toSourceId: string) {
    if (transferPreservesHistory(fromSourceId, toSourceId)) {
      return '页面树、Markdown 文件、历史版本、变更、讨论与图片附件会一并移动。'
    }
    if (isBackendRemoteSourceId(fromSourceId) || isBackendRemoteSourceId(toSourceId)) {
      return '页面正文、变更、讨论与图片附件会迁移；历史版本可能不会完整保留。'
    }
    return '页面正文会迁移，但历史版本与部分附件可能不会完整保留。'
  }

  async function transferPage(pageId: PageId, targetSourceId: string, includeChildren = false) {
    const page = pages.value.find((item) => item.id === pageId)
    if (!page) return false
    if (!canTransferPageTo(targetSourceId, page.storageSourceId)) return false
    const pageIds = new Set<PageId>([page.id])
    if (includeChildren) {
      let changed = true
      while (changed) {
        changed = false
        pages.value.forEach((candidate) => {
          if (!candidate.deletedAt && candidate.parentId && pageIds.has(candidate.parentId) && !pageIds.has(candidate.id)) {
            pageIds.add(candidate.id)
            changed = true
          }
        })
      }
    }
    if (pageIds.has(activePageId.value ?? '') && editorSaveHandler && !await editorSaveHandler()) return false
    const moving = pages.value.filter((candidate) => pageIds.has(candidate.id) && candidate.storageSourceId !== targetSourceId)
    if (!moving.length) return false
    const moved: Page[] = []
    for (const candidate of moving) moved.push(await workspaceService.transferPage(candidate, targetSourceId))
    pages.value = pages.value.map((item) => moved.find((candidate) => candidate.id === item.id) ?? item)
    return true
  }

  async function listPageRevisions(pageId: PageId): Promise<PageRevision[]> {
    const page = pages.value.find((item) => item.id === pageId)
    return page ? workspaceService.listPageRevisions(page) : []
  }

  async function readPageRevision(pageId: PageId, revisionId: string): Promise<Page | null> {
    const page = pages.value.find((item) => item.id === pageId)
    return page ? workspaceService.readPageRevision(page, revisionId) : null
  }

  async function restorePageRevision(pageId: PageId, revisionId: string) {
    const page = pages.value.find((item) => item.id === pageId)
    if (!page) return null
    const saved = await workspaceService.restorePageRevision(page, revisionId)
    pages.value = pages.value.map((item) => item.id === saved.id ? saved : item)
    return saved
  }

  async function exportPageMarkdown(pageId: PageId) {
    if (pageId === activePageId.value && editorSaveHandler && !await editorSaveHandler()) return false
    const page = pages.value.find((item) => item.id === pageId && !item.deletedAt)
    return page ? workspaceService.exportPageMarkdown(page) : false
  }

  async function readLatestPage(pageId: PageId) {
    const page = pages.value.find((item) => item.id === pageId)
    if (!page) return null
    if (backend.connected && backendSyncWorkspaceId && syncConflicts.value.has(pageId)) {
      const remote = await backendService.getPage(backend.profile, backendSyncWorkspaceId, pageId)
      return { ...remote, storageSourceId: page.storageSourceId, storageSourceIds: page.storageSourceIds }
    }
    return workspaceService.readLatestPage(page)
  }

  async function refreshPage(pageId: PageId) {
    const current = pages.value.find((item) => item.id === pageId)
    if (!current) throw new Error('页面不存在')
    let latest = await workspaceService.readLatestPage(current)
    if (!latest) {
      const result = await workspaceService.syncSource(current.storageSourceId, pages.value)
      applySyncResults([result])
      latest = result.pages.find((item) => item.id === pageId) ?? null
      if (latest) {
        await syncSource(current.storageSourceId)
        clearLocalSaveConflict(pageId)
        return pages.value.find((item) => item.id === pageId) ?? latest
      }
    }
    if (!latest) throw new Error('无法从存储源读取该页面，请检查连接后重试')
    pages.value = pages.value.map((page) => (page.id === pageId
      ? prunePageSources({
        ...latest!,
        storageSourceId: current.storageSourceId || latest!.storageSourceId,
        storageSourceIds: mergePageSourceIds(current, latest!, { knownSourceIds: knownStorageSourceIds() }),
      }, knownStorageSourceIds())
      : page))
    clearLocalSaveConflict(pageId)
    return latest
  }

  function collectSubtree(pageId: PageId) {
    const removed = new Set<PageId>([pageId])
    let changed = true
    while (changed) {
      changed = false
      pages.value.forEach((page) => {
        if (page.parentId && removed.has(page.parentId) && !removed.has(page.id)) {
          removed.add(page.id)
          changed = true
        }
      })
    }
    return removed
  }

  const trashNotice = ref('')
  let trashNoticeTimer: ReturnType<typeof globalThis.setTimeout> | undefined

  async function trashPage(pageId: PageId) {
    const page = pages.value.find((item) => item.id === pageId)
    if (page && isTemporaryStorageSourceId(page.storageSourceId)) {
      await removeStorageSource(page.storageSourceId)
      return
    }
    const removed = collectSubtree(pageId)
    if (removed.has(activePageId.value ?? '') && editorSaveHandler && !await editorSaveHandler()) return
    const deletedAt = new Date().toISOString()
    saving.value = true
    try {
      // 树只认 parent_id：软删子树即可，不必改父页正文里的手动链接。
      const updated = await Promise.all(pages.value.filter((page) => removed.has(page.id)).map(async (page) => {
        const next = { ...page, deletedAt, updatedAt: deletedAt }
        await persist(next, { force: true })
        return pages.value.find((item) => item.id === page.id) ?? next
      }))
      pages.value = pages.value.map((page) => updated.find((candidate) => candidate.id === page.id) ?? page)
      if (removed.has(activePageId.value ?? '')) activePageId.value = pages.value.find((page) => !page.deletedAt)?.id ?? null
      trashNotice.value = removed.size > 1 ? `已移到回收站（${removed.size} 页）` : '已移到回收站'
      if (trashNoticeTimer) globalThis.clearTimeout(trashNoticeTimer)
      trashNoticeTimer = globalThis.setTimeout(() => { trashNotice.value = '' }, 4000)
    } finally { saving.value = false }
  }

  function dismissTrashNotice() {
    trashNotice.value = ''
  }

  async function restorePage(pageId: PageId) {
    const restored = collectSubtree(pageId)
    const root = pages.value.find((page) => page.id === pageId)
    let parentId = root?.parentId ?? null
    let restoreAtTopLevel = false
    while (parentId) {
      const parent = pages.value.find((page) => page.id === parentId)
      if (!parent) {
        restoreAtTopLevel = true
        break
      }
      if (parent.deletedAt) restored.add(parent.id)
      parentId = parent.parentId
    }
    const updatedAt = new Date().toISOString()
    saving.value = true
    try {
      const updated = await Promise.all(pages.value.filter((page) => restored.has(page.id)).map(async (page) => {
        const next = { ...page, parentId: restoreAtTopLevel && page.id === pageId ? null : page.parentId, deletedAt: null, updatedAt }
        await persist(next, { force: true, restore: true })
        return pages.value.find((item) => item.id === page.id) ?? next
      }))
      pages.value = pages.value.map((page) => updated.find((candidate) => candidate.id === page.id) ?? page)
      activePageId.value = pageId
      showingTrash.value = false
    } finally { saving.value = false }
  }

  async function permanentlyDeletePage(pageId: PageId) {
    const root = pages.value.find((page) => page.id === pageId && page.deletedAt)
    if (!root) return false
    const removed = collectSubtree(pageId)
    const targets = pages.value.filter((page) => removed.has(page.id) && page.deletedAt)
    if (!targets.length) return false
    saving.value = true
    try {
      await workspaceService.permanentlyDeletePages(targets)
      pages.value = pages.value.filter((page) => !removed.has(page.id))
      await unlinkDeletedPageReferences(removed)
      favoritePageIds.value = favoritePageIds.value.filter((id) => !removed.has(id))
      recentPageIds.value = recentPageIds.value.filter((id) => !removed.has(id))
      persistPreferences()
      return true
    } finally { saving.value = false }
  }

  async function emptyTrash() {
    const targets = pages.value.filter((page) => page.deletedAt)
    if (!targets.length) return false
    saving.value = true
    try {
      const removed = new Set(targets.map((page) => page.id))
      await workspaceService.permanentlyDeletePages(targets)
      pages.value = pages.value.filter((page) => !removed.has(page.id))
      await unlinkDeletedPageReferences(removed)
      favoritePageIds.value = favoritePageIds.value.filter((id) => !removed.has(id))
      recentPageIds.value = recentPageIds.value.filter((id) => !removed.has(id))
      persistPreferences()
      return true
    } finally { saving.value = false }
  }

  async function unlinkDeletedPageReferences(removed: Set<PageId>) {
    const updatedPages = pages.value
      .filter((page) => !removed.has(page.id))
      .map((page) => {
        const markdown = [...removed].reduce((content, pageId) => unlinkPageMarkdownReference(content, pageId), page.markdown)
        return markdown === page.markdown ? null : { ...page, markdown, updatedAt: new Date().toISOString() }
      })
      .filter((page): page is Page => Boolean(page))
    if (!updatedPages.length) return
    const saved = await Promise.all(updatedPages.map((page) => workspaceService.savePage(page)))
    pages.value = pages.value.map((page) => saved.find((candidate) => candidate.id === page.id) ?? page)
  }

  async function renameTag(oldName: string, nextName: string, storageSourceId: string | null = tagStorageSourceId.value) {
    const cleanName = nextName.trim().replace(/^#\s*/, '')
    if (!cleanName || cleanName.length > 32 || cleanName.includes(',')) return false
    const normalizedOld = oldName.toLocaleLowerCase()
    const targets = pages.value.filter((page) => !page.deletedAt
      && (!storageSourceId || pageBoundToSource(page, storageSourceId))
      && page.tags.some((tag) => tag.toLocaleLowerCase() === normalizedOld))
    if (!targets.length) return false
    saving.value = true
    try {
      const updated = await Promise.all(targets.map((page) => {
        const tags = [...new Map(page.tags.map((tag) => [tag.toLocaleLowerCase() === normalizedOld ? cleanName.toLocaleLowerCase() : tag.toLocaleLowerCase(), tag.toLocaleLowerCase() === normalizedOld ? cleanName : tag])).values()]
        return workspaceService.savePage({ ...page, tags, updatedAt: new Date().toISOString() })
      }))
      pages.value = pages.value.map((page) => updated.find((candidate) => candidate.id === page.id) ?? page)
      if (selectedTag.value?.toLocaleLowerCase() === normalizedOld) selectedTag.value = cleanName
      return true
    } finally { saving.value = false }
  }

  async function deleteTag(name: string, storageSourceId: string | null = tagStorageSourceId.value) {
    const normalizedName = name.toLocaleLowerCase()
    const targets = pages.value.filter((page) => !page.deletedAt
      && (!storageSourceId || pageBoundToSource(page, storageSourceId))
      && page.tags.some((tag) => tag.toLocaleLowerCase() === normalizedName))
    if (!targets.length) return false
    saving.value = true
    try {
      const updated = await Promise.all(targets.map((page) => workspaceService.savePage({
        ...page,
        tags: page.tags.filter((tag) => tag.toLocaleLowerCase() !== normalizedName),
        updatedAt: new Date().toISOString(),
      })))
      pages.value = pages.value.map((page) => updated.find((candidate) => candidate.id === page.id) ?? page)
      if (selectedTag.value?.toLocaleLowerCase() === normalizedName) selectedTag.value = null
      return true
    } finally { saving.value = false }
  }

  function canMovePage(pageId: PageId, parentId: PageId | null) {
    if (pageId === parentId) return false
    const page = pages.value.find((item) => item.id === pageId)
    if (!page || isTemporaryStorageSourceId(page.storageSourceId)) return false
    if (parentId) {
      const parent = pages.value.find((item) => item.id === parentId)
      if (!parent || isTemporaryStorageSourceId(parent.storageSourceId)) return false
      if (isPrivateSourceId(page.storageSourceId) !== isPrivateSourceId(parent.storageSourceId)) return false
      if ((isCollabSourceId(page.storageSourceId) || isCollabSourceId(parent.storageSourceId)) && page.storageSourceId !== parent.storageSourceId) return false
      if (isSharedSourceId(parent.storageSourceId) && !canEditPage(parent.id)) return false
    } else if (isSharedSourceId(page.storageSourceId)) {
      return false
    }
    if (!canEditPage(page.id) || isSharedRoot(page.id)) return false
    let current = parentId
    while (current) {
      const parent = pages.value.find((page) => page.id === current)
      if (!parent || parent.parentId === pageId) return parent?.parentId !== pageId
      current = parent.parentId
    }
    return true
  }

  async function movePage(pageId: PageId, parentId: PageId | null) {
    const page = pages.value.find((item) => item.id === pageId)
    if (!page || page.parentId === parentId || !canMovePage(pageId, parentId)) return false
    const nextSortKey = pages.value.filter((item) => item.parentId === parentId && item.id !== pageId).length
    await persist({ ...page, parentId, sortKey: nextSortKey })
    if (parentId) expandPage(parentId)
    return true
  }

  async function reorderPage(pageId: PageId, targetId: PageId, position: 'before' | 'after') {
    const page = pages.value.find((item) => item.id === pageId)
    const target = pages.value.find((item) => item.id === targetId)
    if (!page || !target || page.id === target.id) return false
    if (isTemporaryStorageSourceId(target.storageSourceId)) return false
    if (isPrivateSourceId(page.storageSourceId) !== isPrivateSourceId(target.storageSourceId)) return false
    const nextParentId = target.parentId
    if (!canMovePage(pageId, nextParentId)) return false
    const siblings = pages.value
      .filter((item) => item.parentId === nextParentId && item.id !== pageId && !item.deletedAt && isPrivateSourceId(item.storageSourceId) === isPrivateSourceId(page.storageSourceId))
      .sort((a, b) => a.sortKey - b.sortKey)
    const targetIndex = siblings.findIndex((item) => item.id === targetId)
    if (targetIndex === -1) return false
    siblings.splice(targetIndex + (position === 'after' ? 1 : 0), 0, { ...page, parentId: nextParentId })
    const updatedPages = siblings.map((item, index) => ({ ...item, sortKey: index, parentId: nextParentId, updatedAt: new Date().toISOString() }))
    saving.value = true
    try {
      const saved = await Promise.all(updatedPages.filter((item) => {
        const original = pages.value.find((page) => page.id === item.id)
        return !original || original.sortKey !== item.sortKey || original.parentId !== item.parentId
      }).map((item) => workspaceService.savePage(item)))
      pages.value = pages.value.map((item) => saved.find((candidate) => candidate.id === item.id) ?? item)
      if (nextParentId) expandPage(nextParentId)
      scheduleBackendSync()
    } finally { saving.value = false }
    return true
  }

  function clearSpecialViews() {
    showingEncryptedDraft.value = false
    showingTrash.value = false
    showingSearch.value = false
    showingTags.value = false
    showingGraph.value = false
    showingRecent.value = false
    showingFavorites.value = false
    showingSkills.value = false
    showingSkillManager.value = false
  }

  async function openMobileHome() {
    const prepareLeave = editorLeaveHandler ?? editorSaveHandler
    if (prepareLeave && !await prepareLeave()) return false
    activePageId.value = null
    clearSpecialViews()
    return true
  }

  function afterEditorSave(changeView: () => void) {
    if (editorSaveHandler) {
      return editorSaveHandler().then((saved) => { if (saved) changeView(); return saved })
    }
    changeView()
    return true
  }

  function openPage(pageId: PageId) {
    if (activePageId.value !== pageId && editorSaveHandler) {
      return editorSaveHandler().then((saved) => {
        if (saved) activatePage(pageId)
        return saved
      })
    }
    activatePage(pageId)
    return true
  }

  function activatePage(pageId: PageId) {
    const switching = activePageId.value !== pageId
    activePageId.value = pageId
    revealActivePageInTree()
    markRecentlyOpened(pageId)
    clearSpecialViews()
    // 仅在切入该页时拉一次最新版；不做窗口聚焦全量同步。
    if (switching) void refreshPageOnOpen(pageId)
  }

  /** 打开页面时安静刷新：正文实质相同则只消假冲突，有更新才写入内存。 */
  async function refreshPageOnOpen(pageId: PageId) {
    if (reloading.value || saving.value) return
    const current = pages.value.find((item) => item.id === pageId && !item.deletedAt)
    if (!current || !isCloudStorageSourceId(current.storageSourceId)) return
    try {
      const latest = await workspaceService.readLatestPage(current).catch(() => null)
      if (!latest) return
      if (pageContentEqual(latest, current)) {
        clearLocalSaveConflict(pageId)
        if (latest.updatedAt !== current.updatedAt) {
          pages.value = pages.value.map((page) => (
            page.id === pageId ? { ...page, updatedAt: latest.updatedAt } : page
          ))
        }
        return
      }
      pages.value = pages.value.map((page) => (page.id === pageId
        ? prunePageSources({
          ...latest,
          storageSourceId: current.storageSourceId || latest.storageSourceId,
          storageSourceIds: mergePageSourceIds(current, latest, { knownSourceIds: knownStorageSourceIds() }),
        }, knownStorageSourceIds())
        : page))
      if (latest.updatedAt >= current.updatedAt) clearLocalSaveConflict(pageId)
    } catch (error) {
      console.warn('打开页面时刷新失败', error)
    }
  }
  function openCommandPalette() { commandQuery.value = ''; showingCommandPalette.value = true }
  function closeCommandPalette() { showingCommandPalette.value = false }
  function scrollToOutlineHeading(index: number) { outlineScrollTarget.value = index; outlineScrollRequest.value += 1 }
  function openTrash() { return afterEditorSave(() => { clearSpecialViews(); showingTrash.value = true }) }
  function openSearch() { return afterEditorSave(() => { clearSpecialViews(); showingSearch.value = true }) }
  function openTags(tag: string | null = null) { return afterEditorSave(() => { selectedTag.value = tag; clearSpecialViews(); showingTags.value = true }) }
  function openGraph() { return afterEditorSave(() => { clearSpecialViews(); showingGraph.value = true }) }
  function openRecent() { return afterEditorSave(() => { clearSpecialViews(); showingRecent.value = true }) }
  function openFavorites() { return afterEditorSave(() => { clearSpecialViews(); showingFavorites.value = true }) }

  async function refreshSkills() {
    if (!('__TAURI_INTERNALS__' in window)) {
      skillConnections.value = []
      return skillConnections.value
    }
    skillsLoading.value = true
    try {
      skillConnections.value = await listSkillConnections()
      if (activeSkillId.value && !skillConnections.value.some((item) => item.id === activeSkillId.value)) {
        activeSkillId.value = skillConnections.value[0]?.id ?? null
      }
      return skillConnections.value
    } finally {
      skillsLoading.value = false
    }
  }

  async function openSkills(skillId: string | null = null) {
    if (!await afterEditorSave(() => {
      clearSpecialViews()
      showingSkills.value = true
      showingSkillManager.value = false
      activeSkillId.value = skillId
    })) return
    const connections = await refreshSkills()
    if (skillId) activeSkillId.value = skillId
    else if (!activeSkillId.value) activeSkillId.value = connections[0]?.id ?? null
  }

  async function openSkillManager() {
    if (!await afterEditorSave(() => {
      clearSpecialViews()
      showingSkills.value = true
      showingSkillManager.value = true
      activeSkillId.value = null
    })) return
    await refreshSkills()
  }

  function selectSkill(skillId: string) {
    return afterEditorSave(() => {
      activeSkillId.value = skillId
      showingSkills.value = true
      showingSkillManager.value = false
      showingTrash.value = false
      showingSearch.value = false
      showingTags.value = false
      showingGraph.value = false
      showingRecent.value = false
      showingFavorites.value = false
    })
  }

  async function connectScannedSkill(skillPath: string) {
    const connection = await connectSkill(skillPath)
    await refreshSkills()
    selectSkill(connection.id)
    return connection
  }

  async function disconnectManagedSkill(connectionId: string) {
    skillConnections.value = await disconnectSkill(connectionId)
    if (activeSkillId.value === connectionId) {
      activeSkillId.value = skillConnections.value[0]?.id ?? null
      if (!activeSkillId.value) showingSkillManager.value = true
    }
    return skillConnections.value
  }

  async function refreshBackendSyncCursor() {
    const epoch = accountEpoch
    if (!desktopCanSync()) return
    const sources = (workspace.value?.sources ?? []).filter((source) => !source.temporary && !isPrivateSourceId(source.id) && (source.kind === 'local' || source.kind === 'smb'))
    const next: Record<string, { local: string; remote: string }> = {}
    for (const source of sources) {
      try {
        const cursor = await invoke<Record<string, { local: string; remote: string }>>('backend_sync_cursor', { sourceId: source.id })
        Object.assign(next, cursor)
      } catch {
        /* 旧进程还没有这条命令时，列表先不标已同步 */
      }
    }
    if (epoch === accountEpoch) backendSyncCursor.value = next
  }

  function pageBackendSync(pageId: PageId | null | undefined): 'synced' | 'pending' | 'conflict' | null {
    const backend = useBackendStore()
    if (!pageId || !backend.connected) return null
    const page = pages.value.find((item) => item.id === pageId)
    if (page && (isTemporaryStorageSourceId(page.storageSourceId) || isPrivateSourceId(page.storageSourceId))) return null
    if (page && isCollabSourceId(page.storageSourceId)) {
      if (syncConflicts.value.has(pageId)) return 'conflict'
      return pageHasPendingRemoteSave(pageId) ? 'pending' : 'synced'
    }
    if (!desktopCanSync()) return page && isBackendSourceId(page.storageSourceId) ? 'synced' : null
    if (syncConflicts.value.has(pageId)) return 'conflict'
    if (pageHasPendingRemoteSave(pageId)) return 'pending'
    if (!page) return null
    const mark = backendSyncCursor.value[pageId]
    if (!mark) return 'pending'
    if (page.updatedAt === mark.local || page.updatedAt === mark.remote) return 'synced'
    return 'pending'
  }

  function pageById(pageId: PageId) { return pages.value.find((page) => page.id === pageId) ?? null }
  function outgoingLinks(pageId: PageId) { return links.value.filter((link) => link.fromPageId === pageId).map((link) => pageById(link.toPageId)).filter((page): page is Page => Boolean(page && !page.deletedAt)) }
  function backlinks(pageId: PageId) { return links.value.filter((link) => link.toPageId === pageId).map((link) => pageById(link.fromPageId)).filter((page): page is Page => Boolean(page && !page.deletedAt)) }
  function unlinkedMentions(pageId: PageId) {
    const page = pageById(pageId)
    if (!page) return []
    const view = protectedPageView(page)
    if (!view) return []
    const linkedPageIds = new Set(outgoingLinks(pageId).map((linked) => linked.id))
    const text = view.markdown
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!?\[[^\]]*\]\([^)]*\)/g, ' ')
      .toLocaleLowerCase()
    return pages.value
      .filter((candidate) => !candidate.deletedAt && candidate.id !== pageId && !linkedPageIds.has(candidate.id))
      .filter((candidate) => {
        const title = candidate.title.trim()
        return title.length >= 2 && title !== '无标题' && text.includes(title.toLocaleLowerCase())
      })
      .sort((a, b) => b.title.length - a.title.length || a.title.localeCompare(b.title, 'zh-CN'))
      .slice(0, 8)
  }

  return { canEditView, pageSelectionMode, selectedPageIds, viewPickerPageIds, viewPickerTargetId, viewNotice, viewError, viewSyncConflicts, lastViewExclusion, treeCollapsedPageIds, clearPageSelection, togglePageSelection, openViewPicker, openViewPagePicker, createViewFromPages, addPagesToView, excludePagesFromView, undoViewExclusion, restoreViewPages, pinPagesInView, unpinPagesInView, locatePageInWorkspace, viewNote, pageOriginPath, createPageInView, workspace, allSources, pages, activePageId, activePage, treeRevealRequest, revealActivePageInTree, defaultStorageSourceId, activeStorageSourceId, skillsWorkspaceSource, storageSourceOrder, pendingSyncCount, syncConflictsCount, syncConflictPages, registerEditorSaveHandler, registerEditorLeaveHandler, holdPageForProtectionChange, sourceRuntimeStatus, syncConflicts, pageHasPendingRemoteSave, pageBackendSync, saving, reloading, initialized, publicShare, initializationStage, backgroundStarted, tree, trashedPages, trashNotice, dismissTrashNotice, showingTrash, showingSearch, showingTags, showingGraph, showingRecent, showingFavorites, showingSkills, showingEncryptedDraft, encryptedDraftSourceId, showingSkillManager, activeSkillId, activeSkill, skillConnections, skillsLoading, showingCommandPalette, selectedTag, tagStorageSourceId, tagIndex, dimensionPages, taggedPages, searchQuery, searchStorageSourceId, commandQuery, outlineScrollTarget, outlineScrollRequest, searchResults, searchHistory, searchOutsideView, searchPagesByTitle, recordSearchOpen, removeSearchHistoryQuery, clearSearchHistory, views, activeViewId, activeView, viewMembers, pageInActiveView, setActiveView, createViewFromPage, renameActiveView, addViewAnchor, removeViewAnchor, setActiveViewScope, saveViewChanges, toggleViewMembership, deleteViewById, deleteActiveView, refreshViews, links, favoritePageIds, favoritePages, recentPageIds, recentPages, collapsedPageIds, spellcheckEnabled, sourceMode, liveMarkdownEnabled, skillsSectionCollapsed, viewsSectionCollapsed, initialize, initializeBackground, reloadWorkspace, teamSources, isTeamSourceId, teamRole, canEditSource, refreshTeamPages, copyPageTree, publicationPage, publicationStates, linkedIssues, syncPublication, linkedStatus, sharedSources, isSharedSourceId, isCollabSourceId, canEditPage, pageRole, isSharedRoot, shareList, openSharedPage, syncBackendSources, syncBackendNow, scheduleBackendSync, backendSyncMode, backendSyncRunning, backendSyncProgress, backendSyncLastCompletedAt, syncSource, syncRemoteSources, flushOfflineQueue, addStorageSource, openTieEntry, importTiez, packCurrentSourceTiez, importTiezBrowser, exportTiezBrowser, importMarkdownFiles, openFromFiles, removeStorageSource, renameStorageSource, renameWorkspace, canMoveStorageSource, moveStorageSource, reorderStorageSource, scrollToOutlineHeading, createPage, saveDeviceExcerpt, openEncryptedPage, createEncryptedPage, createChildPage, createChildFromText, createLinkedPage, duplicatePage, renamePage, linkUnlinkedMention, unlinkPageReference, persist, transferPage, canTransferPageTo, transferHistoryNotice, listPageRevisions, readPageRevision, restorePageRevision, exportPageMarkdown, readLatestPage, refreshPage, clearSyncConflict, adoptRemotePage, resolveConflictOverwriteLocal, resolveConflictLoadRemote, trashPage, restorePage, permanentlyDeletePage, emptyTrash, renameTag, deleteTag, movePage, reorderPage, toggleFavorite, toggleSpellcheck, toggleSourceMode, toggleLiveMarkdown, toggleSkillsSectionCollapsed, toggleViewsSectionCollapsed, togglePageCollapsed, expandPage, expandPageAncestors, openPage, openMobileHome, openTrash, openSearch, openTags, openGraph, openRecent, openFavorites, openSkills, openSkillManager, selectSkill, refreshSkills, connectScannedSkill, disconnectManagedSkill, openCommandPalette, closeCommandPalette, outgoingLinks, backlinks, unlinkedMentions }
})

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useWorkspaceStore, import.meta.hot))
}
