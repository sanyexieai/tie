<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useBackendStore } from '@/stores/backend'
import { backendRequest } from '@/services/backend'
import { type Directory, knowledgeScope } from '@/services/knowledge-catalog'
import { unsafeMetadata } from '@/services/knowledge-safety'

interface Reference { workspaceId: string; entityId: string }
interface Filter { id: string; name?: string; all?: boolean; references?: Reference[]; unavailable?: boolean }
interface Shelf { version: 1; userId: string; workspaceId: string; revision: string; filters: Filter[] }
const props = defineProps<{
  directories: Directory[]; selected: string[]; all: boolean; keys: string[]; restricted: boolean
}>()
const emit = defineEmits<{ apply: [selected: string[], all: boolean] }>()
const backend = useBackendStore()
const shelves = ref<Shelf[]>([])
const opened = ref(false)
const loading = ref(false)
const notice = ref('')
const name = ref('')
const workspaceIds = computed(() => [...new Set(props.directories.flatMap(d => d.workspaceId ? [d.workspaceId] : []))])
const fingerprint = computed(() => JSON.stringify([knowledgeScope(backend.profile), backend.connected, workspaceIds.value]))
let generation = 0
watch([fingerprint, () => backend.profile.accessToken], () => {
  generation++
  shelves.value = []
  notice.value = ''
  opened.value = loading.value = false
  name.value = ''
}, { flush: 'sync' })
onBeforeUnmount(() => generation++)
const refs = computed(() => {
  const available = new Set(props.keys)
  const toKey = new Map<string, string>()
  const fromKey = new Map<string, Reference>()
  for (const dir of props.directories) {
    if (!dir.workspaceId || dir.scope !== knowledgeScope(backend.profile)) continue
    for (const entity of dir.catalog.entities) {
      const key = entity.kind + ':@/' + dir.workspaceId + '/' + entity.id
      if (available.has(key)) {
        toKey.set(dir.workspaceId + '/' + entity.id, key)
        fromKey.set(key, { workspaceId: dir.workspaceId, entityId: entity.id })
      }
    }
  }
  return { fromKey, toKey }
})
const chosen = computed(() => props.selected.map(key => refs.value.fromKey.get(key)).filter((r): r is Reference => !!r))
const anchor = computed(() => shelves.value.find(s => s.workspaceId === chosen.value[0]?.workspaceId))
const canSave = computed(() => !!anchor.value && !props.restricted && chosen.value.length > 0
  && chosen.value.length <= 32 && chosen.value.length === props.selected.length)
const workName = (id: string) => backend.workspaces.find(w => w.id === id)?.name ?? '工作区'
async function request(workspaceId: string, init?: RequestInit, suffix = '') {
  const profile = { ...backend.profile }
  if (!profile.accessToken || !profile.user?.id || !backend.connected || !workspaceIds.value.includes(workspaceId)) throw Error()
  const result = await backendRequest<Shelf>(profile,
    '/api/v1/workspaces/' + encodeURIComponent(workspaceId) + '/knowledge/filters' + suffix, init, false)
  if (result?.version !== 1 || result.workspaceId !== workspaceId || result.userId !== profile.user.id ||
      !Array.isArray(result.filters) || !result.revision) throw Error()
  return result
}
async function refresh() {
  const ticket = ++generation
  notice.value = ''
  loading.value = true
  opened.value = true
  shelves.value = []
  const results = await Promise.allSettled(workspaceIds.value.map(id => request(id)))
  if (ticket !== generation) return
  shelves.value = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
  if (shelves.value.length !== results.length) notice.value = '部分工作区不支持云端组合或当前不可用。'
  loading.value = false
}
async function change(shelf: Shelf, remove?: Filter) {
  if (loading.value) return
  if (remove) {
    if (!window.confirm('移除这条个人组合？文档和关联都会保留。')) return
  } else if (!canSave.value || shelf !== anchor.value || !name.value.trim() || unsafeMetadata(name.value)) {
    notice.value = '请选择服务器关联，使用不含设备信息和凭据的名称。'
    return
  }
  const ticket = ++generation
  loading.value = true
  try {
    const next = await request(shelf.workspaceId, { method: remove ? 'DELETE' : 'POST',
      headers: { 'If-Match': JSON.stringify(shelf.revision) },
      body: remove ? undefined : JSON.stringify({ name: name.value.trim(), all: props.all, references: chosen.value }),
    }, remove ? '/' + encodeURIComponent(remove.id) : '')
    if (ticket !== generation) return
    shelves.value = shelves.value.map(s => s.workspaceId === next.workspaceId ? next : s)
    if (!remove) name.value = ''
    notice.value = remove ? '已移除个人组合' : '已保存到当前账号，换设备后可在云端组合里载入。'
  } catch {
    if (ticket === generation) notice.value = '未确认完成。请刷新组合后核对，原选择已保留。'
  } finally { if (ticket === generation) loading.value = false }
}
async function restore(workspaceId: string, id: string) {
  if (loading.value) return
  const ticket = ++generation
  loading.value = true
  try {
    const current = await request(workspaceId)
    if (ticket !== generation) return
    shelves.value = shelves.value.map(s => s.workspaceId === workspaceId ? current : s)
    const item = current.filters.find(item => item.id === id)
    if (!item?.references?.length || item.unavailable || typeof item.all !== 'boolean') throw Error()
    const keys = item.references.map(r => {
      const key = refs.value.toKey.get(r.workspaceId + '/' + r.entityId)
      if (!key) throw Error()
      return key
    })
    emit('apply', keys, item.all)
    notice.value = '已载入个人组合'
  } catch {
    if (ticket === generation) notice.value = '范围不完整或权限已变化，未应用。请核对工作区和视图。'
  } finally { if (ticket === generation) loading.value = false }
}
</script>

<template>
  <section v-if="backend.connected && workspaceIds.length" class="cloud-filters" aria-label="云端个人组合">
    <button type="button" :aria-expanded="opened" @click="opened ? opened = false : refresh()">云端组合</button>
    <template v-if="opened">
      <button :disabled="loading" @click="refresh">刷新组合</button>
      <p v-if="loading || notice" role="status">{{ loading ? '正在核对工作区…' : notice }}</p>
      <template v-for="shelf in shelves" :key="shelf.workspaceId">
        <div v-for="filter in shelf.filters" :key="filter.id">
          <button :disabled="loading || filter.unavailable" @click="restore(shelf.workspaceId, filter.id)">
            {{ filter.unavailable ? '范围已失效' : filter.name }} · {{ workName(shelf.workspaceId) }}
          </button>
          <button :disabled="loading" @click="change(shelf, filter)">移除组合</button>
        </div>
      </template>
      <p>仅自己可见。只保存组合名和服务器关联，可跨工作区。换设备后需有权读取全部对象。</p>
      <div v-if="canSave && anchor">
        <input v-model="name" :disabled="loading" maxlength="48" placeholder="个人组合名称" aria-label="个人组合名称" />
        <button :disabled="loading || !name.trim()" @click="change(anchor)">保存到我的账号</button>
      </div>
      <small v-else>请选择服务器关联。带普通标签、本地关联或视图限制时，只能保存在此设备。</small>
    </template>
  </section>
</template>

<style scoped>
.cloud-filters { font-size:13px; color:var(--text-muted); margin:10px 0; overflow-wrap:anywhere; }
button { background:none; color:var(--accent); border:0; padding:5px 10px 5px 0; text-align:left; }
button:disabled { color:var(--text-muted); }
input { color:inherit; background:transparent; border:1px solid var(--border); padding:5px; max-width:100%; margin-right:10px; }
p { margin:6px 0; }
</style>
