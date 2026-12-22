<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { backendService, isBackendSourceId, parseBackendWorkspaceId, type GrantRole, type ShareDetail, type ShareLinkChange } from '@/services/backend'
import { pickAccountWorkspace } from '@/services/browser-backend'
import { isEncryptedMarkdown } from '@/services/encrypted-markdown'
import { SHARE_GRANT_ROLES, roleLabel, shareWebLink } from '@/services/collab'
import { useBackendStore } from '@/stores/backend'
import { useWorkspaceStore } from '@/stores/workspace'

const props = defineProps<{ pageId: string }>()
const emit = defineEmits<{ close: []; connect: [] }>()
const store = useWorkspaceStore()
const backend = useBackendStore()
const share = ref<ShareDetail | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const pending = ref<{ message: string; confirmLabel: string; action: () => Promise<unknown> } | null>(null)

const page = computed(() => store.pages.find((item) => item.id === props.pageId) ?? null)
const ownedShare = computed(() => store.shareList.find((item) => item.mine && item.rootPageId === props.pageId) ?? null)
const syncedCopy = computed(() => Boolean(page.value && !isBackendSourceId(page.value.storageSourceId)))
const view = computed(() => share.value?.view ?? { anchors: [props.pageId], includeSubtree: false, linkDepth: 0, pins: [], excludes: [] })
const link = computed(() => share.value?.link ?? null)
const linkText = computed(() => {
  if (!link.value) return ''
  const endpoint = backend.profile.endpoint.trim()
  return endpoint ? shareWebLink(endpoint, link.value.token) : link.value.token
})

async function workspaceIdForPage() {
  if (ownedShare.value) return ownedShare.value.workspaceId
  const sourceId = page.value?.storageSourceId ?? ''
  if (isBackendSourceId(sourceId) && !store.isCollabSourceId(sourceId)) return parseBackendWorkspaceId(sourceId)
  await backend.refreshWorkspaces().catch(() => undefined)
  const personal = pickAccountWorkspace(backend.workspaces)
  if (!personal) throw new Error('服务器上的个人工作区还没有准备好')
  return personal.id
}

async function run(action: () => Promise<unknown>, fallback: string) {
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() }
  catch (reason) { error.value = reason instanceof Error ? reason.message : fallback }
  finally { busy.value = false }
}

function load() {
  if (!backend.connected || (!page.value && !ownedShare.value)) return
  return run(async () => {
    share.value = await backendService.sharePage(backend.profile, await workspaceIdForPage(), props.pageId)
  }, '创建分享链接失败')
}

function changeLink(change: ShareLinkChange, done?: string) {
  if (!share.value) return
  const id = share.value.id
  return run(async () => {
    share.value = await backendService.updateShareLink(backend.profile, id, change)
    if (done) notice.value = done
  }, '修改分享链接失败')
}

async function copyLink() {
  if (!linkText.value) return
  try {
    await navigator.clipboard.writeText(linkText.value)
    notice.value = '已复制分享链接'
  } catch {
    notice.value = '复制失败，请手动选中复制'
  }
}

function changeRole(accountId: string, role: GrantRole) {
  if (!share.value) return
  const id = share.value.id
  return run(async () => { share.value = await backendService.setShareMemberRole(backend.profile, id, accountId, role) }, '修改权限失败')
}

function ask(message: string, confirmLabel: string, action: () => Promise<unknown>) {
  pending.value = { message, confirmLabel, action }
}

function confirmPending() {
  const current = pending.value
  pending.value = null
  if (current) return run(current.action, '操作失败')
}

function remove(accountId: string, name: string) {
  if (!share.value) return
  const id = share.value.id
  ask(`不再与「${name}」共享这一页？对方会马上失去访问权限。如果对方还留着分享链接，可以顺手重置链接。`, '移除', async () => {
    await backendService.removeShareMember(backend.profile, id, accountId)
    share.value = await backendService.getShare(backend.profile, id)
  })
}

function setView(change: { includeSubtree?: boolean; linkDepth?: number }) {
  if (!share.value) return
  const id = share.value.id
  return run(async () => {
    share.value = await backendService.updateShareView(backend.profile, id, change)
    notice.value = '已更新分享出去的视图'
  }, '修改分享范围失败')
}

