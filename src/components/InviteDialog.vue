<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { backendService, type ReceivedInvite } from '@/services/backend'
import { roleLabel } from '@/services/collab'
import { useBackendStore } from '@/stores/backend'
import { useWorkspaceStore } from '@/stores/workspace'

const props = defineProps<{ token: string }>()
const emit = defineEmits<{ close: []; connect: [] }>()
const backend = useBackendStore()
const store = useWorkspaceStore()
const invite = ref<ReceivedInvite | null>(null)
const error = ref('')
const busy = ref(false)

async function load() {
  invite.value = null
  error.value = ''
  if (!backend.connected) return
  try { invite.value = await backendService.previewInviteLink(backend.profile, props.token) }
  catch (reason) { error.value = reason instanceof Error ? reason.message : '邀请链接无效或已过期' }
}

async function accept() {
  busy.value = true
  error.value = ''
  try {
    const result = await backendService.acceptInviteLink(backend.profile, props.token)
    await backend.refreshWorkspaces().catch(() => undefined)
    await store.refreshTeamPages()
    if (result.kind === 'share' && result.rootPageId) await store.openSharedPage(result.workspaceId, result.rootPageId)
    else {
      const first = store.tree.find((node) => node.storageSourceId === `backend:${result.workspaceId}`)
      if (first) store.openPage(first.id)
    }
    emit('close')
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '加入失败'
  } finally {
    busy.value = false
  }
}

onMounted(load)
watch(() => [backend.connected, props.token], load)
</script>

<template>
  <div class="invite-backdrop" @click.self="emit('close')">
    <section class="invite-dialog" role="dialog" aria-labelledby="invite-title">
      <h2 id="invite-title">邀请</h2>
      <template v-if="!backend.connected">
        <p>这个邀请来自服务器上的团队或分享。先登录同一台服务器，再接受邀请。</p>
        <footer>
          <button type="button" @click="emit('close')">以后再说</button>
          <button type="button" class="primary" @click="emit('connect')">登录服务器</button>
        </footer>
      </template>
      <template v-else-if="invite">
        <p>
          <strong>{{ invite.invitedBy }}</strong> 邀请你以「{{ roleLabel(invite.role) }}」身份
          {{ invite.kind === 'team' ? '加入团队' : '协作页面' }}「<strong>{{ invite.name }}</strong>」。
        </p>
        <p class="invite-note">{{ invite.kind === 'team' ? '接受后团队会出现在侧栏「团队」下面。' : '接受后页面会出现在侧栏「与我共享」下面，包含它的子页面。' }}</p>
        <p v-if="error" class="invite-error" role="alert">{{ error }}</p>
        <footer>
          <button type="button" @click="emit('close')">不了</button>
          <button type="button" class="primary" :disabled="busy" @click="accept">接受</button>
        </footer>
      </template>
      <template v-else>
        <p v-if="error" class="invite-error" role="alert">{{ error }}</p>
        <p v-else>正在读取邀请…</p>
        <footer><button type="button" @click="emit('close')">关闭</button></footer>
      </template>
    </section>
  </div>
</template>

<style scoped>
.invite-backdrop { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; background: rgba(44, 41, 37, .35); }
.invite-dialog { width: min(26rem, calc(100vw - 2rem)); padding: 1.1rem 1.2rem; border: 1px solid var(--border-strong); border-radius: 12px; background: var(--bg-elevated); color: var(--text); }
h2 { margin: 0 0 .6rem; font-size: 1.05rem; }
p { margin: .5rem 0; line-height: 1.6; }
.invite-note { color: var(--text-muted); font-size: .85rem; }
.invite-error { color: var(--danger); }
footer { display: flex; justify-content: flex-end; gap: .5rem; margin-top: 1rem; }
button { font: inherit; border: 1px solid var(--border-strong); background: var(--bg-muted); color: var(--text); border-radius: 8px; padding: .35rem .8rem; cursor: pointer; }
button.primary { background: var(--accent-soft); }
</style>
