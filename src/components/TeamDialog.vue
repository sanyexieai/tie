<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import InvitePanel from '@/components/InvitePanel.vue'
import { backendService, type CollabMember, type GrantRole } from '@/services/backend'
import { TEAM_GRANT_ROLES, roleLabel } from '@/services/collab'
import { useBackendStore } from '@/stores/backend'
import { useWorkspaceStore } from '@/stores/workspace'

const props = defineProps<{ workspaceId: string }>()
const emit = defineEmits<{ close: [] }>()
const backend = useBackendStore()
const store = useWorkspaceStore()
const members = ref<CollabMember[]>([])
const error = ref('')
const busy = ref(false)

const team = computed(() => backend.workspaces.find((item) => item.id === props.workspaceId) ?? null)
const myRole = computed(() => team.value?.role ?? null)
const canManage = computed(() => myRole.value === 'owner' || myRole.value === 'admin')
const grantable = computed(() => TEAM_GRANT_ROLES.filter((role) => role !== 'admin' || myRole.value === 'owner'))

function canManageMember(member: CollabMember) {
  if (member.self || member.role === 'owner') return false
  if (myRole.value === 'owner') return true
  return myRole.value === 'admin' && member.role !== 'admin'
}

async function load() {
  error.value = ''
  try { members.value = await backendService.listTeamMembers(backend.profile, props.workspaceId) }
  catch (reason) { error.value = reason instanceof Error ? reason.message : '读取成员失败' }
}

async function afterMembershipChange() {
  await backend.refreshWorkspaces().catch(() => undefined)
  await store.refreshTeamPages()
}

async function run(action: () => Promise<unknown>, fallback: string) {
  busy.value = true
  error.value = ''
  try { await action() }
  catch (reason) { error.value = reason instanceof Error ? reason.message : fallback }
  finally { busy.value = false }
}

function changeRole(member: CollabMember, role: GrantRole) {
  return run(async () => { members.value = await backendService.setTeamMemberRole(backend.profile, props.workspaceId, member.accountId, role) }, '修改角色失败')
}

interface PendingAction {
  message: string
  confirmLabel: string
  danger?: boolean
  input?: { label: string; value: string; required?: string }
  action: (text: string) => Promise<unknown>
  fallback: string
}
const pending = ref<PendingAction | null>(null)
const pendingText = ref('')
const pendingReady = computed(() => {
  const input = pending.value?.input
  if (!input) return true
  const text = pendingText.value.trim()
  return input.required ? text === input.required : Boolean(text)
})

function ask(action: PendingAction) {
  error.value = ''
  pendingText.value = action.input?.value ?? ''
  pending.value = action
}

function confirmPending() {
  const current = pending.value
  if (!current || !pendingReady.value) return
  const text = pendingText.value.trim()
  pending.value = null
  return run(() => current.action(text), current.fallback)
}

function remove(member: CollabMember) {
  ask({
    message: `把「${member.name}」移出团队？对方会马上失去访问权限，之前复制到自己「我的页面」的副本仍会保留。`,
    confirmLabel: '移除',
    danger: true,
    fallback: '移除失败',
    action: async () => {
      await backendService.removeTeamMember(backend.profile, props.workspaceId, member.accountId)
      await load()
    },
  })
}

function transfer(member: CollabMember) {
  ask({
    message: `把团队转让给「${member.name}」？转让后你会变成管理员，不能再删除团队。`,
    confirmLabel: '转让',
    danger: true,
    fallback: '转让失败',
    action: async () => {
      members.value = await backendService.transferTeam(backend.profile, props.workspaceId, member.accountId)
      await afterMembershipChange()
    },
  })
}

function rename() {
  ask({
    message: '新的团队名称',
    confirmLabel: '保存',
    input: { label: '团队名称', value: team.value?.name ?? '' },
    fallback: '重命名失败',
    action: async (name) => {
      if (name === team.value?.name) return
      await backendService.renameTeam(backend.profile, props.workspaceId, name)
      await afterMembershipChange()
    },
  })
}

function leave() {
  const self = members.value.find((item) => item.self)
  if (!self) return
  ask({
    message: `退出团队「${team.value?.name}」？退出后要重新被邀请才能回来。`,
    confirmLabel: '退出团队',
    danger: true,
    fallback: '退出失败',
    action: async () => {
      await backendService.removeTeamMember(backend.profile, props.workspaceId, self.accountId)
      await afterMembershipChange()
      emit('close')
    },
  })
}

function destroy() {
  const name = team.value?.name ?? ''
  ask({
    message: `删除团队会删掉团队里的所有页面，所有成员都会失去访问权限，无法恢复。请输入团队名称「${name}」确认：`,
    confirmLabel: '删除团队',
    danger: true,
    input: { label: '团队名称', value: '', required: name },
    fallback: '删除失败',
    action: async () => {
      await backendService.deleteTeam(backend.profile, props.workspaceId, name)
      await afterMembershipChange()
      emit('close')
    },
  })
}

onMounted(load)
</script>

