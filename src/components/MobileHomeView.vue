<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { useOnline } from '@vueuse/core'
import AppIcon from '@/components/AppIcon.vue'
import PageTreeItem from '@/components/PageTreeItem.vue'
import SidebarSectionHeader from '@/components/SidebarSectionHeader.vue'
import { pageTreeDragKey } from '@/composables/pageTreeDrag'
import { mobilePageSwipeKey } from '@/composables/mobilePageSwipe'
import { usePageTreePointerDrag } from '@/composables/usePageTreePointerDrag'
import { useWorkspaceStore } from '@/stores/workspace'
import { useBackendStore } from '@/stores/backend'

const store = useWorkspaceStore()
const backend = useBackendStore()
const online = useOnline()
const emit = defineEmits<{ 'open-settings': [] }>()

const creating = ref(false)
const createError = ref('')
const refreshError = ref('')
const lastRefreshedAt = ref<string | null>(null)
const treeRoot = ref<HTMLElement | null>(null)
const openSwipePageId = ref<string | null>(null)
const reordering = ref(false)
const renamePageId = ref<string | null>(null)
const renameDraft = ref('')

function onMobileBack(event: Event) {
  const detail = (event as CustomEvent<{ handled?: boolean }>).detail
  if (!detail || detail.handled) return
  if (renamePageId.value) {
    renamePageId.value = null
    detail.handled = true
    return
  }
  if (openSwipePageId.value) {
    openSwipePageId.value = null
    detail.handled = true
    return
  }
  if (reordering.value) {
    reordering.value = false
    detail.handled = true
    return
  }
  if (store.pageSelectionMode) {
    store.clearPageSelection()
    detail.handled = true
  }
}

onMounted(() => {
  window.addEventListener('tie:mobile-back', onMobileBack)
})
onBeforeUnmount(() => {
  window.removeEventListener('tie:mobile-back', onMobileBack)
})