function resetLink() {
  ask('重置后旧链接马上失效，已经加入的人不受影响。', '重置链接', async () => {
    if (share.value) share.value = await backendService.updateShareLink(backend.profile, share.value.id, { reset: true })
    notice.value = '已生成新链接'
  })
}

function stopSharing() {
  if (!share.value) return
  const id = share.value.id
  ask('停止分享后链接作废，所有人都会失去访问权限。', '停止分享', async () => {
    await backendService.deleteShare(backend.profile, id)
    void store.refreshTeamPages()
    emit('close')
  })
}

onMounted(() => { void load() })
</script>

<template>
  <div class="share-backdrop" @click.self="emit('close')">
    <section class="share-dialog" role="dialog" aria-labelledby="share-title">
      <header>
        <h2 id="share-title">分享「{{ page?.title || ownedShare?.title || '无标题' }}」</h2>
        <button type="button" @click="emit('close')">关闭</button>
      </header>
      <p v-if="!backend.connected" class="share-note">分享需要先登录服务器。<button type="button" @click="emit('connect')">登录服务器</button></p>
      <template v-else>
        <p v-if="busy && !share" class="share-note">正在创建分享链接…</p>
        <template v-if="share">
          <h3>分享链接</h3>
          <template v-if="link">
            <div class="link-row">
              <div class="share-link" role="textbox" aria-readonly="true" aria-label="分享链接">{{ linkText }}</div>
              <button type="button" class="primary" @click="copyLink">复制链接</button>
            </div>
            <div class="permission-row">
              <label>
                <span>在 Tie 里加入的人</span>
                <select :value="link.role" :disabled="busy" aria-label="通过链接加入的人的权限" @change="changeLink({ role: ($event.target as HTMLSelectElement).value as GrantRole }, '已更新，之后加入的人按新权限')">
                  <option v-for="role in SHARE_GRANT_ROLES" :key="role" :value="role">{{ roleLabel(role) }}</option>
                </select>
              </label>
              <span class="link-actions">
                <button type="button" :disabled="busy" @click="resetLink">重置</button>
                <button type="button" :disabled="busy" @click="changeLink({ enabled: false }, '链接已关闭')">关闭链接</button>
              </span>
            </div>
            <div class="tree-action-menu share-rules" role="group" aria-label="分享出去的视图">
              <button type="button" class="rule" :class="{ active: view.includeSubtree }" :disabled="busy" @click="setView({ includeSubtree: !view.includeSubtree })">{{ view.includeSubtree ? '✓ ' : '' }}包含子页面</button>
              <button type="button" class="rule" :class="{ active: view.linkDepth > 0 }" :disabled="busy" @click="setView({ linkDepth: view.linkDepth > 0 ? 0 : 1 })">{{ view.linkDepth > 0 ? '✓ ' : '' }}引用页面</button>
            </div>
            <p class="share-note">
              对方看到的就是这一套视图，浏览器打开和在 Tie 里加入的范围相同。登录同一台服务器后，也可以把链接粘贴到侧栏「团队」旁的 ⤓ 加入协作，再在下面单独调整每个人的权限。
            </p>
          </template>
          <div v-else class="link-row">
            <span class="share-note">链接已关闭，已经加入的人不受影响。</span>
            <button type="button" :disabled="busy" @click="changeLink({ enabled: true }, '已重新开启链接')">开启链接</button>
          </div>
          <p v-if="notice" class="share-notice" role="status">{{ notice }}</p>

          <h3>已加入 <small>{{ share.members.length }} 人</small></h3>
          <ul class="member-list">
            <li>
              <span class="member-name">{{ backend.profile.user?.name || '我' }} <small>（我）</small></span>
              <span class="member-role">所有者</span>
            </li>
            <li v-for="member in share.members" :key="member.accountId">
              <span class="member-name">{{ member.name }} <small v-if="member.email">{{ member.email }}</small></span>
              <select :value="member.role" :disabled="busy" :aria-label="`${member.name} 的权限`" @change="changeRole(member.accountId, ($event.target as HTMLSelectElement).value as GrantRole)">
                <option v-for="role in SHARE_GRANT_ROLES" :key="role" :value="role">{{ roleLabel(role) }}</option>
              </select>
              <button type="button" :disabled="busy" @click="remove(member.accountId, member.name)">移除</button>
            </li>
          </ul>

          <p class="share-note">有「可编辑」权限的人改动会直接写回你的页面。视图里新出现的子页面或引用，也会一起出现在分享里。</p>
          <p v-if="syncedCopy" class="share-note">这一页在本机目录里，分享的是服务器上同步的那份；本机的修改同步之后对方才能看到。</p>
          <p v-if="page && isEncryptedMarkdown(page.markdown)" class="share-note">这是加密页面，对方需要页面密码才能看到正文。</p>

          <div v-if="pending" class="share-confirm" role="alertdialog">
            <p>{{ pending.message }}</p>
            <span>
              <button type="button" @click="pending = null">取消</button>
              <button type="button" class="danger" @click="confirmPending">{{ pending.confirmLabel }}</button>
            </span>
          </div>
          <footer v-else>
            <button type="button" class="danger" :disabled="busy" @click="stopSharing">停止分享</button>
          </footer>
        </template>
        <p v-if="error" class="share-error" role="alert">{{ error }}</p>
      </template>
    </section>
  </div>
