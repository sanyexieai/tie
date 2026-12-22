<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { displayTag, parseDimension, matchesDimensions } from '@/services/knowledge-dimensions'
import { useKnowledgeCatalog, relationKinds } from '@/services/knowledge-catalog'
import TieSelect from '@/components/TieSelect.vue'
import KnowledgeProjects from './KnowledgeProjects.vue'
import KnowledgeFilters from './KnowledgeFilters.vue'
import KnowledgeReview from './KnowledgeReview.vue'
import { useWorkspaceStore } from '@/stores/workspace'

const store = useWorkspaceStore()
const selected = ref<string[]>([])
const all = ref(false)
const { directories, busy, notice, load, edit, scope } = useKnowledgeCatalog()
const directoryKey = computed(() => JSON.stringify([scope.value, store.allSources.map(s => [s.id, s.available]),
  store.tagStorageSourceId, store.activeViewId, store.teamSources.map(s => store.teamRole(s.id))]))
watch(directoryKey, () => {
  selected.value = []
  void load(store.allSources.filter(s => !store.tagStorageSourceId || s.id === store.tagStorageSourceId))
}, { immediate: true })
const associations = computed(() => {
  const rows = new Map<string, { key: string; name: string; value: string; count: number }>()
  const byPage = new Map<string, string[]>()
  const visible = new Set(store.dimensionPages.map(p => JSON.stringify([p.storageSourceId, p.id])))
  for (const dir of directories.value) {
    const source = store.allSources.find(s => s.id === dir.sourceId)
    const names = new Map(dir.catalog.entities.map(e => [e.id, e]))
    for (const binding of dir.catalog.bindings) {
      const pageKey = JSON.stringify([dir.sourceId, binding.pageId])
      if (!visible.has(pageKey)) continue
      const tags: string[] = byPage.get(pageKey) ?? []
      for (const id of binding.entityIds) {
        const e = names.get(id)
        if (!e) continue
        const name = e.kind + ':@/' + (dir.workspaceId ?? dir.sourceId) + '/' + e.id
        const value = e.name + ' · ' + (source?.name ?? '工作区') + (dir.workspaceId ? ' · ' : ' · 仅此设备 · ') + e.id.slice(-6)
        const row = rows.get(name) ?? { key: e.kind, name, value, count: 0 }
        row.count++
        rows.set(name, row)
        tags.push(name)
      }
      byPage.set(pageKey, tags)
    }
  }
  return { rows, byPage }
})
const groups = computed(() => {
  const grouped = new Map<string, { label: string; values: { name: string; value: string; count: number }[] }>()
  for (const tag of store.tagIndex) {
    const part = parseDimension(tag.name)
    if (!part) continue
    const group = grouped.get(part.key) ?? { label: part.label, values: [] }
    group.values.push({ ...tag, value: part.value })
    grouped.set(part.key, group)
  }
  for (const row of associations.value.rows.values()) {
    const group = grouped.get(row.key) ?? { label: relationKinds.get(row.key) ?? row.key, values: [] }
    group.values.push(row)
    grouped.set(row.key, group)
  }
  return [...grouped.values()]
})
const ordinary = computed(() => store.tagIndex.filter(t => !parseDimension(t.name)))
const found = computed(() => (store.selectedTag ? store.taggedPages : store.dimensionPages)
  .filter(p => matchesDimensions([...p.tags.filter(parseDimension), ...(associations.value.byPage.get(JSON.stringify([p.storageSourceId, p.id])) ?? [])], selected.value, all.value))
  .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)))
function applyFilter(keys: string[], requireAll: boolean) {
  selected.value = keys
  store.selectedTag = null
  all.value = requireAll
  filterNotice.value = ''
}
function toggle(tag: string) {
  selected.value = selected.value.includes(tag) ? selected.value.filter(t => t !== tag) : [...selected.value, tag]
}
watch(() => store.tagStorageSourceId, () => { selected.value = []; store.selectedTag = null })
const savedKey = computed(() => 'tie-facet-filter-v1:' + JSON.stringify([scope.value, store.tagStorageSourceId, store.activeViewId]))
const filterNotice = ref('')
const hasSaved = ref(false)
watch(savedKey, key => { hasSaved.value = !!localStorage.getItem(key); filterNotice.value = '' }, { immediate: true })
function saveFilter() {
  localStorage.setItem(savedKey.value, JSON.stringify({ selected: selected.value, all: all.value }))
  hasSaved.value = true
  filterNotice.value = '已在此设备保存当前维度组合'
}
function restoreFilter() {
  const options = new Set(groups.value.flatMap(g => g.values.map(v => v.name)))
  try {
    const filter = JSON.parse(localStorage.getItem(savedKey.value) ?? 'null')
    if (!Array.isArray(filter?.selected) || !filter.selected.length || filter.selected.some((name: string) => !options.has(name))) throw Error()
    selected.value = filter.selected
    all.value = filter.all === true
    filterNotice.value = ''
  } catch { filterNotice.value = '原筛选范围不再完整，请重新选择维度' }
}
const sourceForPage = computed(() => new Map(store.allSources.map((source) => [source.id, source])))
const sourceOptions = computed(() => [
  { value: null as string | null, label: '全部工作区' },
  ...store.allSources.map((source) => ({
    value: source.id as string | null,
    label: source.name,
  })),
])
async function renameSelectedTag() {
  const tag = store.selectedTag
  if (!tag) return
  const scope = store.tagStorageSourceId ? '当前工作区' : '全部工作区'
  const name = window.prompt(`重命名标签 # ${tag}（作用于${scope}）`, tag)
  if (name === null || name.trim() === tag) return
  await store.renameTag(tag, name)
}
async function deleteSelectedTag() {
  const tag = store.selectedTag
  if (!tag) return
  const scope = store.tagStorageSourceId ? '当前工作区' : '全部工作区'
  if (!window.confirm(`从${scope}的页面中移除标签 # ${tag}？页面和正文不会被删除。`)) return
  await store.deleteTag(tag)
}
</script>

