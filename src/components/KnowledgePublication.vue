<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import KnowledgeLink from './KnowledgeLink.vue'
import { useWorkspaceStore } from '@/stores/workspace'
import { useBackendStore } from '@/stores/backend'
import { knowledgeScope } from '@/services/knowledge-catalog'
import { containsDeviceValue, markForPublication, portableTag, privateTagValue, publicationProblem, publishText, type PublicationReceipt } from '@/services/knowledge-publication'
import { pickAccountWorkspace } from '@/services/browser-backend'
import type { Page } from '@/types'

const props = defineProps<{ page: Page }>()
const emit = defineEmits<{ close: [] }>()
const store = useWorkspaceStore()
const backend = useBackendStore()
const original = { id: props.page.id, at: props.page.updatedAt, sourceId: props.page.storageSourceId, scope: knowledgeScope(backend.profile) }
const dialog = ref<HTMLDialogElement>()
const title = ref(props.page.title)
const markdown = ref(props.page.markdown)
const allow = ref(false)
const availableTags = computed(() => [...new Set(props.page.tags.filter(portableTag))])
const chosenTags = ref<string[]>([])
const options = computed(() => backend.workspaces.filter(w => w.ownerId === backend.profile.user?.id || ['editor','admin','owner'].includes(w.role ?? '')))
const targetId = ref(pickAccountWorkspace(options.value)?.id ?? '')
const target = computed(() => options.value.find(w => w.id === targetId.value))
const device = computed(() => chosenTags.value.some(privateTagValue) || containsDeviceValue(title.value + '\n' + markdown.value))
const problem = computed(() => publicationProblem(title.value, markdown.value))
const receipt = ref<PublicationReceipt>()
const notice = ref('')
const sending = ref(false)
const locked = computed(() => sending.value || !!receipt.value)
watch(targetId, () => { chosenTags.value = [] })
watch([targetId, title, markdown, chosenTags], () => { allow.value = false; notice.value = '' })
watch(() => knowledgeScope(backend.profile), () => emit('close'), { flush: 'sync' })
onMounted(() => dialog.value?.showModal())

function remind() {
  if (locked.value || knowledgeScope(backend.profile) !== original.scope) return
  markForPublication(backend.profile, props.page, true)
  notice.value = '已在此设备的「维度与标签 → 待整理」标记原页，不保存预览中的修改。'
}

async function submit() {
  const destination = target.value
  if (locked.value || !destination || problem.value || device.value && !allow.value) return
  const check = () => {
    if (!dialog.value?.open || !backend.connected || knowledgeScope(backend.profile) !== original.scope ||
        target.value?.id !== destination.id || target.value.name !== destination.name || target.value.kind !== destination.kind ||
        !store.pages.some(p => p.id === original.id && p.updatedAt === original.at && p.storageSourceId === original.sourceId)) {
      throw new Error('登录、原文或目标已变化，请重新预览')
    }
  }
  sending.value = true
  notice.value = ''
  try {
    receipt.value = await publishText({ ...backend.profile }, destination.id, JSON.stringify([original.sourceId, original.id]),
      { title: title.value, markdown: markdown.value, includeDeviceValues: allow.value, tags: chosenTags.value }, check)
    markForPublication(backend.profile, props.page, false)
    void store.syncBackendNow().catch(() => { notice.value = '已收到服务器回执，工作区列表暂未刷新。' })
  } catch (error) {
    const message = error instanceof Error ? error.message : '发布未完成'
    notice.value = message.includes('未发送正文') ? message : message + '。未确认完成，请保持内容和目标不变再次核对。'
  } finally { sending.value = false }
}
</script>
<template>
  <Teleport to="body">
    <dialog ref="dialog" class="publish-note" @cancel.prevent="!sending && emit('close')" aria-label="发布本地笔记副本">
      <form @submit.prevent="submit">
        <KnowledgeLink :page="page" :workspace-id="targetId" :receipt="receipt" />
        <h2>发布独立副本</h2>
        <small>本地原件保留。目标库会收到下方标题和正文。仅携带下方勾选的普通标签。不会发送独立关联、子页、附件、讨论和历史。默认各自保存，发布后可另行开启持续同步。</small>
        <label>目标工作区
          <select v-model="targetId" :disabled="locked">
            <option disabled value="">请选择</option>
            <option v-for="w in options" :key="w.id" :value="w.id">{{ w.name }} · {{ w.kind === 'team' ? '团队' : '个人' }}</option>
          </select>
        </label>
        <small v-if="target">{{ backend.profile.endpoint }} · {{ backend.profile.user?.email }}<br />
          {{ target?.kind === 'team' ? '该团队工作区的成员可读' : '个人工作区根页' }} · {{ targetId }}</small>
        <label>标题<input v-model="title" maxlength="200" :disabled="locked" /></label>
        <label>正文预览，可在发布前删减<textarea v-model="markdown" rows="8" :disabled="locked" /></label>
        <details v-if="availableTags.length" class="publish-tags">
          <summary>附带普通标签（已选 {{ chosenTags.length }} 项）</summary>
          <small>勾选的标签将随正文对目标读者公开，最多 30 项。之后持续同步不传标签。</small>
          <label v-for="tag in availableTags" :key="tag">
            <input v-model="chosenTags" type="checkbox" :value="tag" :disabled="locked || chosenTags.length >= 30 && !chosenTags.includes(tag)" />
            {{ tag }}
          </label>
        </details>
        <label class="warning" v-if="device"><input type="checkbox" v-model="allow" :disabled="locked" /> 已确认目标读者可以看到这些路径、设备或账号信息</label>
        <p role="alert" v-if="notice || problem">{{ notice || problem }}</p>
        <p v-if="receipt" role="status">服务器已确认 · {{ receipt.pageId }}。本地原件未变。</p>
        <div>
          <button v-if="!locked" type="button" @click="remind">提醒我稍后发布原页</button>
          <button type="button" :disabled="sending" @click="emit('close')">{{ receipt ? '完成' : '取消' }}</button>
          <button class="primary" v-if="!receipt" type="submit" :disabled="locked || !target || !!problem || (device && !allow)">
            {{ sending ? '正在核对…' : notice ? '核对并继续原操作' : '确认发布副本' }}
          </button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>
<style scoped>
.publish-note { width:min(92vw,590px); max-height:90vh; padding:24px; border:1px solid var(--border); color:var(--text); background:var(--bg-elevated); border-radius:16px; }
.publish-note::backdrop { background:rgb(0 0 0 / .38); }
form,label:not(.warning) { display:grid; gap:8px; min-width:0; }
form { gap:14px; font-size:14px; }
h2,p { margin:0; }
small { color:var(--text-muted); line-height:1.55; overflow-wrap:anywhere; }
input:not([type=checkbox]),textarea,select,button { font:inherit; border:1px solid var(--border); padding:8px; border-radius:7px; color:inherit; background:transparent; min-width:0; }
textarea { resize:vertical; }
form div { display:flex; flex-wrap:wrap; gap:10px; justify-content:flex-end; }
.publish-tags summary { cursor:pointer; color:var(--accent); }
.publish-tags label { display:flex; margin-top:6px; overflow-wrap:anywhere; }
.primary { background:var(--accent); color:white; }
button:disabled { opacity:.55; }
.warning,[role=alert] { color:var(--danger); }
</style>