const activePageCount = computed(() => store.activeView ? store.viewMembers.length : store.pages.filter((page) => !page.deletedAt).length)
const canEditActiveView = computed(() => !store.activeView || store.canEditView(store.activeView.id))
const canCollectSelection = computed(() => canEditActiveView.value && store.selectedPageIds.every((id) => {
  const page = store.pages.find((item) => item.id === id)
  return page && store.canEditSource(page.storageSourceId)
}))
const sourcesById = computed(() => Object.fromEntries(store.allSources.map((source) => [source.id, source])))
const sourceStatuses = computed(() => store.allSources.filter((source) => !source.temporary).map((source) => store.sourceRuntimeStatus(source.id)))
const refreshing = computed(() => store.reloading || store.backendSyncRunning || backend.syncing)
watch(() => [backend.error, store.backendSyncLastCompletedAt], ([error, at], [previousError, previousAt]) => {
  if ((!error && previousError) || (at && at !== previousAt)) refreshError.value = ''
})
const syncStatus = computed(() => {
  if (refreshError.value) return { state: 'error', label: '刷新失败', detail: refreshError.value }
  const conflicts = store.syncConflictsCount + store.viewSyncConflicts.length
  if (conflicts) return { state: 'conflict', label: `${conflicts} 项需处理`, detail: '多为保护状态不一致，正文冲突会自动保留较新的一份' }
  if (refreshing.value || sourceStatuses.value.some((status) => status.state === 'syncing' || status.state === 'loading')) {
    const progress = store.backendSyncProgress
    const stages = { connecting: '连接服务器', pages: '校对文档', assets: '检查附件', files: '同步文件', reviews: '同步批注' }
    const detail = progress
      ? progress.stage === 'connecting' ? stages.connecting : `${stages[progress.stage]} ${progress.completed}/${progress.total}`
      : backend.connected ? '正在与服务器对齐' : '正在读取工作区'
    return { state: 'syncing', label: store.reloading ? '刷新中' : '同步中', detail }
  }
  const pending = Math.max(store.pendingSyncCount,
    backend.connected ? store.pages.filter((page) => store.pageBackendSync(page.id) === 'pending').length : 0)
  if (backend.connected && !online.value) return { state: 'offline', label: '离线', detail: pending ? `${pending} 项待同步，联网后自动重试` : '联网后自动同步' }
  const failed = sourceStatuses.value.find((status) => status.state === 'error' || status.state === 'offline')
  if (failed || (backend.connected && (store.backendSyncMode === 'error' || backend.error))) {
    return { state: failed?.state === 'offline' ? 'offline' : 'error', label: failed?.state === 'offline' ? '连接不可用' : '同步失败', detail: failed?.lastError || backend.error || '请检查连接后重试' }
  }
  if (store.pendingSyncCount) return { state: 'error', label: '保存待重试', detail: `${store.pendingSyncCount} 项更改尚未写入工作区，可刷新重试` }
  if (pending) return { state: 'pending', label: `${pending} 项待同步`, detail: backend.connected ? '本地已保存，等待同步到服务器' : '本地已保存，连接服务器后继续' }
  if (!backend.connected) return { state: 'local', label: '本地', detail: lastRefreshedAt.value ? `已刷新 ${new Date(lastRefreshedAt.value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '保存在本机' }
  if (store.backendSyncMode !== 'synced') return { state: 'pending', label: '等待同步', detail: '本地 + 服务器' }
  const at = store.backendSyncLastCompletedAt
  return { state: 'synced', label: '已同步', detail: at ? `本地 + 服务器 · ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '本地 + 服务器' }
})
const sectionActions = computed(() => reordering.value ? [
  { id: 'finish-reorder', label: '完成调整', text: '完成调整', textButton: true },
] : [
  ...(store.activeView && canEditActiveView.value ? [{ id: 'add', label: '加入已有页面', text: '加入', textButton: true }] : []),
  { id: 'select', label: '选择多个页面', text: store.pageSelectionMode ? '完成' : '选择', pressed: store.pageSelectionMode, textButton: true },
  ...(canEditActiveView.value ? [
    { id: 'encrypted', label: '新建加密页面', text: '🔒' },
    { id: 'create', label: store.activeView ? '新建页面并收入视图' : '新建页面', text: creating.value ? '…' : '＋', disabled: creating.value },
  ] : []),
])

provide(mobilePageSwipeKey, {
  openPageId: openSwipePageId,
  setOpen: (pageId) => { openSwipePageId.value = pageId },
})

const {
  draggingPageId,
  dropTargetId,
  dropPosition,
  topLevelDragOver,
  startPointerDrag,
  finishDrag,
} = usePageTreePointerDrag(treeRoot, {
  onMove(pageId, targetId, position) {
    if (!reordering.value || store.activeView || store.pageSelectionMode) return
    if (position === 'inside') {
      void store.movePage(pageId, targetId)
      return
    }
    void store.reorderPage(pageId, targetId, position)
  },
  onMoveTopLevel(pageId) {
    if (!reordering.value || store.activeView || store.pageSelectionMode) return
    void store.movePage(pageId, null)
  },
})

watch(() => [store.workspace?.id, store.activeView?.id, store.pageSelectionMode], () => {
  reordering.value = false
})

watch(reordering, (enabled) => {
  if (enabled) openSwipePageId.value = null
  else finishDrag()
}, { flush: 'sync' })

provide(pageTreeDragKey, {
  enabled: reordering,
  draggingPageId,
  dropTargetId,
  dropPosition,
  startPointerDrag,
})

async function createPage() {
  if (creating.value) return
  creating.value = true
  createError.value = ''
  try {
    if (store.activeView) await store.createPageInView(null)
    else await store.createPage(null)
  } catch (error) {
    createError.value = error instanceof Error ? error.message : '无法创建页面'
  } finally {
    creating.value = false
  }
}

async function reloadPages() {
  if (refreshing.value) return
  refreshError.value = ''
  try {
    if (!await store.syncRemoteSources()) throw new Error('未能刷新工作区，请重试')
    lastRefreshedAt.value = new Date().toISOString()
  } catch (error) {
    refreshError.value = error instanceof Error ? error.message : String(error)
  }
}

