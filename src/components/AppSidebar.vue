<script setup lang="ts">
import { isPrivateSourceId, isCloudStorageSourceId } from '@/services/storage-identity'
import { invoke } from '@tauri-apps/api/core'
import { pickAccountWorkspace } from '@/services/browser-backend'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import KnowledgePublication from './KnowledgePublication.vue'
import PageTreeItem from '@/components/PageTreeItem.vue'
import AppIcon from '@/components/AppIcon.vue'
import SidebarSectionHeader from '@/components/SidebarSectionHeader.vue'
import { renamedView, withAnchor, withScope, withoutAnchor, type ViewDefinition } from '@/services/views'
import { useWorkspaceStore } from '@/stores/workspace'
import { supportsAgentSkills } from '@/services/platform'
import { useBackendStore } from '@/stores/backend'
import { backendService, type ReceivedInvite } from '@/services/backend'
import { pageBoundToSource } from '@/services/page-sources'
import { parseInviteToken, roleLabel } from '@/services/collab'
import ShareDialog from '@/components/ShareDialog.vue'
import TeamDialog from '@/components/TeamDialog.vue'

const store = useWorkspaceStore()
const backend = useBackendStore()
const sidebarRoot = ref<HTMLElement | null>(null)
const topLevelDragOver = ref(false)
const deleteError = ref('')
const emit = defineEmits<{ close: []; 'open-storage-settings': []; 'connect-backend': [] }>()
const sharePageId = ref<string | null>(null)
const invites = ref<ReceivedInvite[]>([])
const teamDialogId = ref<string | null>(null)
const collabError = ref('')
const teams = computed(() => backend.workspaces.filter((item) => item.kind === 'team'))
const sourcesById = computed(() => Object.fromEntries(store.allSources.map((source) => [source.id, source])))
const temporaryWorkspaces = computed(() => store.allSources.filter((source) => source.temporary).map((source) => ({
  source,
  nodes: store.tree.filter((node) => node.storageSourceId === source.id),
})))
const privateSource = computed(() => store.allSources.find((s) => isPrivateSourceId(s.id)))
const privateTree = computed(() => store.tree.filter((node) => isPrivateSourceId(node.storageSourceId)))
const privateCount = computed(() => store.pages.filter((p) => !p.deletedAt && isPrivateSourceId(p.storageSourceId) &&
  (!store.activeView || store.viewMembers.some((m) => m.id === p.id))).length)
const folderStates = ref<Record<string, string>>({})
const regularSources = computed(() => store.allSources.filter(s => !s.temporary && s.available !== false &&
  !isPrivateSourceId(s.id) && !store.isCollabSourceId(s.id)))
watch([() => backend.profile.endpoint, () => backend.profile.user?.id, () => backend.connected,
  () => pickAccountWorkspace(backend.workspaces)?.id, () => store.workspace?.sources], async (_, __, onCleanup) => {
  let cancelled = false
  onCleanup(() => { cancelled = true })
  folderStates.value = {}
  const owner = backend.profile.user?.id
  const personal = pickAccountWorkspace(backend.workspaces)
  if (store.publicShare || !('__TAURI_INTERNALS__' in window) || !owner || !backend.connected || personal?.ownerId !== owner) return
  try {
    const state = await invoke<Record<string, string>>('backend_directory_bindings', {
      url: backend.profile.endpoint, userId: owner, workspaceId: personal.id,
    })
    if (!cancelled && state) folderStates.value = state
  } catch { /* Older clients cannot certify a cloud binding. */ }
}, { immediate: true })
const syncedIds = computed(() => new Set(regularSources.value.filter(s =>
  isCloudStorageSourceId(s.id) || folderStates.value[s.id] === 'bound').map(s => s.id)))
const separateLocal = computed(() => privateSource.value && syncedIds.value.size > 0)
const extraLocal = computed(() => separateLocal.value
  ? regularSources.value.filter(s => !syncedIds.value.has(s.id)).map(source => ({
      source, nodes: store.tree.filter(node => node.storageSourceId === source.id),
    })) : [])
const extraIds = computed(() => new Set(extraLocal.value.map(s => s.source.id)))
const extraCount = computed(() => store.pages.filter(p => !p.deletedAt && extraIds.value.has(p.storageSourceId) &&
  (!store.activeView || store.viewMembers.some(m => m.id === p.id))).length)
const workspaceLabel = computed(() => !privateSource.value ? '我的页面' : syncedIds.value.size ? '云端工作区'
  : !backend.connected ? '工作区 · 未连接云端'
  : regularSources.value.some(s => folderStates.value[s.id] === 'unbound') ? '工作区 · 未绑定服务器' : '工作区 · 待核对')
async function createPrivatePage() {
  if (!privateSource.value) return
  if (sectionCollapsed('local')) toggleSection('local')
  try { await store.createPage(null, privateSource.value.id) }
  catch (error) { deleteError.value = String(error) }
}
const permanentTree = computed(() => store.tree.filter((node) => !extraIds.value.has(node.storageSourceId) && !isPrivateSourceId(node.storageSourceId) && !sourcesById.value[node.storageSourceId]?.temporary && !store.isCollabSourceId(node.storageSourceId)))
const activePageCount = computed(() => store.activeView
  ? store.viewMembers.filter((member) => !store.isCollabSourceId(store.pages.find((page) => page.id === member.id)?.storageSourceId)).length
  : store.pages.filter((page) => !page.deletedAt && !store.isCollabSourceId(page.storageSourceId)).length)