</template>

<style scoped>
.share-backdrop { position: fixed; inset: 0; background: rgba(44, 41, 37, .35); display: grid; place-items: center; z-index: 40; }
.share-dialog { width: min(36rem, calc(100vw - 2rem)); max-height: calc(100vh - 2rem); overflow: auto; background: var(--bg-elevated); color: var(--text); border: 1px solid var(--border-strong); border-radius: 12px; padding: 1rem 1.1rem 1.2rem; }
header, footer { display: flex; justify-content: space-between; gap: .5rem; align-items: center; }
footer { margin-top: 1rem; justify-content: flex-end; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: 1rem 0 .4rem; font-size: .92rem; }
h3 small { color: var(--text-muted); font-weight: 400; }
input { font: inherit; color: var(--text); background: var(--bg-main); border: 1px solid var(--border-strong); border-radius: 8px; padding: .3rem .5rem; }
select { background-color: var(--bg-main); border-radius: 8px; }
.link-row, .permission-row { display: flex; align-items: center; gap: .5rem; margin-bottom: .45rem; }
.permission-row { flex-wrap: wrap; }
.link-row input, .share-link { flex: 1; min-width: 0; }
.share-link { padding: .3rem .5rem; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-main); word-break: break-all; user-select: all; line-height: 1.45; }
.permission-row label { display: flex; align-items: center; gap: .45rem; min-width: 0; color: var(--text-secondary); font-size: .86rem; }
.permission-row select { flex: 0 0 auto; width: auto; }
.link-actions { display: flex; gap: .4rem; margin-left: auto; }
.share-note { color: var(--text-muted); font-size: .84rem; line-height: 1.6; }
.share-notice { color: var(--text-secondary); font-size: .84rem; }
.share-error { color: var(--danger); }
.share-confirm { margin-top: 1rem; padding: .6rem .7rem; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-muted); }
.share-confirm p { margin: 0 0 .5rem; font-size: .86rem; line-height: 1.6; }
.share-confirm span { display: flex; justify-content: flex-end; gap: .4rem; }
.member-list { list-style: none; margin: 0; padding: 0; display: grid; gap: .35rem; }
.member-list li { display: flex; align-items: center; gap: .5rem; }
.member-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.member-name small { color: var(--text-muted); margin-left: .3rem; }
.member-role { color: var(--text-secondary); font-size: .85rem; }
button:not(.rule) { font: inherit; border: 1px solid var(--border-strong); background: var(--bg-muted); color: var(--text); border-radius: 8px; padding: .3rem .65rem; cursor: pointer; }
.share-rules { position: static; top: auto; right: auto; width: max-content; margin: .15rem 0 .7rem; box-shadow: none; }
button.primary { background: var(--accent, var(--text)); color: var(--bg-elevated); border-color: transparent; }
button.danger { color: var(--danger); }
</style>
