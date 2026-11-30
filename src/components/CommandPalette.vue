<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useWorkspaceStore } from '@/stores/workspace'
import { highlightParts } from '@/services/search'
import { pageBoundToSource } from '@/services/page-sources'

const store = useWorkspaceStore()
const isDesktop = '__TAURI_INTERNALS__' in window
const input = ref<HTMLInputElement | null>(null)
const selectedIndex = ref(0)
const query = computed(() => store.commandQuery.trim().toLocaleLowerCase())
const pageHits = computed(() => query.value
  ? store.searchPagesByTitle(store.commandQuery, 8)
  : store.pages.filter((page) => !page.deletedAt && store.pageInActiveView(page.id)).slice(0, 8).map((page) => ({ page, titleHighlights: [] as [number, number][] })))
const pages = computed(() => pageHits.value.map((hit) => hit.page))
const canCreateInView = computed(() => !store.activeView || store.canEditView(store.activeView.id))
const canCreateChild = computed(() => Boolean(store.activePage && store.canEditPage(store.activePage.id)
  && (!store.activeView?.sourceId || pageBoundToSource(store.activePage, store.activeView.sourceId))))
interface PaletteAction {
  id: string
  label: string
  hint: string
  run: () => void | Promise<unknown>
  requiresPage?: boolean
  requiresDesktop?: boolean
  requiresViewWrite?: boolean
  requiresChildPermission?: boolean
}
function emitWorkspaceCommand(name: string) { window.dispatchEvent(new Event(name)) }
const viewActions = computed(() => {
  const items: PaletteAction[] = []
  if (store.activeViewId) items.push({ id: 'view-all', label: '显示全部页面', hint: '退出当前视图', run: () => { store.setActiveView(null) } })
  for (const view of store.views) {
    if (view.id === store.activeViewId) continue
    items.push({ id: `view-${view.id}`, label: `切换到视图「${view.title}」`, hint: '只看这个视图里的页面', run: () => { store.setActiveView(view.id) } })
  }
  return items.filter((item) => query.value && `${item.label} ${item.hint}`.toLocaleLowerCase().includes(query.value))
})
const actions = computed(() => {
  const items: PaletteAction[] = [
  ...viewActions.value,
  { id: 'new', label: '新建页面', hint: store.activeView ? '在视图所属工作区创建并收入当前视图' : '在当前工作区创建顶层页面', requiresViewWrite: true, run: async () => { if (store.activeView) await store.createPageInView(null); else await store.createPage(null) } },
  { id: 'open-files', label: '从文件打开', hint: '打开本地 Markdown；必要时自动创建工作区', requiresDesktop: true, run: async () => { await store.openFromFiles() } },
  { id: 'new-child', label: '新建子页面', hint: store.activeView ? '在原页面下创建并收入当前视图' : '在当前页面下创建子页面', requiresPage: true, requiresViewWrite: true, requiresChildPermission: true, run: async () => { if (store.activePage) { if (store.activeView) await store.createPageInView(store.activePage.id); else await store.createChildPage(store.activePage.id) } } },
  ...(store.activeView
    ? [{ id: 'locate-original', label: '定位原页面', hint: '退出视图，在原目录操作页面', requiresPage: true, run: async () => { if (store.activePage) await store.locatePageInWorkspace(store.activePage.id) } }]
    : [{ id: 'duplicate', label: '复制当前页面', hint: '复制内容、标签和所在页面层级', requiresPage: true, run: async () => { if (store.activePage) await store.duplicatePage(store.activePage.id) } }]),
  { id: 'favorite', label: store.activePage && store.favoritePageIds.includes(store.activePage.id) ? '取消收藏当前页面' : '收藏当前页面', hint: '将页面加入或移出收藏', requiresPage: true, run: () => { if (store.activePage) store.toggleFavorite(store.activePage.id) } },
  { id: 'find', label: '页面内查找', hint: '在当前页面查找或替换内容', requiresPage: true, run: () => emitWorkspaceCommand('tie:find-in-page') },
  { id: 'source', label: '切换源码模式', hint: '在富文本和 Markdown 源码间切换', requiresPage: true, run: () => emitWorkspaceCommand('tie:toggle-source-mode') },
  { id: 'history', label: '页面历史', hint: '预览或恢复当前页面版本', requiresPage: true, run: () => emitWorkspaceCommand('tie:open-page-history') },
  { id: 'refresh', label: '刷新当前页面', hint: '从工作区重新读取，丢弃未保存修改', requiresPage: true, run: () => emitWorkspaceCommand('tie:refresh-page') },
  { id: 'focus', label: '切换专注模式', hint: '隐藏或恢复左右侧栏', run: () => emitWorkspaceCommand('tie:toggle-focus-mode') },
  { id: 'search', label: '全局搜索', hint: '搜索标题、标签和正文', run: () => store.openSearch() },
  { id: 'tags', label: '标签', hint: '浏览工作区标签', run: () => store.openTags() },
  { id: 'recent', label: '最近打开', hint: '查看最近访问的页面', run: () => store.openRecent() },
  { id: 'favorites', label: '收藏页面', hint: '查看已收藏的页面', run: () => store.openFavorites() },
  { id: 'graph', label: '知识图谱', hint: '浏览全工作区关系网络', run: () => store.openGraph() },
  ]
  return items.filter((item) => (!item.requiresPage || store.activePage) && (!item.requiresDesktop || isDesktop)
  && (!item.requiresViewWrite || canCreateInView.value) && (!item.requiresChildPermission || canCreateChild.value)
  && (!query.value || `${item.label} ${item.hint}`.toLocaleLowerCase().includes(query.value)))
})
const total = computed(() => pages.value.length + actions.value.length)