const pageSectionActions = computed(() => store.publicShare ? [] : [
  { id: 'select', label: '批量选择页面', text: '选择', textButton: true, pressed: store.pageSelectionMode },
  ...(store.activeView && store.canEditView(store.activeView.id)
    ? [{ id: 'add', label: '添加页面到当前视图', text: '添加', textButton: true }] : []),
  { id: 'reload', label: '同步并载入工作区', text: store.reloading ? '…' : '↻', disabled: store.reloading },
  ...(!store.activeView || store.canEditView(store.activeView.id)
    ? [{ id: 'new', label: store.activeView ? '新建页面并收入当前视图' : '新建顶层页面', text: '+' }] : []),
])
const sharedTree = computed(() => store.tree.filter((node) => store.isSharedSourceId(node.storageSourceId)))
const outgoingShares = computed(() => store.shareList
  .filter((share) => share.mine)
  .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.title.localeCompare(b.title, 'zh-CN')))
const sharedOwners = computed(() => Object.fromEntries(store.sharedSources.map((source) => [source.id, source.name.replace(/ 的分享$/, '')])))
const collapsedTeams = ref<string[]>([])
type SidebarSection = 'local' | 'pages' | 'teams' | 'outgoing' | 'shared'
const SECTION_STORAGE_KEY = 'tie.sidebar.collapsedSections'
function readCollapsedSections(): SidebarSection[] {
  try {
    const value = JSON.parse(localStorage.getItem(SECTION_STORAGE_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((item): item is SidebarSection => ['local', 'pages', 'teams', 'outgoing', 'shared'].includes(item)) : []
  } catch { return [] }
}
const collapsedSections = ref<SidebarSection[]>(readCollapsedSections())
function sectionCollapsed(section: SidebarSection) {
  return collapsedSections.value.includes(section)
}
function toggleSection(section: SidebarSection) {
  collapsedSections.value = sectionCollapsed(section)
    ? collapsedSections.value.filter((item) => item !== section)
    : [...collapsedSections.value, section]
  try { localStorage.setItem(SECTION_STORAGE_KEY, JSON.stringify(collapsedSections.value)) } catch { return }
}
const teamTrees = computed(() => teams.value.map((team) => {
  const sourceId = `backend:${team.id}`
  return {
    team,
    sourceId,
    nodes: store.tree.filter((node) => node.storageSourceId === sourceId),
    count: store.pages.filter((page) => !page.deletedAt && page.storageSourceId === sourceId).length,
    editable: store.canEditSource(sourceId),
  }
}))
function openOutgoingShare(pageId: string) {
  if (store.pages.some((page) => page.id === pageId && !page.deletedAt)) void store.openPage(pageId)
  sharePageId.value = pageId
}
function closeShareDialog() {
  sharePageId.value = null
  void store.refreshTeamPages()
}
function toggleTeam(sourceId: string) {
  collapsedTeams.value = collapsedTeams.value.includes(sourceId)
    ? collapsedTeams.value.filter((id) => id !== sourceId)
    : [...collapsedTeams.value, sourceId]
}
async function createTeamTopLevel(sourceId: string) {
  deleteError.value = ''
  try { if (store.activeView) await store.createPageInView(null, sourceId); else await store.createPage(null, sourceId) }
  catch (error) { deleteError.value = error instanceof Error ? error.message : '新建团队页面失败' }
}
async function copyTo(pageId: string, targetSourceId: string | null) {
  deleteError.value = ''
  try { await store.copyPageTree(pageId, targetSourceId) }
  catch (error) { deleteError.value = error instanceof Error ? error.message : '复制页面失败' }
}
const vFocus = { mounted: (el: HTMLElement) => el.focus() }
const collabForm = ref<'team' | 'join' | null>(null)
const collabFormText = ref('')
const collabFormBusy = ref(false)
const teamSectionActions = computed(() => [
  { id: 'join', label: '用邀请加入', text: '⤓', expanded: collabForm.value === 'join' },
  { id: 'team', label: '新建团队', text: '+', expanded: collabForm.value === 'team' },
])
function onTeamSectionAction(id: string) {
  if (id === 'join' || id === 'team') openCollabForm(id)
}
function openCollabForm(kind: 'team' | 'join') {
  if (!backend.connected) {
    emit('connect-backend')
    return
  }
  collabError.value = ''
  collabFormText.value = ''
  collabForm.value = collabForm.value === kind ? null : kind
}
async function submitCollabForm() {
  const text = collabFormText.value.trim()
  if (!text || collabFormBusy.value) return
  collabError.value = ''
  if (collabForm.value === 'join') {
    const token = parseInviteToken(text)
    if (!token) {
      collabError.value = '没有识别出邀请链接或邀请码'
      return
    }
    collabForm.value = null
    window.location.hash = `#/invite/${token}`
    return
  }
  collabFormBusy.value = true
  try {
    const team = await backendService.createTeam(backend.profile, text)
    collabForm.value = null
    await backend.refreshWorkspaces().catch(() => undefined)
    await store.refreshTeamPages()
    teamDialogId.value = team.id
  } catch (error) {
    collabError.value = error instanceof Error ? error.message : '创建团队失败'
  } finally {
    collabFormBusy.value = false
  }
}
async function answerInvite(invite: ReceivedInvite, accept: boolean) {
  collabError.value = ''
  try {
    if (!accept) {
      await backendService.declineInvite(backend.profile, invite.id)
      invites.value = invites.value.filter((item) => item.id !== invite.id)
      return
    }
    const result = await backendService.acceptInvite(backend.profile, invite.id)
    invites.value = invites.value.filter((item) => item.id !== invite.id)
    await backend.refreshWorkspaces().catch(() => undefined)
    await store.refreshTeamPages()
    if (result.kind === 'share' && result.rootPageId) await store.openSharedPage(result.workspaceId, result.rootPageId)
    else {
      const first = store.tree.find((node) => node.storageSourceId === `backend:${result.workspaceId}`)
      if (first) store.openPage(first.id)
    }
  } catch (error) {
    collabError.value = error instanceof Error ? error.message : '处理邀请失败'
  }
}
const menuViewId = ref<string | null>(null)
const menuStyle = ref<Record<string, string>>({})
const menuButton = ref<HTMLElement | null>(null)
const menuView = computed(() => store.views.find((view) => view.id === menuViewId.value) ?? null)
const viewDropTarget = ref<string | null>(null)
const anchorQuery = ref('')
const multipleViewSources = computed(() => new Set(store.views.map((view) => view.sourceId).filter(Boolean)).size > 1)
const menuAnchorCandidates = computed(() => {
  const anchors = new Set(menuView.value?.anchors ?? [])
  const text = anchorQuery.value.trim().toLocaleLowerCase()
  return store.pages.filter((page) => !page.deletedAt && !anchors.has(page.id)
    && (!menuView.value?.sourceId || pageBoundToSource(page, menuView.value.sourceId))
    && (!text || page.title.toLocaleLowerCase().includes(text)))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
})
function viewSourceName(view: { sourceId?: string }) {
  if (!multipleViewSources.value || !view.sourceId) return ''
  return store.allSources.find((source) => source.id === view.sourceId)?.name ?? ''
}
function pageTitle(id: string) {
  return store.pages.find((page) => page.id === id)?.title || '已删除的页面'
}
function positionViewMenu() {
  const button = menuButton.value
  if (!button) return
  const rect = button.getBoundingClientRect()
  const menuWidth = 196
  const pad = 8
  const left = Math.min(Math.max(pad, rect.right - menuWidth), window.innerWidth - menuWidth - pad)
  const spaceBelow = window.innerHeight - rect.bottom - pad
  const preferUp = spaceBelow < 240 && rect.top > spaceBelow
  menuStyle.value = preferUp
    ? { left: `${left}px`, bottom: `${window.innerHeight - rect.top + 4}px`, top: 'auto', maxHeight: `${Math.max(160, rect.top - pad * 2)}px` }
    : { left: `${left}px`, top: `${rect.bottom + 4}px`, bottom: 'auto', maxHeight: `${Math.max(160, spaceBelow)}px` }
}
function openViewMenu(viewId: string, event: MouseEvent) {
  const button = event.currentTarget
  if (!(button instanceof HTMLElement)) return
  if (menuViewId.value === viewId) {
    menuViewId.value = null
    return
  }
  menuButton.value = button
  anchorQuery.value = ''
  menuViewId.value = viewId
  void nextTick(() => positionViewMenu())
}
function closeViewMenu() { menuViewId.value = null }
function toggleViewsSection() {
  if (!store.viewsSectionCollapsed) closeViewMenu()
  store.toggleViewsSectionCollapsed()
}
function onViewMenuOutside(event: MouseEvent) {
  const target = event.target
  if (!menuViewId.value || !(target instanceof Node)) return
  if (menuButton.value?.contains(target) || document.querySelector('.view-action-menu')?.contains(target)) return
  closeViewMenu()
}
async function applyMenuView(next: ViewDefinition) {
  await store.saveViewChanges(next)
}
async function renameMenuView() {
  const view = menuView.value
  if (!view) return
  closeViewMenu()
  const title = window.prompt('视图名称', view.title)
  if (title === null || title.trim() === view.title) return
  try { await store.saveViewChanges(renamedView(view, title)) }
  catch (error) { window.alert(error instanceof Error ? error.message : '更新视图失败') }
}
async function deleteMenuView() {
  const view = menuView.value
  if (!view) return
  closeViewMenu()
  await store.deleteViewById(view.id)
}

async function dropIntoView(event: DragEvent, viewId: string) {
  viewDropTarget.value = null
  const pageId = event.dataTransfer?.getData('text/plain')
  if (!pageId) return
  const ids = store.selectedPageIds.includes(pageId) ? [...store.selectedPageIds] : [pageId]
  await store.addPagesToView(viewId, ids)
}
onMounted(() => {
  document.addEventListener('click', onViewMenuOutside)
  window.addEventListener('resize', positionViewMenu)
  window.addEventListener('scroll', positionViewMenu, true)
  window.addEventListener('focus', onWindowFocus)
  void loadCollaboration()
})
watch(() => backend.connected, () => { void loadCollaboration() })
onBeforeUnmount(() => {
  window.removeEventListener('focus', onWindowFocus)
  document.removeEventListener('click', onViewMenuOutside)
  window.removeEventListener('resize', positionViewMenu)
  window.removeEventListener('scroll', positionViewMenu, true)
})
const trashCount = computed(() => store.trashedPages.length)
const defaultSourceName = computed(() => store.allSources.find((source) => source.id === store.defaultStorageSourceId)?.name ?? '未设置')
const connectionLabel = computed(() => backend.connected ? '本地 + 服务器' : '本地')
const syncDetail = computed(() => {
  if (!backend.connected) return defaultSourceName.value
  if (store.backendSyncRunning) {
    const progress = store.backendSyncProgress
    if (!progress) return '正在同步…'
    if (progress.stage === 'connecting') return '连接服务器…'
    const labels = { pages: '校对文档', assets: '检查附件', files: '同步文件', reviews: '同步批注' }
    const unit = progress.stage === 'assets' || progress.stage === 'reviews' ? ' 页' : ''
    return `${labels[progress.stage]} ${progress.completed}/${progress.total}${unit}`
  }
  if (store.backendSyncMode === 'error') return '同步失败'
  if (store.syncConflictsCount) return `${store.syncConflictsCount} 个同步冲突`
  if (store.linkedIssues) return store.linkedIssues + ' 个副本待核对'
  if (store.viewSyncConflicts.length) return `${store.viewSyncConflicts.length} 个视图待核对`
  return defaultSourceName.value
})
const connectionTitle = computed(() => {
  const details = ['打开设置：工作区与服务器', `${connectionLabel.value} · ${syncDetail.value}`]
  if (!backend.connected) return details.join('\n')
  const progress = store.backendSyncProgress
  const source = progress && store.allSources.find((item) => item.id === progress.sourceId)
  if (source) details.push(`工作区：${source.name}`)
  if (store.backendSyncMode === 'error' && backend.error) details.push(backend.error)
  if (store.backendSyncLastCompletedAt) details.push(`最近同步：${new Date(store.backendSyncLastCompletedAt).toLocaleString()}`)
  return details.join('\n')
})

watch(() => [store.activePageId, store.treeRevealRequest], async () => {
  await nextTick()
  if (!store.activePageId) return
  sidebarRoot.value?.querySelector<HTMLElement>(`[data-page-tree-id="${CSS.escape(store.activePageId)}"]`)
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}, { flush: 'post', immediate: true })

watch(() => backend.connected, (connected) => {
  // Login and initialization load their own workspace list after the native session is committed.
  if (connected && !store.publicShare && !backend.loading && !backend.workspaces.length) {
    void backend.refreshWorkspaces().catch(() => { /* The connection panel reports unavailable services. */ })
  }
}, { immediate: true })

watch(() => backend.workspaces.map((workspace) => workspace.id).join('\n'), () => {
  if (backend.connected && store.initialized && !store.publicShare) void store.reloadWorkspace()
})

watch(() => store.backgroundStarted, (ready) => {
  if (ready && supportsAgentSkills.value && '__TAURI_INTERNALS__' in window) {
    void store.refreshSkills().catch((error) => { console.warn('技能列表加载失败', error) })
  }
}, { immediate: true })

async function createTopLevel() {
  if (store.activeView) await store.createPageInView()
  else await store.createPage(null, separateLocal.value ? regularSources.value.find(s => syncedIds.value.has(s.id))?.id : undefined)
}
async function onPageSectionAction(id: string) {
  switch (id) {
    case 'select':
      if (store.pageSelectionMode) store.clearPageSelection()
      else store.pageSelectionMode = true
      break
    case 'add':
      if (store.activeView) store.openViewPagePicker(store.activeView.id)
      break
    case 'reload': await reloadPages(); break
    case 'new': await createTopLevel(); break
  }
}
async function loadCollaboration() {
  if (!backend.connected || store.publicShare) {
    invites.value = []
    return
  }
  invites.value = await backendService.listReceivedInvites(backend.profile).catch(() => invites.value)
  if (store.initialized) void store.refreshTeamPages().catch(() => undefined)
}
function onWindowFocus() { void loadCollaboration() }
async function reloadPages() {
  if (store.reloading) return
  await store.syncRemoteSources()
}
async function createChild(parentId: string) { await store.createChildPage(parentId) }
async function duplicate(pageId: string) { await store.duplicatePage(pageId) }
async function rename(pageId: string) {
  const page = store.pages.find((item) => item.id === pageId)
  if (!page) return
  const title = window.prompt('页面标题', page.title)
  if (title === null || title.trim() === page.title) return
  await store.renamePage(pageId, title)
}
async function remove(pageId: string) {
  deleteError.value = ''
  try { await store.trashPage(pageId) }
  catch (error) { deleteError.value = error instanceof Error ? error.message : '删除页面失败，请重试' }
}
async function closeTemporaryWorkspace(sourceId: string) {
  deleteError.value = ''
  try { await store.removeStorageSource(sourceId) }
  catch (error) { deleteError.value = error instanceof Error ? error.message : '关闭临时工作区失败' }
}
async function move(pageId: string, parentId: string) { await store.movePage(pageId, parentId) }
async function reorder(pageId: string, targetId: string, position: 'before' | 'after') { await store.reorderPage(pageId, targetId, position) }
async function dropAtTopLevel(event: DragEvent) {
  if (store.activeView) return
  const pageId = event.dataTransfer?.getData('text/plain')
  topLevelDragOver.value = false
  if (pageId) await store.movePage(pageId, null)
}
async function renameWorkspace() {
  const name = window.prompt('工作区名称', store.workspace?.name ?? '我的知识库')
  if (name === null || name.trim() === store.workspace?.name) return
  await store.renameWorkspace(name)
}
</script>

<template>
  <aside ref="sidebarRoot" class="sidebar">
    <div v-if="!store.publicShare" class="workspace-heading">
      <AppIcon class="workspace-mark" :size="21" />
      <span>{{ store.workspace?.name ?? '加载中…' }}</span>
      <button v-if="!store.publicShare" class="ghost-button" title="重命名工作区" @click="renameWorkspace">✎</button>
      <button class="mobile-sidebar-close" aria-label="关闭侧边栏" @click="emit('close')">×</button>
    </div>

    <button v-if="!store.publicShare && (!store.activeView || store.canEditView(store.activeView.id))" class="new-page-button" @click="createTopLevel"><span>+</span> 新建页面</button>

    <nav v-if="!store.publicShare" class="quick-nav" aria-label="快捷导航">
      <button :class="{ selected: store.showingRecent }" @click="store.openRecent()"><span>◷</span> 最近打开</button>
      <button :class="{ selected: store.showingFavorites }" @click="store.openFavorites()"><span>☆</span> 收藏</button>
      <button :class="{ selected: store.showingSearch }" @click="store.openSearch()"><span>⌕</span> 搜索</button>
      <button :class="{ selected: store.showingTags }" @click="store.openTags()"><span>#</span> 维度与标签</button>
      <button :class="{ selected: store.showingGraph }" @click="store.openGraph()"><span>◌</span> 图谱</button>
      <button :class="{ selected: store.showingTrash }" @click="store.openTrash()"><span>⌫</span> 回收站<span v-if="trashCount" class="sidebar-trash-count">{{ trashCount }}</span></button>
    </nav>
    <p v-if="store.trashNotice" class="sidebar-trash-toast" role="status">
      {{ store.trashNotice }}
      <button type="button" @click="store.openTrash()">查看</button>
      <button type="button" class="ghost" @click="store.dismissTrashNotice()">×</button>
    </p>
    <div v-if="!store.publicShare" class="sidebar-section-title">
      <button
        type="button"
        class="skills-section-toggle"
        :aria-expanded="!store.viewsSectionCollapsed"
        :title="store.viewsSectionCollapsed ? '展开我的视图' : '收起我的视图'"
        @click="toggleViewsSection"
      >
        <span class="skills-section-chevron" aria-hidden="true">{{ store.viewsSectionCollapsed ? '▸' : '▾' }}</span>
        <span>我的视图</span>
        <small class="sidebar-page-count">{{ store.views.length }} 个</small>
      </button>
    </div>
    <div v-if="!store.publicShare && !store.viewsSectionCollapsed" class="view-list" role="list" aria-label="我的视图">
      <button v-if="store.views.length" type="button" class="view-row" :class="{ selected: !store.activeViewId }" @click="store.setActiveView(null)">
        <span>全部页面</span>
      </button>
      <div v-for="view in store.views" :key="view.id" class="view-row" :class="{ selected: view.id === store.activeViewId, open: menuViewId === view.id, 'view-drop-target': viewDropTarget === view.id }" role="listitem" @dragover.prevent.stop="viewDropTarget = view.id" @dragleave="viewDropTarget = null" @drop.prevent.stop="dropIntoView($event, view.id)">
        <button type="button" :title="viewSourceName(view) || view.title" @click="store.setActiveView(view.id)">
          <strong>{{ view.title }}</strong>
          <small v-if="viewSourceName(view)">{{ viewSourceName(view) }}</small>
        </button>
        <button v-if="store.canEditView(view.id)" type="button" class="view-more" aria-label="调整视图" aria-haspopup="menu" :aria-expanded="menuViewId === view.id" @click.stop="openViewMenu(view.id, $event)">⋯</button>
      </div>
      <p v-if="!store.views.length" class="view-empty">选择页面后创建视图，或在页面菜单中加入视图</p>
    </div>
    <Teleport to="body">
      <div v-if="menuView" class="tree-action-menu tree-action-menu-portal view-action-menu" role="menu" :style="menuStyle" @click.stop>
        <button type="button" @click="renameMenuView">✎ 重命名</button>
        <button type="button" @click="store.openViewPagePicker(menuView.id); closeViewMenu()">添加页面…</button>
        <details v-if="menuView.excludes.length || menuView.excludedPages?.length" class="view-menu-details">
          <summary>已排除的页面</summary>
          <button v-for="id in [...new Set([...menuView.excludes, ...(menuView.excludedPages || [])])]" :key="id" type="button" @click="store.restoreViewPages(menuView.id, [id])">恢复 {{ pageTitle(id) }}{{ menuView.excludes.includes(id) ? '及其子页' : '' }}</button>
        </details>
        <details class="view-menu-details">
          <summary>自动收入规则</summary>
          <button type="button" :class="{ active: menuView.includeSubtree }" @click="applyMenuView(withScope(menuView, { includeSubtree: !menuView.includeSubtree }))">{{ menuView.includeSubtree ? '✓ ' : '' }}包含子页面</button>
          <button type="button" :class="{ active: menuView.linkDepth > 0 }" @click="applyMenuView(withScope(menuView, { linkDepth: menuView.linkDepth > 0 ? 0 : 1 }))">{{ menuView.linkDepth > 0 ? '✓ ' : '' }}引用页面</button>
          <p class="tree-bind-empty">起点页面</p>
          <button v-for="id in menuView.anchors" :key="id" type="button" @click="applyMenuView(withoutAnchor(menuView, id))">移除起点 {{ pageTitle(id) }}</button>
          <input v-model="anchorQuery" type="search" placeholder="搜索要加入的起点" aria-label="搜索视图起点" />
          <div class="view-anchor-candidates"><button v-for="page in menuAnchorCandidates" :key="page.id" type="button" @click="applyMenuView(withAnchor(menuView, page.id))">+ {{ page.title || '无标题' }}</button></div>
        </details>
        <button type="button" class="danger" @click="deleteMenuView">× 删除视图</button>
      </div>
    </Teleport>
    <SidebarSectionHeader
      v-if="!store.publicShare"
      :label="workspaceLabel"
      :count="`${activePageCount - privateCount - extraCount} 页`"
      :expanded="!sectionCollapsed('pages')"
      :toggle-title="(sectionCollapsed('pages') ? '展开' : '收起') + workspaceLabel"
      :actions="pageSectionActions"
      @toggle="toggleSection('pages')"
      @action="onPageSectionAction"
    />
    <p v-if="deleteError" class="backend-error" role="alert">{{ deleteError }}</p>
    <p v-if="store.viewSyncConflicts.length" class="backend-error" role="alert">部分视图暂时未能对齐，下次同步会以本机定义为准自动推送。</p>
    <div v-if="store.pageSelectionMode" class="view-selection-actions" role="group" aria-label="所选页面操作">
      <span>已选 {{ store.selectedPageIds.length }} 页</span>
      <button type="button" :disabled="!store.selectedPageIds.length" @click="store.openViewPicker([...store.selectedPageIds])">加入视图</button>
      <button type="button" :disabled="!store.selectedPageIds.length" @click="store.createViewFromPages([...store.selectedPageIds])">创建视图</button>
      <button v-if="store.activeView && store.canEditView(store.activeView.id)" type="button" :disabled="!store.selectedPageIds.length" @click="store.excludePagesFromView([...store.selectedPageIds])">移出视图</button>
      <button type="button" @click="store.clearPageSelection()">取消</button>
    </div>
    <div class="page-tree" role="tree" aria-label="我的页面">
      <div
        v-if="!store.activeView && !store.publicShare"
        class="top-level-drop-zone"
        :class="{ visible: topLevelDragOver }"
        @dragenter.prevent="topLevelDragOver = true"
        @dragover.prevent
        @dragleave="topLevelDragOver = false"
        @drop.prevent="dropAtTopLevel"
      >拖到这里设为顶层页面</div>
      <PageTreeItem
        v-for="node in sectionCollapsed('pages') ? [] : permanentTree"
        :key="node.id"
        :node="node"
        :active-page-id="store.activePageId"
        :sources-by-id="sourcesById"
        @select="store.openPage($event)"
        @create="createChild"
        @duplicate="duplicate"
        @rename="rename"
        @remove="remove"
        @move="move"
        @reorder="reorder"
        @share="sharePageId = $event"
        @copy="copyTo"
      />
      <template v-if="!store.publicShare && privateSource && (!store.activeView || isPrivateSourceId(store.activeView.sourceId) || extraIds.has(store.activeView.sourceId ?? ''))">
        <SidebarSectionHeader
          label="本地工作区"
          :count="`${privateCount + extraCount} 页`"
          :expanded="!sectionCollapsed('local')"
          :toggle-title="sectionCollapsed('local') ? '展开本地工作区' : '收起本地工作区'"
          :actions="store.activeView ? [] : [{ id: 'new-local', label: '新建仅本机可见的页面', text: '+' }]"
          @toggle="toggleSection('local')"
          @action="createPrivatePage"
        />
        <template v-if="!sectionCollapsed('local')">
          <template v-for="folder in extraLocal" :key="folder.source.id">
            <p class="view-empty">{{ folder.source.name }} · {{ folderStates[folder.source.id] === 'git' ? '使用 Git' : folderStates[folder.source.id] === 'unbound' ? '未绑定服务器' : '待核对' }}</p>
            <PageTreeItem v-for="node in folder.nodes" :key="node.id" :node="node"
              :active-page-id="store.activePageId" :sources-by-id="sourcesById"
              @select="store.openPage($event)" @create="createChild" @duplicate="duplicate"
              @rename="rename" @remove="remove" @move="move" @reorder="reorder" @copy="copyTo" />
          </template>
          <p class="view-empty">{{ privateSource.name }} · 默认不同步</p>
          <PageTreeItem
            v-for="node in privateTree" :key="node.id" :node="node"
            :active-page-id="store.activePageId" :sources-by-id="sourcesById"
            @select="store.openPage($event)" @create="createChild" @duplicate="duplicate"
            @rename="rename" @remove="remove" @move="move" @reorder="reorder" @copy="copyTo"
          />
        </template>
      </template>
      <SidebarSectionHeader
        v-if="backend.connected && !store.publicShare"
        label="团队"
        :count="`${teamTrees.length} 个`"
        :expanded="!sectionCollapsed('teams')"
        :toggle-title="sectionCollapsed('teams') ? '展开团队' : '收起团队'"
        :actions="teamSectionActions"
        @toggle="toggleSection('teams')"
        @action="onTeamSectionAction"
      />
      <form v-if="collabForm" class="collab-form" @submit.prevent="submitCollabForm">
        <input
          v-model="collabFormText"
          v-focus
          :placeholder="collabForm === 'team' ? '新团队的名称' : '粘贴邀请链接、邀请码或分享码'"
          :aria-label="collabForm === 'team' ? '新团队的名称' : '邀请链接或邀请码'"
          :maxlength="collabForm === 'team' ? 80 : 300"
          @keydown.esc="collabForm = null"
        />
        <button type="submit" :disabled="!collabFormText.trim() || collabFormBusy">{{ collabForm === 'team' ? '创建' : '加入' }}</button>
        <button type="button" @click="collabForm = null">取消</button>
      </form>
      <p v-if="collabError" class="backend-error" role="alert">{{ collabError }}</p>
      <div v-if="invites.length" class="invite-inbox" role="list" aria-label="收到的邀请">
        <div v-for="invite in invites" :key="invite.id" class="invite-item" role="listitem">
          <p><strong>{{ invite.invitedBy }}</strong> 邀请你{{ invite.kind === 'team' ? '加入团队' : '协作页面' }}「{{ invite.name }}」<small>{{ roleLabel(invite.role) }}</small></p>
          <div>
            <button type="button" @click="answerInvite(invite, false)">拒绝</button>
            <button type="button" class="invite-accept" @click="answerInvite(invite, true)">接受</button>
          </div>
        </div>
      </div>
      <p v-if="!store.publicShare && backend.connected && !teamTrees.length && !sectionCollapsed('teams')" class="view-empty">点「+」新建团队，或用邀请加入别人的团队</p>
      <section v-for="item in sectionCollapsed('teams') ? [] : teamTrees" :key="item.sourceId" class="team-tree" :data-team-source-id="item.sourceId">
        <div class="sidebar-section-title team-tree-head">
          <button
            type="button"
            class="team-tree-toggle"
            :aria-expanded="!collapsedTeams.includes(item.sourceId)"
            :title="`${item.team.name}（${roleLabel(item.team.role)}）`"
            @click="toggleTeam(item.sourceId)"
          >{{ collapsedTeams.includes(item.sourceId) ? '▸' : '▾' }} {{ item.team.name }}</button>
          <small class="sidebar-page-count">{{ item.editable ? '' : `${roleLabel(item.team.role)} · ` }}{{ item.count }} 页</small>
          <div class="sidebar-section-actions">
            <button type="button" :title="`${item.team.name} 的成员与设置`" :aria-label="`${item.team.name} 的成员与设置`" @click="teamDialogId = item.team.id">⋯</button>
            <button v-if="item.editable && (!store.activeView || (store.activeView.sourceId === item.sourceId && store.canEditView(store.activeView.id)))" type="button" :title="`在 ${item.team.name} 新建页面`" :aria-label="`在 ${item.team.name} 新建页面`" @click="createTeamTopLevel(item.sourceId)">+</button>
          </div>
        </div>
        <template v-if="!collapsedTeams.includes(item.sourceId)">
          <PageTreeItem
            v-for="node in item.nodes"
            :key="node.id"
            :node="node"
            :active-page-id="store.activePageId"
            :sources-by-id="sourcesById"
            @select="store.openPage($event)"
            @create="createChild"
            @duplicate="duplicate"
            @rename="rename"
            @remove="remove"
            @move="move"
            @reorder="reorder"
            @copy="copyTo"
          />
          <p v-if="!item.nodes.length" class="view-empty">还没有页面</p>
        </template>
      </section>
      <section v-if="!store.publicShare && outgoingShares.length" aria-label="我分享的">
        <div class="sidebar-section-title">
          <button
            type="button"
            class="skills-section-toggle"
            :aria-expanded="!sectionCollapsed('outgoing')"
            :title="sectionCollapsed('outgoing') ? '展开我分享的' : '收起我分享的'"
            @click="toggleSection('outgoing')"
          >
            <span class="skills-section-chevron" aria-hidden="true">{{ sectionCollapsed('outgoing') ? '▸' : '▾' }}</span>
            <span>我分享的</span>
            <small class="sidebar-page-count">{{ outgoingShares.length }} 个</small>
          </button>
        </div>
        <div v-if="!sectionCollapsed('outgoing')" class="view-list" role="list">
          <div v-for="share in outgoingShares" :key="share.id" class="view-row" role="listitem">
            <button type="button" :title="`管理「${share.title || '无标题'}」的分享`" @click="openOutgoingShare(share.rootPageId)">
              <strong>{{ share.title || '无标题' }}</strong>
              <small v-if="share.memberCount">{{ share.memberCount }} 人已加入</small>
            </button>
          </div>
        </div>
      </section>
      <section v-if="sharedTree.length" class="shared-tree" aria-label="与我共享">
        <div class="sidebar-section-title">
          <button
            type="button"
            class="skills-section-toggle"
            :aria-expanded="!sectionCollapsed('shared')"
            :title="sectionCollapsed('shared') ? '展开与我共享' : '收起与我共享'"
            @click="toggleSection('shared')"
          >
            <span class="skills-section-chevron" aria-hidden="true">{{ sectionCollapsed('shared') ? '▸' : '▾' }}</span>
            <span>与我共享</span>
            <small class="sidebar-page-count">{{ sharedTree.length }} 个</small>
          </button>
        </div>
        <PageTreeItem
          v-for="node in sectionCollapsed('shared') ? [] : sharedTree"
          :key="node.id"
          :node="node"
          :active-page-id="store.activePageId"
          :sources-by-id="sourcesById"
          :subtitle="sharedOwners[node.storageSourceId]"
          @select="store.openPage($event)"
          @create="createChild"
          @duplicate="duplicate"
          @rename="rename"
          @remove="remove"
          @move="move"
          @reorder="reorder"
          @copy="copyTo"
        />
      </section>
      <section v-for="{ source, nodes } in temporaryWorkspaces" :key="source.id" :data-temporary-source-id="source.id">
        <div class="sidebar-section-title">
          <span :title="source.path">{{ source.name }}</span>
          <small>临时工作区</small>
          <div class="sidebar-section-actions">
            <button type="button" :aria-label="`关闭临时工作区 ${source.name}`" title="关闭临时工作区（保留原文件）" @click="closeTemporaryWorkspace(source.id)">×</button>
          </div>
        </div>
        <PageTreeItem
          v-for="node in nodes"
          :key="node.id"
          :node="node"
          :active-page-id="store.activePageId"
          :sources-by-id="sourcesById"
          @select="store.openPage($event)"
          @rename="rename"
          @remove="closeTemporaryWorkspace(source.id)"
        />
      </section>
    </div>
    <ShareDialog v-if="sharePageId" :page-id="sharePageId" @close="closeShareDialog" @connect="emit('connect-backend')" />
    <TeamDialog v-if="teamDialogId" :workspace-id="teamDialogId" @close="teamDialogId = null" />

    <div v-if="supportsAgentSkills" class="sidebar-section-title skills-section-title">
      <button
        type="button"
        class="skills-section-toggle"
        :aria-expanded="!store.skillsSectionCollapsed"
        :title="store.skillsSectionCollapsed ? '展开 Agent Skills' : '收起 Agent Skills'"
        @click="store.toggleSkillsSectionCollapsed()"
      >
        <span class="skills-section-chevron" aria-hidden="true">{{ store.skillsSectionCollapsed ? '▸' : '▾' }}</span>
        <span>Agent Skills</span>
        <small class="sidebar-page-count">{{ store.skillConnections.length }}</small>
      </button>
      <button type="button" title="扫描并接入" @click="store.openSkillManager()">+</button>
    </div>
    <div
      v-if="supportsAgentSkills"
      v-show="!store.skillsSectionCollapsed"
      class="page-tree skills-tree"
      role="list"
      aria-label="Agent Skills"
    >
      <button
        v-for="skill in store.skillConnections"
        :key="skill.id"
        type="button"
        class="skills-tree-item"
        :class="{ selected: store.showingSkills && !store.showingSkillManager && store.activeSkillId === skill.id }"
        :title="skill.skillPath"
        @click="store.openSkills(skill.id)"
      >
        <strong>{{ skill.name }}</strong>
      </button>
      <button
        type="button"
        class="skills-tree-empty"
        @click="store.openSkillManager()"
      >
        {{ store.skillsLoading ? '载入中…' : '接入 Skill…' }}
      </button>
    </div>

    <button v-if="!store.publicShare" class="sidebar-storage-trigger" type="button" :title="connectionTitle" @click="emit('open-storage-settings')">
      <span>⚙ 设置<span v-if="store.syncConflictsCount > 0" class="sidebar-sync-conflicts">{{ store.syncConflictsCount }}</span></span>
      <small>{{ connectionLabel }} · {{ syncDetail }}</small>
    </button>
    <KnowledgePublication v-if="!store.publicShare && store.publicationPage" :page="store.publicationPage" @close="store.publicationPage = null" />
  </aside>
</template>

<style scoped>
.sidebar-section-title.team-tree-head { flex-wrap: nowrap; margin-top: 0; padding-top: 2px; padding-left: 14px; }
.team-tree-head .sidebar-page-count { flex: none; min-width: 46px; text-align: right; white-space: nowrap; }
.collab-form { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; margin: 2px 8px 6px 14px; }
.collab-form input { flex: 1 1 100%; min-width: 0; padding: 3px 6px; border: 1px solid var(--border-strong); border-radius: 6px; background: var(--bg-main); color: var(--text); font: inherit; font-size: 12px; }
.collab-form button { flex: none; padding: 2px 6px; border: 1px solid var(--border-strong); border-radius: 6px; background: var(--bg-muted); color: var(--text); font: inherit; font-size: 12px; cursor: pointer; }
.collab-form button:disabled { opacity: .5; cursor: default; }
.sidebar-section-title.team-tree-head { position: relative; }
.team-tree-head .sidebar-section-actions { position: absolute; top: 50%; right: 0; visibility: hidden; transform: translateY(-50%); }
.team-tree-head:hover .sidebar-section-actions, .team-tree-head:focus-within .sidebar-section-actions { visibility: visible; }
.team-tree-head:hover .sidebar-page-count, .team-tree-head:focus-within .sidebar-page-count { visibility: hidden; }
.invite-inbox { display: grid; gap: 6px; margin: 4px 10px 8px; }
.invite-item { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-elevated); font-size: 12px; }
.invite-item p { margin: 0 0 6px; line-height: 1.5; color: var(--text-secondary); }
.invite-item small { margin-left: 4px; color: var(--text-tertiary); }
.invite-item div { display: flex; justify-content: flex-end; gap: 6px; }
.invite-item button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 2px 10px; background: var(--bg-muted); color: var(--text); font: inherit; cursor: pointer; }
.invite-item .invite-accept { background: var(--accent-soft); }
.team-tree-toggle { flex: 1; min-width: 0; overflow: hidden; border: 0; padding: 0; color: var(--text-primary); background: transparent; font: inherit; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.view-list { flex: 0 1 auto; max-height: 168px; margin: 0 6px; overflow: auto; overscroll-behavior: contain; }
.view-row { display: flex; align-items: center; width: 100%; border: 0; border-radius: 6px; padding: 0; color: var(--text-secondary); background: transparent; text-align: left; }
button.view-row { padding: 6px 8px; font-size: 12px; }
button.view-row span { display: block; overflow: hidden; font-weight: 560; text-overflow: ellipsis; white-space: nowrap; }
.view-row > button:first-child { flex: 1; min-width: 0; border: 0; border-radius: 6px; padding: 6px 8px; color: inherit; background: transparent; text-align: left; font-size: 12px; }
.view-row > button:first-child strong,
.view-row > button:first-child span { display: block; overflow: hidden; font-weight: 560; text-overflow: ellipsis; white-space: nowrap; }
.view-row small { display: block; overflow: hidden; color: var(--text-faint); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.view-row:hover { background: var(--bg-hover); }
.view-row.selected { color: var(--text); background: var(--bg-selected); }
.view-more { flex: none; width: 22px; height: 22px; margin-right: 4px; border: 0; border-radius: 4px; padding: 0; color: var(--text-subtle); background: transparent; opacity: 0; }
.view-row:hover .view-more,
.view-row.selected .view-more,
.view-row.open .view-more,
.view-row:focus-within .view-more { opacity: 1; }
.view-more:hover { color: var(--text); background: var(--bg-hover); }
.view-empty { margin: 0; padding: 6px 8px 8px; color: var(--text-faint); font-size: 11px; line-height: 1.45; }
.view-drop-target { outline: 1px dashed var(--accent); background: var(--bg-selected); }
.view-selection-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: 7px 10px; border-block: 1px solid var(--border); font-size: 11px; }
.view-selection-actions > span { width: 100%; color: var(--text-muted); }
.view-selection-actions button { border: 1px solid var(--border-strong); border-radius: 4px; padding: 3px 6px; background: var(--bg-elevated); color: var(--text); font: inherit; cursor: pointer; }
.view-selection-actions button:disabled { opacity: .4; cursor: default; }
.view-menu-details { font-size: 11px; color: var(--text-muted); }
.view-menu-details summary { padding: 7px; cursor: pointer; }
.view-menu-details button { display: block; width: 100%; overflow: hidden; text-overflow: ellipsis; }
.view-menu-details input { width: 100%; box-sizing: border-box; margin: 5px 0; border: 1px solid var(--border-strong); border-radius: 4px; padding: 6px; background: var(--bg-elevated); color: var(--text); font: inherit; }
.view-anchor-candidates { max-height: 160px; overflow: auto; }
</style>
