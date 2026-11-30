<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { backendService, type GrantRole, type InviteInput, type InviteRecord } from '@/services/backend'
import { formatExpiry, inviteLink, roleLabel } from '@/services/collab'
import { useBackendStore } from '@/stores/backend'

const props = defineProps<{ kind: 'team' | 'share'; targetId: string; roles: GrantRole[] }>()
const backend = useBackendStore()
const role = ref<GrantRole>(props.roles.includes('editor') ? 'editor' : props.roles[0]!)
const days = ref(7)
const uses = ref<number | null>(1)
const email = ref('')
const pending = ref<InviteRecord[]>([])
const created = ref<{ link: string | null; code: string } | null>(null)
const notice = ref('')
const error = ref('')
const busy = ref(false)

async function load() {
  try {
    pending.value = props.kind === 'team'
      ? await backendService.listTeamInvites(backend.profile, props.targetId)
      : await backendService.listShareInvites(backend.profile, props.targetId)
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '读取邀请失败'
  }
}

async function create(input: InviteInput) {
  return props.kind === 'team'
    ? backendService.createTeamInvite(backend.profile, props.targetId, input)
    : backendService.createShareInvite(backend.profile, props.targetId, input)
}

async function createLink() {
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const result = await create({ type: 'link', role: role.value, days: days.value, maxUses: uses.value })
    if (result.token) created.value = { link: inviteLink(result.token), code: result.token }
    await load()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '生成邀请链接失败'
  } finally {
    busy.value = false
  }
}

async function sendEmail() {
  const address = email.value.trim()
  if (!address) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await create({ type: 'email', role: role.value, email: address })
    notice.value = `已向 ${address} 发出邀请。对方用这个邮箱登录同一台服务器后，会在侧栏看到并自己决定是否接受。`
    email.value = ''
    await load()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '发送邀请失败'
  } finally {
    busy.value = false
  }
}

async function revoke(invite: InviteRecord) {
  error.value = ''
  try {
    await backendService.revokeInvite(backend.profile, invite.id)
    await load()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '撤回失败'
  }
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    notice.value = '已复制'
  } catch {
    notice.value = '复制失败，请手动选中复制'
  }
}

onMounted(load)
watch(() => props.targetId, load)
</script>

<template>
  <section class="invite-panel" aria-label="邀请">
    <h3>邀请</h3>
    <label class="invite-row">
      <span>权限</span>
      <select v-model="role">
        <option v-for="item in props.roles" :key="item" :value="item">{{ roleLabel(item) }}</option>
      </select>
    </label>
    <div class="invite-block">
      <div class="invite-row">
        <span>邀请链接</span>
        <select v-model.number="days" aria-label="有效期">
          <option :value="1">1 天内有效</option>
          <option :value="7">7 天内有效</option>
          <option :value="30">30 天内有效</option>
        </select>
        <select v-model="uses" aria-label="可用次数">
          <option :value="1">只能用 1 次</option>
          <option :value="10">最多 10 人</option>
          <option :value="null">不限人数</option>
        </select>
        <button type="button" :disabled="busy" @click="createLink">生成</button>
      </div>
      <div v-if="created" class="invite-result">
        <template v-if="created.link">
          <input :value="created.link" readonly aria-label="邀请链接" @focus="($event.target as HTMLInputElement).select()">
          <button type="button" @click="copy(created.link)">复制链接</button>
        </template>
        <template v-else>
          <input :value="created.code" readonly aria-label="邀请码" @focus="($event.target as HTMLInputElement).select()">
          <button type="button" @click="copy(created.code)">复制邀请码</button>
        </template>
        <p class="invite-hint">只显示这一次。对方需要登录同一台服务器{{ created.link ? '后打开链接' : '，在侧栏「用邀请加入」里粘贴邀请码' }}。</p>
      </div>
    </div>
    <form class="invite-row" @submit.prevent="sendEmail">
      <span>按邮箱</span>
      <input v-model="email" type="email" placeholder="对方的完整邮箱" autocomplete="off">
      <button type="submit" :disabled="busy || !email.trim()">发送邀请</button>
    </form>
    <p v-if="notice" class="invite-hint" role="status">{{ notice }}</p>
    <p v-if="error" class="invite-error" role="alert">{{ error }}</p>
    <ul v-if="pending.length" class="invite-pending">
      <li v-for="item in pending" :key="item.id">
        <span>{{ item.type === 'email' ? item.email : '邀请链接' }} · {{ roleLabel(item.role) }}
          <small>{{ item.type === 'link' ? (item.maxUses ? `已用 ${item.uses}/${item.maxUses}` : `已用 ${item.uses} 次`) + ' · ' : '' }}{{ formatExpiry(item.expiresAt) }}</small>
        </span>
        <button type="button" @click="revoke(item)">撤回</button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.invite-panel { margin-top: 1rem; padding-top: .8rem; border-top: 1px solid var(--border); }
h3 { margin: 0 0 .5rem; font-size: .92rem; }
.invite-row { display: flex; align-items: center; gap: .4rem; margin: .45rem 0; font-size: .85rem; color: var(--text-secondary); }
.invite-row > span { flex: none; width: 4.5rem; }
.invite-row input { flex: 1; min-width: 0; }
.invite-block { margin: .45rem 0; }
.invite-result { display: flex; flex-wrap: wrap; gap: .4rem; margin: .3rem 0 0 4.9rem; }
.invite-result input { flex: 1; min-width: 0; }
.invite-hint { margin: .3rem 0; color: var(--text-muted); font-size: .8rem; flex-basis: 100%; }
.invite-error { margin: .3rem 0; color: var(--danger); font-size: .82rem; }
.invite-pending { list-style: none; margin: .5rem 0 0; padding: 0; display: grid; gap: .3rem; font-size: .84rem; }
.invite-pending li { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
.invite-pending small { color: var(--text-muted); margin-left: .3rem; }
input, select { font: inherit; color: var(--text); background: var(--bg-main); border: 1px solid var(--border-strong); border-radius: 8px; padding: .3rem .5rem; }
button { font: inherit; border: 1px solid var(--border-strong); background: var(--bg-muted); color: var(--text); border-radius: 8px; padding: .3rem .65rem; cursor: pointer; white-space: nowrap; }
</style>