function sourceLabel(sourceId: string) {
  const source = store.allSources.find((item) => item.id === sourceId)
  return source?.name || '未知工作区'
}
async function select(index: number) {
  const page = pages.value[index]
  if (page) {
    if (query.value) store.recordSearchOpen('', page.id)
    store.openPage(page.id)
  }
  else await actions.value[index - pages.value.length]?.run()
  store.closeCommandPalette()
}
function onKeydown(event: KeyboardEvent) {
  if (!total.value && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) { event.preventDefault(); return }
  if (event.key === 'ArrowDown') { event.preventDefault(); selectedIndex.value = (selectedIndex.value + 1) % total.value }
  else if (event.key === 'ArrowUp') { event.preventDefault(); selectedIndex.value = (selectedIndex.value - 1 + total.value) % total.value }
  else if (event.key === 'Enter') { event.preventDefault(); void select(selectedIndex.value) }
  else if (event.key === 'Escape') { event.preventDefault(); store.closeCommandPalette() }
}
function updateQuery() { selectedIndex.value = 0 }
onMounted(() => void nextTick(() => input.value?.focus()))
</script>

<template>
  <div class="command-palette-backdrop" @mousedown.self="store.closeCommandPalette()">
    <section class="command-palette" role="dialog" aria-modal="true" aria-label="命令面板">
      <input ref="input" v-model="store.commandQuery" placeholder="搜索页面或命令…" @input="updateQuery" @keydown="onKeydown" />
      <div v-if="pages.length" class="command-group"><p>页面</p><button v-for="({ page, titleHighlights }, index) in pageHits" :key="page.id" :class="{ selected: selectedIndex === index }" @click="select(index)"><span>▱</span><strong><template v-for="(part, partIndex) in highlightParts(page.title, titleHighlights)" :key="partIndex"><mark v-if="part.mark">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></strong><small>{{ sourceLabel(page.storageSourceId) }}</small></button></div>
      <div v-if="actions.length" class="command-group"><p>操作</p><button v-for="(action, index) in actions" :key="action.id" :class="{ selected: selectedIndex === pages.length + index }" @click="select(pages.length + index)"><span>⌘</span><strong>{{ action.label }}</strong><small>{{ action.hint }}</small></button></div>
      <p v-if="!total" class="command-empty">没有匹配的页面或命令。</p>
      <footer><span>↑↓ 选择</span><span>Enter 执行</span><span>Esc 关闭</span></footer>
    </section>
  </div>
</template>

<style scoped>
.command-group mark { border-radius: 2px; padding: 0 1px; color: var(--accent-strong); background: var(--accent-soft); }
</style>
