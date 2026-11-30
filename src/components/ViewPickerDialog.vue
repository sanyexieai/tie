<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { resolveView } from '@/services/views'
import { pageBoundToSource } from '@/services/page-sources'
import { useWorkspaceStore } from '@/stores/workspace'

const store = useWorkspaceStore()
const query = ref('')
const searchInput = ref<HTMLInputElement | null>(null)
const picked = ref<string[]>([])
const busy = ref(false)
const previousFocus = document.activeElement
const target = computed(() => store.views.find((view) => view.id === store.viewPickerTargetId))
const choosingPages = computed(() => Boolean(store.viewPickerTargetId))
const sourceNames = computed(() => Object.fromEntries(store.allSources.map((source) => [source.id, source.name])))
const targetMembers = computed(() => new Set(target.value ? resolveView(
  store.pages.filter((page) => !target.value?.sourceId || pageBoundToSource(page, target.value.sourceId)), target.value,
).map((member) => member.id) : []))
const availablePages = computed(() => {
  const text = query.value.trim().toLocaleLowerCase()
  return store.pages.filter((page) => !page.deletedAt
    && !store.allSources.find((source) => source.id === page.storageSourceId)?.temporary
    && (!target.value?.sourceId || pageBoundToSource(page, target.value.sourceId))
    && (!text || `${page.title} ${store.pageOriginPath(page.id)}`.toLocaleLowerCase().includes(text)))
})
const availableViews = computed(() => store.views.filter((view) => store.canEditView(view.id)
  && (!view.sourceId || store.viewPickerPageIds.every((id) => {
    const page = store.pages.find((item) => item.id === id)
    return page && pageBoundToSource(page, view.sourceId!)
  }))
  && view.title.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase())))

function close() {
  store.viewPickerPageIds = []
  store.viewPickerTargetId = null
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); close() }
}

function onMobileBack(event: Event) {
  const detail = (event as CustomEvent<{ handled?: boolean }>).detail
  if (detail && !detail.handled) { detail.handled = true; close() }
}

async function add(viewId: string, ids: string[]) {
  busy.value = true
  try { if (await store.addPagesToView(viewId, ids)) close() }
  finally { busy.value = false }
}

async function create() {
  busy.value = true
  try { if (await store.createViewFromPages([...store.viewPickerPageIds])) close() }
  finally { busy.value = false }
}

function toggle(id: string) {
  picked.value = picked.value.includes(id) ? picked.value.filter((item) => item !== id) : [...picked.value, id]
}

function restoreLabel(view: typeof store.views[number]) {
  if (store.viewPickerPageIds.some((id) => view.excludes.includes(id))) return '恢复分支并加入'
  if (store.viewPickerPageIds.some((id) => view.excludedPages?.includes(id))) return '恢复并加入'
  return ''
}

onMounted(() => {
  void nextTick(() => searchInput.value?.focus())
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('tie:mobile-back', onMobileBack)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('tie:mobile-back', onMobileBack)
  if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus()
})
</script>

<template>
  <div class="view-picker-backdrop" @click.self="close">
    <section class="view-picker" role="dialog" aria-modal="true" aria-labelledby="view-picker-title">
      <header>
        <h2 id="view-picker-title">{{ choosingPages ? `添加页面到「${target?.title || '视图'}」` : '加入视图' }}</h2>
        <button type="button" aria-label="关闭加入视图" @click="close">×</button>
      </header>
      <p v-if="!choosingPages" class="view-picker-summary">已选 {{ store.viewPickerPageIds.length }} 页</p>
      <input ref="searchInput" v-model="query" type="search" :placeholder="choosingPages ? '搜索页面或原目录' : '搜索视图'" :aria-label="choosingPages ? '搜索可加入的页面' : '搜索目标视图'" />
      <div v-if="choosingPages" class="view-picker-list">
        <label v-for="page in availablePages" :key="page.id" class="view-picker-page" :class="{ existing: targetMembers.has(page.id) }">
          <input type="checkbox" :checked="targetMembers.has(page.id) || picked.includes(page.id)" :disabled="busy || targetMembers.has(page.id)" :aria-label="`选择 ${page.title || '无标题'}`" @change="toggle(page.id)" />
          <span><strong>{{ page.title || '无标题' }}</strong><small>{{ store.pageOriginPath(page.id) }}</small></span>
          <small v-if="targetMembers.has(page.id)">已加入</small>
        </label>
        <p v-if="!availablePages.length" class="view-picker-summary">没有匹配的页面</p>
      </div>
      <div v-else class="view-picker-list">
        <button v-for="view in availableViews" :key="view.id" type="button" class="view-picker-view" :disabled="busy" @click="add(view.id, [...store.viewPickerPageIds])">
          <span><strong>{{ view.title }}</strong><small v-if="sourceNames[view.sourceId || '']">{{ sourceNames[view.sourceId || ''] }}</small></span>
          <small v-if="restoreLabel(view)">{{ restoreLabel(view) }}</small>
        </button>
        <p v-if="!availableViews.length" class="view-picker-summary">{{ store.views.length ? '没有匹配的视图' : '可以直接创建第一个视图' }}</p>
      </div>
      <p v-if="store.viewError" class="view-picker-error" role="alert">{{ store.viewError }}</p>
      <footer>
        <button type="button" @click="close">取消</button>
        <button v-if="choosingPages" type="button" :disabled="busy || !picked.length || !target" @click="target && add(target.id, [...picked])">加入 {{ picked.length || '' }} 页</button>
        <button v-else type="button" :disabled="busy" @click="create">从所选创建新视图</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.view-picker-backdrop { position: fixed; inset: 0; z-index: 65; display: grid; place-items: center; padding: 16px; background: rgb(0 0 0 / 30%); }
.view-picker { width: min(440px, 100%); max-height: min(640px, calc(100dvh - 32px)); display: flex; flex-direction: column; padding: 18px; border: 1px solid var(--border-strong); border-radius: 12px; background: var(--bg-elevated); color: var(--text); }
header, footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
h2 { margin: 0; font-size: 16px; font-weight: 600; }
button, input { font: inherit; }
button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px 10px; color: var(--text); background: var(--bg-muted); cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
header button { border: 0; background: transparent; font-size: 20px; }
.view-picker > input { margin: 12px 0 8px; padding: 8px 10px; border: 1px solid var(--border-strong); border-radius: 6px; background: var(--bg-elevated); color: var(--text); }
.view-picker-summary { margin: 8px 0 0; color: var(--text-muted); font-size: 12px; }
.view-picker-list { overflow: auto; min-height: 0; flex: 1; padding: 2px 0; }
.view-picker-view, .view-picker-page { display: flex; align-items: center; width: 100%; gap: 10px; padding: 9px 8px; border: 0; border-radius: 6px; text-align: left; background: transparent; cursor: pointer; }
.view-picker-view:hover, .view-picker-page:hover { background: var(--bg-hover); }
.view-picker-view > span, .view-picker-page > span { min-width: 0; flex: 1; }
strong, small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
strong { font-size: 13px; font-weight: 500; }
small { margin-top: 3px; font-size: 11px; color: var(--text-muted); }
.view-picker-page.existing { cursor: default; opacity: .65; }
.view-picker-error { margin: 8px 0; color: var(--danger); font-size: 12px; }
footer { flex-wrap: wrap; justify-content: flex-end; margin-top: 12px; }
</style>