<template>
  <main class="tag-view">
    <header class="editor-header"><div class="breadcrumbs"><span>{{ store.workspace?.name ?? '我的知识库' }}</span><span>›</span><span>标签</span></div></header>
    <section class="tag-content">
      <p class="eyebrow">标签</p>
      <div class="tag-title-row"><h1>{{ store.selectedTag ? `# ${store.selectedTag}` : '维度与标签' }}</h1><div v-if="store.selectedTag" class="tag-title-actions"><button class="rename-tag-button" :disabled="store.saving" @click="renameSelectedTag">重命名</button><button class="delete-tag-button" :disabled="store.saving" @click="deleteSelectedTag">删除标签</button></div></div>
      <TieSelect v-model="store.tagStorageSourceId" class="tag-source-filter" :options="sourceOptions" aria-label="筛选工作区" />
      <p v-if="notice" class="muted">{{ notice }}</p>
      <section v-if="groups.length || selected.length" class="facets" aria-label="组合筛选维度">
        <div v-for="group in groups" :key="group.label" class="facet">
          <strong>{{ group.label }}</strong>
          <div class="tag-index">
            <button v-for="tag in group.values" :key="tag.name" :aria-pressed="selected.includes(tag.name)" :class="{ active: selected.includes(tag.name) }" @click="toggle(tag.name)">
              {{ tag.value }} <span>{{ tag.count }}</span>
            </button>
          </div>
        </div>
        <div class="facet-summary">
          <span>{{ all ? '全部包含' : '同行任选，跨行同时满足' }} · {{ found.length }} 页</span>
          <label><input v-model="all" type="checkbox" /> 全部包含</label>
          <button v-if="selected.length" @click="saveFilter">保存组合</button>
          <button v-if="hasSaved" :disabled="busy" @click="restoreFilter">载入组合</button>
          <span v-if="filterNotice">{{ filterNotice }}</span>
          <button v-if="selected.length || store.selectedTag" @click="selected = []; store.selectedTag = null">清除筛选</button>
        </div>
      </section>
      <KnowledgeFilters :directories="directories" :selected="selected" :all="all" :keys="[...associations.rows.keys()]"
        :restricted="!!(store.activeViewId || store.selectedTag)" @apply="applyFilter" />
      <KnowledgeProjects :directories="directories" :busy="busy" :pages="found"
        :organize="(dir, input) => edit(dir, 'organize', '', input)" />
      <KnowledgeReview :directories="directories" :busy="busy" :pages="found" :key-scope="directoryKey" />
      <div v-if="ordinary.length || !groups.length" class="tag-index">
        <button :class="{ active: !store.selectedTag }" @click="store.selectedTag = null">全部标签 <span>{{ ordinary.length }}</span></button>
        <button v-for="tag in ordinary" :key="tag.name" :class="{ active: store.selectedTag === tag.name }" @click="store.selectedTag = tag.name"># {{ tag.name }} <span>{{ tag.count }}</span></button>
      </div>
      <div v-if="store.selectedTag || selected.length" class="tagged-pages">
        <button v-for="page in found" :key="page.id" @click="store.openPage(page.id)">
          <strong>{{ page.title }}<small>{{ page.tags.filter(parseDimension).map(displayTag).join(' / ') }}</small></strong><span>{{ sourceForPage.get(page.storageSourceId)?.name ?? '未知工作区' }} · {{ page.updatedAt.slice(0, 10) }}</span>
        </button>
        <p v-if="!found.length" class="muted">暂时没有同时满足条件的页面。</p>
      </div>
      <p v-else class="tag-instruction">选择维度或标签查看关联页面。在文档标题下点击「＋ 维度」，可按团队、账号、设备、项目等整理同一篇文档。</p>
    </section>
  </main>
</template>

<style scoped>
.facets { margin: 20px 0; border-block: 1px solid var(--border); padding-block: 12px; }
.facet, .facet-summary { display: flex; align-items: baseline; gap: 14px; padding: 6px 0; font-size: 13px; }
.facet-summary { flex-wrap:wrap; }
.facet strong { min-width: 4em; max-width: 30%; overflow-wrap: anywhere; }
.facet .tag-index { margin: 0; min-width: 0; }
.facet-summary { justify-content: space-between; color: var(--text-muted); }
.facet-summary button { background: none; border: 0; color: var(--accent); }
.tagged-pages small { display: block; margin-top: 5px; text-align: left; color: var(--text-muted); font-weight: normal; }
</style>
