<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useWorkspaceStore } from '@/stores/workspace'
import { isEncryptedMarkdown } from '@/services/encrypted-markdown'
import type { Directory } from '@/services/knowledge-catalog'
import type { Page } from '@/types'

const props = defineProps<{
  directories: Directory[]
  pages: Page[]
  busy: boolean
  organize: (directory: Directory, body: Record<string, unknown>) => Promise<boolean>
}>()
const store = useWorkspaceStore()
const from = ref(''), to = ref(''), notice = ref('')
const keep = ref(true)
const selected = ref<string[]>([])
const projects = computed(() => props.directories.flatMap((dir, i) =>
  dir.catalog.entities.filter(e => e.kind === 'project' && e.editable).map(e => ({
    dir, entity: e, key: i + '/' + e.id,
    name: [e.name, store.allSources.find(s => s.id === dir.sourceId)?.name,
      !dir.workspaceId ? '仅此设备' : e.visibility === 'workspace' ? '共享' : '个人', e.id.slice(-6)].join(' · '),
  }))))
const source = computed(() => projects.value.find(p => p.key === from.value))
const destinations = computed(() => projects.value.filter(p => p.dir === source.value?.dir && p.key !== from.value &&
  p.entity.visibility === source.value.entity.visibility))
const target = computed(() => destinations.value.find(p => p.key === to.value))
const rows = computed(() => {
  const original = source.value
  if (!original) return []
  const links = new Map(original.dir.catalog.bindings.map(b => [b.pageId, b]))
  return props.pages.flatMap(page => {
    const link = links.get(page.id)
    if (page.storageSourceId !== original.dir.sourceId || !link?.entityIds.includes(original.entity.id) ||
        page.deletedAt || isEncryptedMarkdown(page.markdown)) return []
    return [{ page, link, linked: !!target.value && link.entityIds.includes(target.value.entity.id) }]
  })
})
watch(() => props.directories, () => { from.value = notice.value = '' }, { flush: 'sync' })
watch(from, () => { to.value = ''; keep.value = true })
watch([from, to, keep, () => props.pages], () => { selected.value = [] })
async function apply() {
  const a = source.value, b = target.value
  if (!a || !b || props.busy || !selected.value.length || selected.value.length > 200) return
  const chosen = rows.value.filter(r => selected.value.includes(r.page.id))
  if (chosen.length !== selected.value.length) return
  if (!window.confirm(['请核对这 ' + chosen.length + ' 页的项目关联', a.name + ' → ' + b.name,
    keep.value ? '保留原项目关联' : '移除所选页与原项目的关联，其原有核实记录将不再适用。',
    '不移动文档或变更正文读者，不复制核实结论。'].join('\n'))) return
  notice.value = ''
  const ok = await props.organize(a.dir, { from: a.entity.id, to: b.entity.id, keep: keep.value,
    fromRevision: a.entity.revision, toRevision: b.entity.revision,
    pages: chosen.map(({ link }) => ({ pageId: link.pageId, revision: link.revision })),
  })
  if (ok && source.value?.key === a.key) {
    selected.value = []
    notice.value = '已核对并整理 ' + chosen.length + ' 页。需要在目标项目中单独核实。'
  }
}
</script>
<template>
  <details v-if="projects.length" class="organize">
    <summary>拆分或合并项目关联</summary>
    <p>只调整下列已选文档。可先在「关联对象」里创建目标项目。需同一工作区、存储位置和可见范围。</p>
    <label>原项目
      <select v-model="from" :disabled="busy">
        <option value="" disabled>请选择</option>
        <option v-for="p in projects" :key="p.key" :value="p.key">{{ p.name }}</option>
      </select>
    </label>
    <label>目标项目
      <select v-model="to" :disabled="busy || !destinations.length">
        <option value="" disabled>请选择</option>
        <option v-for="p in destinations" :key="p.key" :value="p.key">{{ p.name }}</option>
      </select>
    </label>
    <template v-if="target">
      <p>当前筛选内共 {{ rows.length }} 页。选一部分可拆分，全选可并入目标。原项目本身保留。</p>
      <label><input v-model="keep" type="checkbox" :disabled="busy" /> 同时保留原项目关联</label>
      <button type="button" :disabled="busy || rows.length > 200" @click="selected = rows.filter(r => !keep || !r.linked).map(r => r.page.id)">选择当前全部可调整页</button>
      <button type="button" :disabled="busy" @click="selected = []">清空选择</button>
      <div class="candidates">
        <label v-for="row in rows" :key="row.page.id">
          <input v-model="selected" type="checkbox" :value="row.page.id" :disabled="busy || keep && row.linked" />
          {{ row.page.title }} · {{ row.page.id.slice(-6) }} {{ row.linked ? '（已有目标关联）' : '' }}
        </label>
      </div>
      <button type="button" :disabled="busy || !selected.length || selected.length > 200" @click="apply">核对 {{ selected.length }} 页并调整关联</button>
      <small>每次最多 200 页。原有核实记录不随关联迁移。</small>
    </template>
    <p v-if="notice" role="status">{{ notice }}</p>
  </details>
</template>
<style scoped>
.organize { margin:10px 0; font-size:13px; color:var(--text-muted); }
summary,button { cursor:pointer; color:var(--accent); }
button { border:0; background:transparent; padding:6px 12px 6px 0; }
button:disabled { color:var(--text-muted); }
label { display:block; margin:7px 0; overflow-wrap:anywhere; }
select { max-width:100%; padding:3px; }
.candidates { max-height:220px; overflow:auto; }
</style>