async function move(pageId: string, parentId: string) {
  await store.movePage(pageId, parentId)
}

async function reorder(pageId: string, targetId: string, position: 'before' | 'after') {
  await store.reorderPage(pageId, targetId, position)
}

async function createChild(parentId: string) {
  await store.createChildPage(parentId)
}

async function duplicate(pageId: string) {
  await store.duplicatePage(pageId)
}

function openRename(pageId: string) {
  const page = store.pages.find((item) => item.id === pageId)
  if (!page) return
  renamePageId.value = pageId
  renameDraft.value = page.title
}

async function confirmRename() {
  const pageId = renamePageId.value
  if (!pageId) return
  const title = renameDraft.value.trim()
  if (!title) return
  const page = store.pages.find((item) => item.id === pageId)
  if (!page || title === page.title) {
    renamePageId.value = null
    return
  }
  await store.renamePage(pageId, title)
  renamePageId.value = null
}

async function remove(pageId: string) {
  if (store.activeView) {
    await store.excludePagesFromView([pageId])
    return
  }
  if (store.pages.filter((page) => !page.deletedAt).length <= 1) return
  await store.trashPage(pageId)
}

function toggleSelection() {
  if (store.pageSelectionMode) store.clearPageSelection()
  else store.pageSelectionMode = true
}

function runSectionAction(id: string) {
  if (id === 'finish-reorder') reordering.value = false
  else if (id === 'add' && store.activeView) store.openViewPagePicker(store.activeView.id)
  else if (id === 'select') toggleSelection()
  else if (id === 'encrypted') store.openEncryptedPage()
  else if (id === 'create') void createPage()
}

function openSettings() {
  reordering.value = false
  emit('open-settings')
}

</script>

