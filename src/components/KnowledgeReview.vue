<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useWorkspaceStore } from '@/stores/workspace'
import { useBackendStore } from '@/stores/backend'
import { backendRequest } from '@/services/backend'
import { knowledgeScope, type Directory } from '@/services/knowledge-catalog'
import { markForPublication, publicationMarked } from '@/services/knowledge-publication'
import { isEncryptedMarkdown } from '@/services/encrypted-markdown'
import { isPrivateSourceId } from '@/services/storage-identity'
import type { Page } from '@/types'

const props = defineProps<{ directories: Directory[]; pages: Page[]; busy: boolean; keyScope: string }>()
const store = useWorkspaceStore()
const backend = useBackendStore()
const labels = { missing: '未关联对象', duplicate: '同名候选', draft: '待核实', expired: '已过期', changed: '内容变化',
  conflict: '结论冲突', review: '需分别核对', publish: '待发布', sync: '同步需处理' } as const
type Reason = keyof typeof labels
interface Item { pageId: string; projectId: string; reason: Reason }
interface Response { version: 1; workspaceId: string; userId: string; items: Item[] }
const open = ref(false)
const filter = ref<Reason | ''>('')
const notice = ref('')
const loading = ref(false)
const checks = ref<Record<string, Item[]>>({})
const marked = ref(0)
let epoch = 0
const ids = computed(() => [...new Set(props.directories.flatMap(d => d.workspaceId ? [d.workspaceId] : []))])
watch([() => props.keyScope, () => backend.profile.accessToken, () => props.busy], () => {
  epoch++
  open.value = loading.value = false
  checks.value = {}
  notice.value = filter.value = ''
}, { flush: 'sync' })
onBeforeUnmount(() => epoch++)

async function refresh() {
  const ticket = ++epoch
  const profile = { ...backend.profile }
  open.value = loading.value = true
  checks.value = {}
  notice.value = ''
  marked.value++
  try {
    if (store.activeViewId) {
      notice.value = '当前视图只显示可见对象和本机待办。退出视图后可检查工作区核实记录。'
      return
    }
    if (!backend.connected || !profile.accessToken || !profile.user?.id) return
    const results = await Promise.allSettled(ids.value.map(async id => {
      const result = await backendRequest<Response>(profile, '/api/v1/workspaces/' + encodeURIComponent(id) + '/knowledge/review', {}, false)
      if (result?.version !== 1 || result.workspaceId !== id || result.userId !== profile.user?.id || !Array.isArray(result.items)) throw Error()
      return result
    }))
    if (ticket !== epoch || knowledgeScope(profile) !== knowledgeScope(backend.profile)) return
    for (const result of results) {
      if (result.status === 'fulfilled') checks.value[result.value.workspaceId] = result.value.items
      else notice.value = '部分工作区未返回核实记录，以下结果仅包含已检查的资料。'
    }
  } finally { if (ticket === epoch) loading.value = false }
}
const rows = computed(() => {
  if (!open.value) return []
  const linked = new Set<string>()
  const byPage = new Map<string, Set<Reason>>()
  const pageKey = (sourceId: string, id: string) => JSON.stringify([sourceId, id])
  function mark(key: string, reason: Reason) {
    if (!byPage.has(key)) byPage.set(key, new Set())
    byPage.get(key)!.add(reason)
  }
  const names = new Map<string, Set<string>>()
  const groupKey = (kind: string, name: string) => JSON.stringify([kind, name.trim().toLowerCase()])
  const visible = new Set(props.pages.map(p => pageKey(p.storageSourceId, p.id)))
  const pairs: [string, string][] = []
  for (const dir of props.directories) {
    const objects = new Map(dir.catalog.entities.map(e => [e.id, e]))
    for (const binding of dir.catalog.bindings) {
      const key = pageKey(dir.sourceId, binding.pageId)
      if (!visible.has(key)) continue
      for (const id of binding.entityIds) {
        const e = objects.get(id)
        if (!e) continue
        linked.add(key)
        const group = groupKey(e.kind, e.name)
        if (!names.has(group)) names.set(group, new Set())
        names.get(group)!.add(JSON.stringify([dir.workspaceId ?? dir.sourceId, e.id]))
        pairs.push([key, group])
      }
    }
    if (dir.workspaceId) for (const item of checks.value[dir.workspaceId] ?? []) {
      if (objects.get(item.projectId)?.kind === 'project' && Object.hasOwn(labels, item.reason))
        mark(pageKey(dir.sourceId, item.pageId), item.reason)
    }
  }
  for (const [key, group] of pairs) if (names.get(group)!.size > 1) mark(key, 'duplicate')
  void marked.value
  void store.publicationPage
  return props.pages.flatMap(page => {
    const key = pageKey(page.storageSourceId, page.id)
    if (isEncryptedMarkdown(page.markdown) || store.isSharedSourceId(page.storageSourceId)) return []
    if (!linked.has(key)) mark(key, 'missing')
    if (isPrivateSourceId(page.storageSourceId)) {
      if (publicationMarked(backend.profile, page)) mark(key, 'publish')
      if (store.linkedStatus(page) && ['error', 'conflict'].includes(store.publicationStates[page.id]?.state ?? '')) mark(key, 'sync')
    }
    const reasons = [...(byPage.get(key) ?? [])]
    return reasons.length ? [{ page, reasons, key }] : []
  })
})
const selected = computed(() => rows.value.filter(item => !filter.value || item.reasons.includes(filter.value)))
async function preview(page: Page) {
  try {
    if (!isPrivateSourceId(page.storageSourceId) ||
        store.pages.find(p => p.id === page.id)?.storageSourceId !== page.storageSourceId) throw Error()
    await store.copyPageTree(page.id, null)
  }
  catch { notice.value = '请先核对当前登录和本机原页。' }
}
function unmark(page: Page) {
  markForPublication(backend.profile, page, false)
  marked.value++
}
</script>

<template>
  <section class="review" aria-label="资料待整理">
    <button :aria-expanded="open" :disabled="busy" @click="open ? open = false : refresh()">待整理</button>
    <template v-if="open">
      <select v-model="filter" aria-label="整理原因">
        <option value="">全部原因</option>
        <option v-for="(label, value) in labels" :key="value" :value="value">{{ label }}</option>
      </select>
      <button :disabled="loading" @click="refresh">重新检查</button>
      <p v-if="loading || notice" role="status">{{ loading ? '正在检查…' : notice }}</p>
      <p>在当前筛选结果内，按本人可见的独立关联检查。同名对象不自动合并。结论冲突指适用条件存在交集。</p>
      <p v-if="!loading && !selected.length">没有符合此条件的待办。</p>
      <div v-for="{page, reasons, key} in selected" :key="key" class="review-row">
        <button @click="store.openPage(page.id)">{{ page.title }} · {{ store.allSources.find(s => s.id === page.storageSourceId)?.name }}</button>
        <span>{{ reasons.map(reason => labels[reason]).join(' · ') }}</span>
        <button v-if="reasons.includes('publish') || reasons.includes('sync')" @click="preview(page)">核对原页</button>
        <button v-if="reasons.includes('publish')" @click="unmark(page)">移除提醒</button>
      </div>
    </template>
  </section>
</template>
<style scoped>
.review { margin:8px 0; font-size:13px; color:var(--text-muted); }
.review-row { border-bottom:1px solid var(--border); display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding:6px 0; }
button { background:none; border:0; color:var(--accent); font-size:inherit; padding:5px 10px 5px 0; text-align:left; overflow-wrap:anywhere; }
select { padding:3px; margin-right:8px; }
p { margin:6px 0; }
</style>
