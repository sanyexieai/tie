<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import KnowledgeEvidence from './KnowledgeEvidence.vue'
import { useWorkspaceStore } from '@/stores/workspace'
import { relationKinds, useKnowledgeCatalog, type KnowledgeEntity } from '@/services/knowledge-catalog'
import { parseDimension } from '@/services/knowledge-dimensions'
import { isTemporaryStorageSourceId } from '@/services/storage-identity'
import { isEncryptedMarkdown } from '@/services/encrypted-markdown'

const store = useWorkspaceStore()
const { directories, busy, notice, load, edit, scope } = useKnowledgeCatalog()
const opened = ref(false)
const kind = ref('project')
const name = ref('')
const shared = ref(false)
const page = computed(() => store.activePage)
const source = computed(() => store.allSources.find(s => s.id === page.value?.storageSourceId))
const local = computed(() => directories.value.find(d => d.sourceId === source.value?.id && !d.workspaceId))
const cloud = computed(() => directories.value.find(d => d.sourceId === source.value?.id && d.workspaceId))
const location = ref<'device' | 'server' | null>(null)
const directory = computed(() => {
  if (location.value === 'server') return cloud.value
  if (location.value === 'device' || kind.value === 'device') return local.value
  return cloud.value ?? local.value
})
function choose(next: 'device' | 'server' | null) {
  location.value = next
  name.value = ''
  shared.value = false
}
const binding = computed(() => directory.value?.catalog.bindings.find(item => item.pageId === page.value?.id))
const linked = computed(() => new Set(binding.value?.entityIds ?? []))
const projects = computed(() => directory.value?.catalog.entities.filter(e => e.kind === 'project' && linked.value.has(e.id)) ?? [])
const choices = computed(() => directory.value?.catalog.entities.filter(entity => entity.kind === kind.value) ?? [])
const candidates = computed(() => page.value?.tags.map(parseDimension).filter(p => p && p.key === kind.value)
  .map(p => p!.value).filter(label => !choices.value.some(e => e.name === label)) ?? [])
watch([scope, () => page.value?.id, () => source.value?.id], () => {
  opened.value = false
  choose(null)
})
async function refresh() {
  if (source.value) await load([source.value])
}
async function toggle() {
  opened.value = !opened.value
  if (opened.value) await refresh()
}
async function associate(entity: KnowledgeEntity) {
  const dir = directory.value
  if (page.value && dir) await edit(dir, 'link', page.value.id, {
    [linked.value.has(entity.id) ? 'remove' : 'add']: [entity.id],
  }, binding.value?.revision ?? dir.catalog.emptyRevision)
}
async function create() {
  const dir = directory.value
  if (!dir || !name.value.trim()) return
  const visibility = dir.workspaceId && shared.value ? 'workspace' : 'private'
  if (await edit(dir, 'create', '', { name: name.value.trim(), kind: kind.value, visibility })) {
    name.value = ''
    shared.value = false
  }
}
async function rename(entity: KnowledgeEntity) {
  const next = window.prompt('重命名会更新这一对象在所有关联页上的显示名称', entity.name)?.trim()
  if (directory.value && next && next !== entity.name) await edit(directory.value, 'rename', entity.id, { name: next }, entity.revision)
}
</script>
<template>
  <template v-if="page && source && !isTemporaryStorageSourceId(source.id) && !store.isSharedSourceId(source.id) && !isEncryptedMarkdown(page.markdown)">
    <button class="tag-suggest-trigger" type="button" :aria-expanded="opened" @click="toggle">关联对象</button>
    <section v-if="opened" class="relations" aria-label="独立文档关联" @keydown.esc.stop="opened = false">
      <div class="row">
        <strong>{{ source.name }}</strong>
        <span v-if="directory">{{ directory.workspaceId ? '关系保存在当前服务器工作区' : '关联仅保存在此设备' }}</span>
        <button type="button" :disabled="busy" @click="refresh">刷新</button>
        <button type="button" @click="opened = false">收起</button>
      </div>
      <p v-if="notice" role="alert">{{ notice }}</p>
      <template v-if="cloud || local">
        <div class="row">
          <select v-model="kind" aria-label="对象类型" @change="choose(null)">
            <option v-for="[key, label] in relationKinds" :key="key" :value="key">{{ label }}</option>
          </select>
          <button v-if="local" type="button" :aria-pressed="directory === local" :disabled="busy" @click="choose('device')">仅此设备</button>
          <button v-if="cloud" type="button" :aria-pressed="directory === cloud" :disabled="busy" @click="choose('server')">保存到服务器</button>
        </div>
        <p v-if="kind === 'device' && directory === local && cloud">设备别名默认只留在本地。选择「保存到服务器」可跨设备使用，也能选择让库成员看到。</p>
      </template>
      <template v-if="directory">
        <div class="row">
          <input v-model="name" maxlength="80" placeholder="显示名称" aria-label="对象名称" @keydown.enter.prevent="create" />
          <label v-if="directory.workspaceId"><input type="checkbox" v-model="shared" /> 库成员可见</label>
          <button type="button" :disabled="busy || !name.trim()" @click="create">新建对象</button>
        </div>
        <div class="row" v-if="candidates.length">来自旧标签
          <button v-for="item in candidates" :key="item" type="button" @click="name = item">{{ item }}</button>
        </div>
        <div v-for="entity in choices" :key="entity.id" class="row">
          <button type="button" :aria-pressed="linked.has(entity.id)" :disabled="busy" @click="associate(entity)">
            {{ linked.has(entity.id) ? '✓ 已关联' : '＋ 关联' }} · {{ entity.name }}
          </button>
          <small>{{ entity.visibility === 'private' ? '仅自己' : '库成员' }} · {{ entity.id.slice(-6) }}</small>
          <button v-if="entity.editable" type="button" :disabled="busy" @click="rename(entity)">重命名</button>
        </div>
        <template v-if="directory.workspaceId">
          <KnowledgeEvidence v-for="project in projects" :key="project.id" :project="project" :page="page" :workspace-id="directory.workspaceId" />
        </template>
        <p>新建后点击对象关联本页。关联会独立保存，不修改正文、普通标签和读者权限。</p>
        <p v-if="directory.workspaceId">{{ shared ? '新建的对象和关联对库成员可见。' : '新建的对象和关联仅你在该服务器上的账号可见。' }}</p>
      </template>
    </section>
  </template>
</template>
<style scoped>
.relations { flex-basis:100%; display:grid; gap:10px; padding:12px; font-size:13px; background:var(--bg-elevated); border:1px solid var(--border); border-radius:10px; }
.row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; overflow-wrap:anywhere; }
.relations :is(button,select,input:not([type=checkbox])) { max-width:100%; padding:5px 9px; border:1px solid var(--border); border-radius:6px; background:transparent; color:inherit; }
.relations button[aria-pressed=true] { color:var(--accent); border-color:currentColor; }
.relations p,small { color:var(--text-muted); margin:0; }
.relations [role=alert] { color:var(--danger); }
</style>
