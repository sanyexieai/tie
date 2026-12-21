<script setup lang="ts">
import { computed, ref } from 'vue'
import { useBackendStore } from '@/stores/backend'
import { useWorkspaceStore } from '@/stores/workspace'
import { linkProblem, setLinkState, type LinkReview } from '@/services/knowledge-links'
import { sameText } from '@/services/knowledge-merge'
import type { PublicationReceipt } from '@/services/knowledge-publication'
import type { Page } from '@/types'

const props = defineProps<{ page: Page; workspaceId: string; receipt?: PublicationReceipt }>()
const store = useWorkspaceStore()
const backend = useBackendStore()
const tick = ref(0)
const current = computed(() => store.pages.find(p => p.id === props.page.id) ?? props.page)
const status = computed(() => store.publicationStates[props.page.id])
const link = computed(() => {
  void tick.value
  void status.value
  return store.linkedStatus(current.value)
})
const destination = computed(() => {
  const id = link.value?.workspaceId ?? props.workspaceId
  const w = backend.workspaces.find(w => w.id === id)
  return w ? w.name + (w.kind === 'team' ? ' · 团队成员可读' : ' · 个人库') : '目标库待核对'
})
const busy = ref(false)
const error = ref('')
const review = ref<LinkReview>()
const draft = ref({ title: '', markdown: '' })
const consent = ref(false)
async function sync(mode: 'activate' | 'now' | 'review' | 'resolve') {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const options = mode === 'activate' && props.receipt && consent.value
      ? { activation: { workspaceId: props.workspaceId, receipt: props.receipt } }
      : mode === 'resolve' && review.value ? { resolution: { review: review.value, value: { ...draft.value } } }
      : { inspect: mode === 'review' }
    const result = await store.syncPublication(props.page.id, options)
    review.value = result.review
    if (result.review) draft.value = { ...result.review.local }
  } catch (e) {
    error.value = e instanceof Error ? e.message : '请重新核对'
  } finally { busy.value = false; tick.value++ }
}
function configure(state: 'pause' | 'resume' | 'remove') {
  if (busy.value) return
  setLinkState(backend.profile, current.value, state)
  consent.value = false
  delete store.publicationStates[props.page.id]
  error.value = ''
  review.value = undefined
  tick.value++
  if (state === 'resume') void sync('now')
}
</script>
<template>
  <section v-if="link || receipt" class="link-card" aria-label="持续同步">
    <strong>持续同步 · {{ destination }}</strong>
    <template v-if="link">
      <small>{{ link.workspaceId }} / {{ link.pageId }} · 最近核对 {{ new Date(link.synced).toLocaleString() }}</small>
      <span role="status">{{ link.paused ? '已暂停' : status?.message || '已启用双向同步' }}</span>
      <div class="buttons">
        <button v-if="!link.paused" type="button" :disabled="busy" @click="sync('now')">立即同步</button>
        <button v-if="!link.paused" type="button" :disabled="busy" @click="sync('review')">对照两侧</button>
        <button type="button" :disabled="busy" @click="configure(link.paused ? 'resume' : 'pause')">{{ link.paused ? '恢复同步' : '暂停同步' }}</button>
        <button type="button" :disabled="busy" @click="configure('remove')">解除同步，保留两页</button>
      </div>
      <template v-if="review">
        <details open><summary>本地 · {{ review.local.title }}</summary><pre>{{ review.local.markdown }}</pre></details>
        <details open><summary>云端 · {{ review.remote.title }}</summary><pre>{{ review.remote.markdown }}</pre></details>
        <div class="buttons">
          <button type="button" @click="draft = { ...review.local }">采用本地</button>
          <button type="button" @click="draft = { ...review.remote }">采用云端</button>
        </div>
        <label>合并后的标题<input v-model="draft.title" :disabled="busy" /></label>
        <label>合并后的正文<textarea v-model="draft.markdown" rows="6" :disabled="busy" /></label>
        <small>确认后更新两侧的标题和正文。版本变化时需重新对照。</small>
        <span v-if="linkProblem(draft)" role="alert">{{ linkProblem(draft) }}</span>
        <button type="button" :disabled="busy || !!linkProblem(draft)" @click="sync('resolve')">确认合并并同步两侧</button>
      </template>
    </template>
    <template v-else-if="sameText(page, current) && !linkProblem(current)">
      <label><input type="checkbox" v-model="consent" /> 允许后续标题和正文双向同步。仅连接内容一致的原件和副本，保留各自的标签、附件和历史。删除不会传播。</label>
      <small>程序运行且联网时自动核对。重叠修改、路径、凭据或读者变化会暂停写入。</small>
      <button type="button" :disabled="busy || !consent" @click="sync('activate')">启用持续同步</button>
    </template>
    <small v-else>原件有变化或含设备信息，已保留独立副本。</small>
    <span v-if="error" role="alert">{{ error }}</span>
  </section>
</template>
<style scoped>
.link-card { display:grid; gap:10px; border-top:1px solid var(--border); padding-top:12px; min-width:0; overflow-wrap:anywhere; }
.buttons { display:flex; flex-wrap:wrap; gap:6px; }
button,input,textarea { font:inherit; background:var(--bg); border:1px solid var(--border); color:inherit; border-radius:7px; padding:6px 9px; }
pre { white-space:pre-wrap; max-height:140px; overflow:auto; }
textarea,input:not([type=checkbox]) { display:block; box-sizing:border-box; width:100%; margin-top:5px; }
small { color:var(--text-muted); }
[role=alert] { color:var(--danger); }
</style>