<template>
  <div class="team-backdrop" @click.self="emit('close')">
    <section class="team-dialog" role="dialog" aria-labelledby="team-title">
      <header>
        <h2 id="team-title">团队「{{ team?.name ?? '' }}」</h2>
        <button type="button" @click="emit('close')">关闭</button>
      </header>
      <p class="team-note">你的角色：{{ roleLabel(myRole) }}。团队页面属于团队，成员按角色访问。</p>
      <h3>成员 <small>{{ members.length }} 人</small></h3>
      <ul class="member-list">
        <li v-for="member in members" :key="member.accountId">
          <span class="member-name">{{ member.name }}<small v-if="member.self">（我）</small><small v-if="member.email">{{ member.email }}</small></span>
          <select
            v-if="canManageMember(member)"
            :value="member.role"
            :disabled="busy"
            :aria-label="`${member.name} 的角色`"
            @change="changeRole(member, ($event.target as HTMLSelectElement).value as GrantRole)"
          >
            <option v-for="role in grantable" :key="role" :value="role">{{ roleLabel(role) }}</option>
            <option v-if="!grantable.includes(member.role as GrantRole)" :value="member.role" disabled>{{ roleLabel(member.role) }}</option>
          </select>
          <span v-else class="member-role">{{ roleLabel(member.role) }}</span>
          <button v-if="myRole === 'owner' && !member.self" type="button" :disabled="busy" @click="transfer(member)">转让</button>
          <button v-if="canManageMember(member)" type="button" :disabled="busy" @click="remove(member)">移除</button>
        </li>
      </ul>
      <InvitePanel v-if="canManage" kind="team" :target-id="props.workspaceId" :roles="grantable" />
      <details class="team-roles">
        <summary>各角色能做什么</summary>
        <ul>
          <li><strong>只读</strong>：看页面、复制到我的页面</li>
          <li><strong>可评论</strong>：在只读基础上评论、处理意见</li>
          <li><strong>可编辑</strong>：新建、编辑、移动、删除页面</li>
          <li><strong>管理员</strong>：在可编辑基础上邀请和移除成员、改角色（不能动所有者和其他管理员）、改团队名</li>
          <li><strong>所有者</strong>：全部权限，另外可以设置管理员、转让和删除团队</li>
        </ul>
      </details>
      <p v-if="error" class="team-error" role="alert">{{ error }}</p>
      <form v-if="pending" class="team-confirm" role="alertdialog" @submit.prevent="confirmPending">
        <p>{{ pending.message }}</p>
        <input v-if="pending.input" v-model="pendingText" :aria-label="pending.input.label" maxlength="80" autofocus @keydown.esc="pending = null" />
        <span>
          <button type="button" @click="pending = null">取消</button>
          <button type="submit" :class="{ danger: pending.danger }" :disabled="busy || !pendingReady">{{ pending.confirmLabel }}</button>
        </span>
      </form>
      <footer v-else>
        <button v-if="canManage" type="button" :disabled="busy" @click="rename">重命名</button>
        <button v-if="myRole !== 'owner'" type="button" :disabled="busy" @click="leave">退出团队</button>
        <button v-if="myRole === 'owner'" type="button" class="danger" :disabled="busy" @click="destroy">删除团队</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.team-backdrop { position: fixed; inset: 0; z-index: 40; display: grid; place-items: center; background: rgba(44, 41, 37, .35); }
.team-dialog { width: min(36rem, calc(100vw - 2rem)); max-height: calc(100vh - 2rem); overflow: auto; padding: 1rem 1.1rem 1.2rem; border: 1px solid var(--border-strong); border-radius: 12px; background: var(--bg-elevated); color: var(--text); }
header, footer { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
footer { justify-content: flex-end; margin-top: 1rem; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: 1rem 0 .4rem; font-size: .92rem; }
h3 small { color: var(--text-muted); font-weight: 400; }
.team-note { color: var(--text-muted); font-size: .84rem; }
.team-error { color: var(--danger); }
.member-list { list-style: none; margin: 0; padding: 0; display: grid; gap: .35rem; }
.member-list li { display: flex; align-items: center; gap: .5rem; }
.member-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.member-name small { margin-left: .3rem; color: var(--text-muted); }
.member-role { color: var(--text-secondary); font-size: .85rem; }
.team-roles { margin-top: 1rem; color: var(--text-secondary); font-size: .84rem; }
.team-roles ul { margin: .4rem 0 0; padding-left: 1.2rem; line-height: 1.7; }
select { font: inherit; color: var(--text); background: var(--bg-main); border: 1px solid var(--border-strong); border-radius: 8px; padding: .3rem .5rem; }
button { font: inherit; border: 1px solid var(--border-strong); background: var(--bg-muted); color: var(--text); border-radius: 8px; padding: .3rem .65rem; cursor: pointer; }
button.danger { color: var(--danger); }
button:disabled { opacity: .5; cursor: default; }
.team-confirm { margin-top: 1rem; padding: .6rem .7rem; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-muted); }
.team-confirm p { margin: 0 0 .5rem; font-size: .86rem; line-height: 1.6; }
.team-confirm input { box-sizing: border-box; width: 100%; margin-bottom: .5rem; font: inherit; color: var(--text); background: var(--bg-main); border: 1px solid var(--border-strong); border-radius: 8px; padding: .3rem .5rem; }
.team-confirm span { display: flex; justify-content: flex-end; gap: .4rem; }
</style>
