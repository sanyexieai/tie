<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { Page } from '@/types'
import { useBackendStore } from '@/stores/backend'
import { backendRequest } from '@/services/backend'
import { knowledgeScope, type KnowledgeEntity } from '@/services/knowledge-catalog'
import { unsafeMetadata } from '@/services/knowledge-safety'

type Visibility = 'workspace' | 'private'
type Action = 'draft' | 'verified' | 'retired'
interface Term { field: string; op: 'eq'; value: string }
interface Evidence {
  version: number; revision: string; visibility: Visibility; contentDigest: string; pageUpdatedAt: string
  key: string; value: string; state: string; evidence: string; appliesTo: Term[][]
  transfer?: string[]; transferOptions?: string[]; requirements?: string[]
  validUntil: string | null; verifiedAt: string | null; canEdit: boolean; canVerify: boolean
}
const fields = new Map([
  ['target.platform', '目标平台'], ['project.environment', '项目环境'], ['target.environment', '目标环境'],
  ['executor.platform', '执行端平台'], ['executor.environment', '执行端环境'],
])
const labels: Record<string, string> = {
  reference: '尚未登记', draft: '待核实', verified: '已核实', expired: '已过期', changed: '正文或关联有变化', retired: '已停用',
}
const props = defineProps<{ workspaceId: string; project: KnowledgeEntity; page: Page }>()
const backend = useBackendStore()
const visibility = ref<Visibility>('private')
const record = ref<Evidence | null>(null)
const until = ref('')
const busy = ref(false)
const message = ref('')
const synced = ref(false)
const dirty = ref(false)
const opened = ref(false)
const account = computed(() => knowledgeScope(backend.profile))
const path = computed(() => '/api/v1/workspaces/' + encodeURIComponent(props.workspaceId) +
  '/pages/' + encodeURIComponent(props.page.id) + '/knowledge/' + encodeURIComponent(props.project.id) +
  '?visibility=' + visibility.value)
const disabled = computed(() => busy.value || !record.value?.canEdit || !synced.value)
let epoch = 0
onBeforeUnmount(() => { epoch++ })
watch([account, path], () => {
  epoch++
  record.value = null
  busy.value = dirty.value = synced.value = false
  message.value = until.value = ''
}, { flush: 'sync' })
watch(() => [props.page.updatedAt, props.page.title, props.page.markdown], () => {
  synced.value = false
}, { flush: 'sync' })