<template>
  <div class="mobile-home">
    <div class="mobile-home-top">
    <header class="mobile-home-header">
      <div class="mobile-home-brand">
        <AppIcon class="mobile-home-mark" :size="28" />
        <div class="mobile-home-brand-text">
          <strong>{{ store.activeView?.title ?? store.workspace?.name ?? '我的知识库' }}</strong>
          <small>{{ activePageCount }} 个页面</small>
        </div>
      </div>
      <div class="mobile-home-header-actions">
        <button type="button" class="mobile-home-icon-btn" title="搜索" aria-label="搜索" @click="store.openSearch()">⌕</button>
        <button type="button" class="mobile-home-icon-btn" title="设置" aria-label="设置" @click="openSettings">⚙</button>
      </div>
    </header>

    <div class="mobile-sync-status" :class="`is-${syncStatus.state}`" role="status" aria-label="同步状态">
      <div class="mobile-sync-info">
        <strong><span class="mobile-sync-dot" aria-hidden="true"></span>{{ syncStatus.label }}</strong>
        <small>{{ syncStatus.detail }}</small>
      </div>
      <button type="button" aria-label="刷新" :disabled="refreshing" @click="reloadPages">{{ refreshing ? '刷新中…' : '刷新' }}</button>
    </div>

    <nav class="mobile-home-nav" aria-label="快捷入口">
      <button v-if="store.activeView" type="button" @click="store.setActiveView(null)">全部页面</button>
      <button type="button" @click="store.openRecent()">最近</button>
      <button type="button" @click="store.openFavorites()">收藏</button>
      <button type="button" @click="store.openTags()">标签</button>
      <button type="button" @click="store.openTrash()">回收站</button>
    </nav>

    <SidebarSectionHeader class="mobile-home-section-head" :label="store.activeView ? '视图页面' : '页面树'" count="" :expanded="true" toggle-title="" static-title :actions="sectionActions" @action="runSectionAction" />

    <div v-if="store.pageSelectionMode" class="mobile-view-selection" aria-label="已选页面操作">
      <span>已选 {{ store.selectedPageIds.length }} 页</span>
      <button type="button" :disabled="!store.selectedPageIds.length || !canCollectSelection" @click="store.openViewPicker([...store.selectedPageIds])">加入视图</button>
      <button type="button" :disabled="!store.selectedPageIds.length || !canCollectSelection" @click="store.createViewFromPages([...store.selectedPageIds])">创建视图</button>
      <button v-if="store.activeView && canEditActiveView" type="button" :disabled="!store.selectedPageIds.length" @click="store.excludePagesFromView([...store.selectedPageIds])">移出视图</button>
      <button type="button" @click="store.clearPageSelection()">取消</button>
    </div>
    <p v-else class="mobile-home-tree-hint">{{ reordering ? '拖动 ◇ 调整层级，结束后点击“完成调整”' : store.activeView ? (canEditActiveView ? '左滑可移出视图，原页面仍保留' : '只读视图；左滑可定位原页面') : '左滑页面可编辑' }}</p>

    <p v-if="createError" class="mobile-home-error" role="alert">
      {{ createError }}
      <button v-if="createError.includes('工作区')" type="button" class="mobile-home-error-action" @click="openSettings">去设置添加</button>
    </p>
    </div>

    <div class="mobile-home-scroll">
    <div
      ref="treeRoot"
      class="mobile-home-list page-tree mobile-page-tree"
      role="tree"
      aria-label="页面树"
    >
      <div
        v-if="reordering && !store.activeView && !store.pageSelectionMode"
        class="top-level-drop-zone mobile-top-level-drop-zone visible"
        :class="{ 'drag-over': topLevelDragOver }"
      >拖到这里设为顶层页面</div>
      <PageTreeItem
        v-for="node in store.tree"
        :key="node.id"
        :node="node"
        :active-page-id="store.activePageId"
        :sources-by-id="sourcesById"
        touch-reorder
        compact
        @select="store.openPage($event)"
        @create="createChild"
        @duplicate="duplicate"
        @rename="openRename"
        @remove="remove"
        @move="move"
        @reorder="reorder"
      />
      <p v-if="!store.tree.length" class="mobile-home-empty">
        <template v-if="store.activeView">视图里还没有页面。<template v-if="canEditActiveView"><button type="button" @click="store.openViewPagePicker(store.activeView.id)">加入已有页面</button>，或点 ＋ 新建。</template></template>
        <template v-else>还没有页面。点右下角 ＋ 新建，或先在设置里添加工作区。</template>
      </p>
    </div>
    </div>

    <button v-if="!reordering && !store.pageSelectionMode && canEditActiveView" type="button" class="mobile-home-fab" :aria-label="store.activeView ? '新建页面并收入视图' : '新建页面'" :disabled="creating" @click="createPage">{{ creating ? '…' : '＋' }}</button>

    <div v-if="renamePageId" class="mobile-sheet-backdrop" @click="renamePageId = null">
      <section class="mobile-sheet" role="dialog" aria-modal="true" aria-label="重命名页面" @click.stop>
        <header class="mobile-sheet-header">
          <strong>重命名页面</strong>
          <button type="button" aria-label="关闭" @click="renamePageId = null">×</button>
        </header>
        <input
          v-model="renameDraft"
          class="mobile-sheet-input"
          type="text"
          aria-label="页面标题"
          @keydown.enter.prevent="confirmRename"
        />
        <footer class="mobile-sheet-footer">
          <button type="button" @click="renamePageId = null">取消</button>
          <button type="button" class="primary" @click="confirmRename">保存</button>
        </footer>
      </section>
    </div>
  </div>
</template>

<style scoped>
.mobile-top-level-drop-zone.visible { border-color: var(--border); color: var(--text-secondary); background: var(--bg-muted); }
.mobile-top-level-drop-zone.drag-over { border-color: var(--accent); color: var(--text); background: var(--accent-soft); }
.mobile-view-selection { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 0 16px 8px; color: var(--text-secondary); font-size: 13px; }
.mobile-view-selection span { margin-right: auto; }
.mobile-view-selection button, .mobile-home-empty button { border: 1px solid var(--border); border-radius: 5px; padding: 5px 8px; color: var(--text); background: var(--bg-muted); font: inherit; }
.mobile-view-selection button:disabled { opacity: .45; }
</style>