function localTime(iso: string | null) {
  if (!iso) return ''
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
async function matches(data: Evidence) {
  const body = JSON.stringify([props.page.title, props.page.markdown])
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
  return props.page.updatedAt === data.pageUpdatedAt && body === JSON.stringify([props.page.title, props.page.markdown])
    && data.contentDigest === Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}
async function request(action?: Action) {
  if (busy.value || !backend.connected) return
  const turn = ++epoch
  const profile = { ...backend.profile }
  message.value = ''
  busy.value = true
  try {
    const current = record.value
    let options: RequestInit = {}
    if (action) {
      if (!current?.canEdit || !synced.value || !await matches(current)) throw new Error('请先同步并刷新核实记录')
      if (turn !== epoch) return
      const { key, value, evidence, appliesTo } = current
      if (!key.trim() || !value.trim()) throw new Error('请填写同一项目内可比较的事项和结论')
      if (appliesTo.some(group => group.some(t => !t.value.trim()))) throw new Error('请补全适用条件或移除空项')
      if ([key, value, evidence, ...appliesTo.flat().map(t => t.value)].some(unsafeMetadata)) {
        throw new Error('请先移除路径、设备地址和疑似凭据')
      }
      const expires = Date.parse(until.value)
      if (action === 'verified' && (!current.canVerify || !evidence.trim() || !(expires > Date.now()))) {
        throw new Error('核实需要相应权限、核实依据和将来的有效期限')
      }
      options = { method: 'PATCH', headers: { 'If-Match': JSON.stringify(current.revision) },
        body: JSON.stringify({ key, value, appliesTo, state: action, evidence,
          ...(current.requirements ? { requirements: current.requirements } : {}),
          ...(current.transferOptions?.length ? { transfer: action === 'verified'
            ? current.requirements?.length ? [] : current.transfer?.filter(v => current.transferOptions?.includes(v)) ?? [] : [] } : {}),
          validUntil: expires > Date.now() ? new Date(expires).toISOString() : null }) }
    }
    const data = await backendRequest<Evidence>(profile, path.value, options)
    if (turn !== epoch) return
    if (data.version !== 1 || data.visibility !== visibility.value) throw new Error('当前服务不支持核实')
    const same = await matches(data)
    if (turn !== epoch) return
    record.value = data
    synced.value = same
    dirty.value = false
    until.value = localTime(data.validUntil)
    if (action) message.value = '已保存到当前工作区'
  } catch (error) {
    if (turn === epoch) message.value = error instanceof Error ? error.message : '暂时无法读取核实记录'
  } finally {
    if (turn === epoch) busy.value = false
  }
}
function read(next = visibility.value) {
  if (dirty.value && !window.confirm('重新读取会放弃表单里尚未保存的修改。继续吗？')) return
  visibility.value = next
  void request()
}
function expand() {
  opened.value = !opened.value
  if (opened.value && !record.value) read()
}
function append(group: Term[] = []) {
  const field = [...fields.keys()].find(f => !group.some(t => t.field === f))
  if (!field) return
  if (!group.length) record.value?.appliesTo.push([{ field, op: 'eq', value: '' }])
  else group.push({ field, op: 'eq', value: '' })
  dirty.value = true
}
function remove(group: Term[], index: number) {
  group.splice(index, 1)
  if (!group.length && record.value) record.value.appliesTo = record.value.appliesTo.filter(g => g.length)
  dirty.value = true
}
</script>

<template>
  <div class="proof">
    <button type="button" :aria-expanded="opened" @click="expand">
      {{ opened ? '收起核实记录' : '登记或查看核实记录' }} · {{ project.name }} · {{ project.id.slice(-6) }}
    </button>
    <template v-if="opened">
      <div class="line">
        <button type="button" :aria-pressed="visibility === 'private'" :disabled="busy" @click="read('private')">仅自己</button>
        <button v-if="project.visibility === 'workspace'" type="button" :aria-pressed="visibility === 'workspace'" :disabled="busy" @click="read('workspace')">库成员可见</button>
        <button type="button" :disabled="busy" @click="read()">重新读取</button>
        <span v-if="record">{{ labels[record.state] }}</span>
      </div>
      <p>核实记录单独保存在服务器。相同项目下，事项相同且适用条件重叠的结论会一起核对。</p>
      <p v-if="message" role="status">{{ message }}</p>
      <p v-if="record && !synced" role="alert">本页和服务器版本不一致，请完成同步后重新读取。</p>
      <fieldset v-if="record" :disabled="disabled" @input="dirty = true" @keydown.enter.prevent>
        <div class="line">
          <label>事项 <input v-model="record.key" maxlength="80" placeholder="例如 sync.git" /></label>
          <label>结论 <input v-model="record.value" maxlength="200" placeholder="例如 需要 Git" /></label>
        </div>
        <div v-for="(group, g) in record.appliesTo" :key="g" class="conditions">
          <strong>{{ g ? '或满足以下所有条件' : '满足以下所有条件' }}</strong>
          <div v-for="(term, index) in group" :key="index" class="line">
            <select v-model="term.field" aria-label="条件类型">
              <option v-for="[key, label] in fields" :key="key" :value="key" :disabled="group.some(t => t !== term && t.field === key)">{{ label }}</option>
            </select>
            <input v-model="term.value" maxlength="80" aria-label="等于" placeholder="例如 Windows" />
            <button type="button" @click="remove(group, index)">移除</button>
          </div>
          <button v-if="group.length < fields.size" type="button" @click="append(group)">并且</button>
        </div>
        <div class="line">
          <button v-if="record.appliesTo.length < 16" type="button" @click="append()">{{ record.appliesTo.length ? '或添加一组' : '添加适用条件' }}</button>
          <span v-if="!record.appliesTo.length">未限定适用条件</span>
        </div>
        <label>核实依据 <input v-model="record.evidence" maxlength="300" placeholder="例如 已在测试环境复查" /></label>
        <label>有效至 <input v-model="until" type="datetime-local" /></label>
        <div v-if="record.requirements">
          <strong>使用前需在目标设备核对</strong>
          <label><input v-model="record.requirements" type="checkbox" value="project.root.status" /> 项目目录是否匹配</label>
          <label><input v-model="record.requirements" type="checkbox" value="sync.git.status" /> Tie 进程能否使用 Git</label>
          <p>勾选只添加检查清单。实际检查仍需授权，未取得目标回执时显示为未核实。</p>
          <p v-if="record.requirements.length">保存后不再允许向群聊或其他账号的模型转交此条。</p>
        </div>
        <div v-if="record.transferOptions?.length && record.transfer && !record.requirements?.length">
          <strong>允许读者转交本版摘录</strong>
          <label v-if="record.transferOptions.includes('consult')">
            <input v-model="record.transfer" type="checkbox" value="consult" /> 可经逐次确认交给其他账号提供的模型
          </label>
          <label v-if="record.transferOptions.includes('group')">
            <input v-model="record.transfer" type="checkbox" value="group" /> 可向同一团队库内已授权的群成员展示
          </label>
          <p>点击“确认已核实”后生效。取消勾选并重新核实可停止后续转交，已读副本仍可能保留。</p>
        </div>
        <div class="line">
          <button type="button" @click="request('draft')">保存为待核实</button>
          <button v-if="record.canVerify" type="button" @click="request('verified')">确认已核实</button>
          <button v-if="!['reference','retired'].includes(record.state)" type="button" @click="request('retired')">停用本条</button>
        </div>
      </fieldset>
      <p v-if="record && !record.canVerify">当前账号可查阅，核实团队记录需要管理员权限。</p>
    </template>
  </div>
</template>

<style scoped>
.proof, fieldset, .conditions { display:grid; gap:8px; min-width:0; }
.proof { border-top:1px solid var(--border); padding-top:8px; }
fieldset { margin:0; padding:0; border:0; }
.line, label { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
input, select, button { font:inherit; color:inherit; max-width:100%; min-width:0; padding:5px 8px; border:1px solid var(--border); border-radius:6px; background:var(--bg-elevated); }
button { justify-self:start; cursor:pointer; }
button[aria-pressed=true] { color:var(--accent); border-color:currentColor; }
:disabled { cursor:default; opacity:.7; }
.conditions { padding:8px; border-left:2px solid var(--border); }
p { color:var(--text-muted); margin:0; }
p[role] { color:var(--text-primary); }
</style>
