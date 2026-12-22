<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import TieSelect from '@/components/TieSelect.vue'
import { useBackendStore } from '@/stores/backend'
import { useWorkspaceStore } from '@/stores/workspace'
import { backendService, isBackendSourceId, parseBackendWorkspaceId } from '@/services/backend'
import {
  configureAgentMcp, ensureAgentMcpEnvironment, fetchAgentMcpStatus, loadCodexMcpPreference,
  saveCodexMcpPreference, verifyAgentMcp, type AgentClientId, type AgentMcpEnvironment, type AgentMcpStatus,
} from '@/services/codex-mcp'
import { buildMcpHandoffPrompt } from '@/services/mcp-handoff'
import { checkHttpMcpAddress, verifyHttpMcp, type McpVerification } from '@/services/mcp-connection'
import { getPlatformType, supportsAgentSkills } from '@/services/platform'

const emit = defineEmits<{ close: [] }>()
const backend = useBackendStore()
const store = useWorkspaceStore()
const preference = loadCodexMcpPreference()
const status = ref<AgentMcpStatus | null>(null)
const mode = ref<'http' | 'local'>(backend.connected || !supportsAgentSkills.value ? 'http' : 'local')
const selectedClients = ref<AgentClientId[]>(preference.clients ?? [])
let clientsInitialized = false
const sourceId = ref<string | null>(preference.sourceId)
const workspaceId = ref('')
const mcpUrl = ref('')
const token = ref('')
const checking = ref(false)
const busy = ref(false)
const copying = ref(false)
const copied = ref(false)
const notice = ref('')
const error = ref('')
const verification = ref<McpVerification | null>(null)
const configuredClients = ref<AgentClientId[]>([])
const environment = ref<AgentMcpEnvironment | null>(null)
const fallbackPrompt = ref(false)
let alive = true
let accountGeneration = 0

const sources = computed(() => store.allSources.filter((source) => (
  supportsAgentSkills.value && ['local', 'smb'].includes(source.kind)
  && !source.temporary && source.available !== false && Boolean(source.path)
)))
const selectedSource = computed(() => sources.value.find((source) => source.id === sourceId.value))
const sourceOptions = computed(() => [
  { value: null as string | null, label: mode.value === 'http' ? '不配置本地备用' : '请选择本地工作区' },
  ...sources.value.map((source) => ({ value: source.id as string | null, label: source.name })),
])
const workspaceOptions = computed(() => backend.workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name })))
const availableClients = computed(() => status.value?.clients.filter((client) => client.detected || client.configured) ?? [])
const cloudAvailable = computed(() => Boolean(backend.connected && backend.mcp?.enabled && backend.mcp.running && backend.mcp.url))
const cloudProblem = computed(() => {
  if (!backend.connected) return ''
  if (!backend.mcp) return '无法确认服务器 MCP 状态，请检查服务器连接后重试'
  if (!backend.mcp.enabled) return '服务器尚未开启 HTTP MCP，请管理员在后台服务中启用'
  if (!backend.mcp.running || !backend.mcp.url) return '服务器 HTTP MCP 未正常运行，请检查后台服务'
  return ''
})
const canConfigure = computed(() => supportsAgentSkills.value)
const waiting = computed(() => checking.value || busy.value || copying.value)
const needsFallbackConfirmation = computed(() => mode.value === 'local' && selectedClients.value.some((id) => (
  status.value?.clients.some((client) => client.id === id && (client.mode === 'http' || client.fallbackRequired))
)))
const summary = computed(() => {
  if (checking.value) return '正在检查客户端、服务器和授权…'
  if (mode.value === 'http') return canConfigure.value
    ? '云端 HTTP 直连 · 本地备用需要对应同一云端工作区'
    : '远程接入 · 无需安装 Tie，使用服务器地址和 MCP 令牌'
  if (!selectedSource.value) return '本地接入需要一个可用的本地工作区'
  return backend.connected ? '云端当前不可用，可确认使用本地工作区' : '未连接云端 · 使用本地工作区'
})
const hasConnectionInput = computed(() => mode.value === 'local'
  ? Boolean(selectedSource.value && status.value?.serverPath)
  : Boolean(mcpUrl.value.trim()))
const handoff = computed(() => {
  if (mode.value === 'http') return mcpUrl.value.trim()
    ? buildMcpHandoffPrompt({ mode: 'http', mcpUrl: mcpUrl.value.trim(),
      workspaceId: environment.value?.workspaceId || (backend.connected ? workspaceId.value || undefined : verification.value?.workspaceId),
      environmentFile: environment.value?.environmentFile,
      alreadyConfigured: configuredClients.value.length > 0 }) : ''
  if (!selectedSource.value || !status.value?.serverPath) return ''
  return buildMcpHandoffPrompt({
    mode: 'local', workspaceName: selectedSource.value.name, workspacePath: selectedSource.value.path,
    cliPath: status.value.serverPath,
  })
})
const canCopy = computed(() => Boolean(handoff.value) && (mode.value === 'local' || !backend.connected || cloudAvailable.value))

function chooseWorkspace() {
  if (!sources.value.some((source) => source.id === sourceId.value)) {
    sourceId.value = sources.value.find((source) => source.id === store.defaultStorageSourceId)?.id ?? sources.value[0]?.id ?? null
  }
  if (!backend.workspaces.some((workspace) => workspace.id === workspaceId.value)) {
    const mapped = sourceId.value ? backendService.workspaceMapping(sourceId.value) : null
    const activeSource = store.activeStorageSourceId
    workspaceId.value = (activeSource && isBackendSourceId(activeSource) ? parseBackendWorkspaceId(activeSource) : null)
      ?? (backend.workspaces.some((workspace) => workspace.id === mapped) ? mapped : null)
      ?? backend.workspaces.find((workspace) => workspace.default)?.id ?? backend.workspaces[0]?.id ?? ''
  }
}

function resetResult() {
  environment.value = null
  verification.value = null
  configuredClients.value = []
  error.value = ''
  notice.value = ''
  copied.value = false
  fallbackPrompt.value = false
}

watch([mode, sourceId, workspaceId, mcpUrl, token], resetResult, { flush: 'sync' })
watch(() => `${backend.profile.endpoint}\n${backend.profile.user?.id ?? ''}`, () => {
  accountGeneration += 1
  token.value = ''
  workspaceId.value = ''
  mcpUrl.value = ''
  resetResult()
  void checkAvailability()
})

async function checkAvailability() {
  if (checking.value) return
  const generation = accountGeneration
  checking.value = true
  error.value = ''
  try {
    if (canConfigure.value) {
      status.value = await fetchAgentMcpStatus()
      const availableIds = availableClients.value.map((client) => client.id)
      selectedClients.value = !clientsInitialized && preference.clients === undefined
        ? availableIds : selectedClients.value.filter((id) => availableIds.includes(id))
      clientsInitialized = true
    }
    if (backend.connected) {
      await backend.refreshMcp()
      if (!backend.workspaces.length) await backend.refreshWorkspaces()
    }
    if (!alive || generation !== accountGeneration) return
    chooseWorkspace()
    if (cloudAvailable.value) {
      mcpUrl.value = backend.mcp!.url!
      mode.value = 'http'
    } else if (canConfigure.value && selectedSource.value) {
      mode.value = 'local'
    } else {
      mode.value = 'http'
      mcpUrl.value ||= `${backend.profile.endpoint.replace(/\/$/, '')}/mcp`
    }
  } catch {
    if (!alive || generation !== accountGeneration) return
    chooseWorkspace()
    mode.value = canConfigure.value && selectedSource.value ? 'local' : 'http'
    error.value = '检查未完成，请确认服务器连接；已有云端配置不会自动改为本地。'
  } finally { checking.value = false }
}

function clientState(id: AgentClientId) {
  const client = status.value?.clients.find((item) => item.id === id)
  if (checking.value) return '检查中…'
  if (client?.configured) return `${client.mode === 'http' ? 'HTTP' : client.fallbackRequired ? '本机桥接，云端优先' : '本地'} 配置已存在${client.backupAvailable ? ' · 有本地备用' : ''}`
  return client?.error ?? (client?.detected ? '待配置' : '未发现配置')
}

function toggleClient(id: AgentClientId) {
  selectedClients.value = selectedClients.value.includes(id)
    ? selectedClients.value.filter((client) => client !== id) : [...selectedClients.value, id]
  fallbackPrompt.value = false
}

async function recoverPendingLocalChanges() {
  if (mode.value !== 'http') return
  const localClients = status.value?.clients.filter((client) => selectedClients.value.includes(client.id) && client.mode === 'local') ?? []
  if (!localClients.length) return
  if (!backend.connected) throw new Error('请先登录服务器并同步原本地工作区，再切回云端。')
  const pathKey = (path: string) => {
    const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
    return getPlatformType() === 'windows' ? normalized.toLowerCase() : normalized
  }
  const originalPaths = new Set(localClients.map((client) => client.workspacePath && pathKey(client.workspacePath)))
  const originalSources = sources.value.filter((source) => originalPaths.has(pathKey(source.path)))
  if (originalPaths.has(null) || originalSources.length !== originalPaths.size) {
    throw new Error('原本地工作区不在当前软件中，请先打开并完成同步，再切回云端。')
  }
  const report = await store.syncBackendNow()
  if (report.conflicts.length || store.syncConflictsCount || store.pendingSyncCount || store.backendSyncMode !== 'synced'
    || originalSources.some((source) => store.sourceRuntimeStatus(source.id).pendingCount > 0)) {
    throw new Error('本地仍有待同步内容或冲突，请处理后再切回云端。')
  }
}

async function configure(fallbackConfirmed = false) {
  if (waiting.value || !canConfigure.value) return
  if (needsFallbackConfirmation.value && !fallbackConfirmed) { fallbackPrompt.value = true; return }
  if (!selectedClients.value.length) { error.value = '请至少选择一个 Agent 客户端'; return }
  const generation = accountGeneration
  busy.value = true
  error.value = ''
  notice.value = ''
  verification.value = null
  try {
    await recoverPendingLocalChanges()
    const result = await configureAgentMcp(selectedSource.value?.path ?? null, selectedClients.value,
      mode.value === 'http' ? mcpUrl.value.trim() : null, {
        mode: mode.value, token: token.value.trim() || null, workspaceId: workspaceId.value || null, fallbackConfirmed,
      })
    if (!alive || generation !== accountGeneration) return
    status.value = result
    saveCodexMcpPreference({ sourceId: sourceId.value, clients: selectedClients.value })
    fallbackPrompt.value = false
    if (mode.value === 'http' && token.value.trim()) {
      await ensureAgentMcpEnvironment({
        mode: 'http', mcpUrl: mcpUrl.value.trim(), token: token.value.trim(), workspaceId: workspaceId.value || null,
      })
      if (!alive || generation !== accountGeneration) return
    }
    token.value = ''
    configuredClients.value = [...selectedClients.value]
    notice.value = result.verification?.ok
      ? '配置已写入，Tie 服务验证通过。请在 Agent 中重连或新开会话，再粘贴接入提示词完成会话验收。'
      : '配置检查完成，但服务尚未验证通过，请按下方结果处理。'
    verification.value = result.verification ?? null
  } catch (reason) {
    if (alive && generation === accountGeneration) error.value = reason instanceof Error ? reason.message
      : typeof reason === 'string' ? reason : '接入未完成，请重新检查'
  } finally { busy.value = false }
}

async function verifyConnection() {
  if (waiting.value) return
  const generation = accountGeneration
  busy.value = true
  resetResult()
  try {
    const result = canConfigure.value
      ? await verifyAgentMcp({ mode: mode.value, workspacePath: selectedSource.value?.path,
        mcpUrl: mcpUrl.value.trim(), token: token.value.trim() || null, workspaceId: workspaceId.value || null })
      : await verifyHttpMcp(mcpUrl.value.trim(), token.value.trim(), {
        workspaceId: backend.connected ? workspaceId.value || undefined : undefined,
      })
    if (alive && generation === accountGeneration) verification.value = result
  } catch (reason) {
    if (alive && generation === accountGeneration) error.value = reason instanceof Error ? reason.message : '连接验证失败'
  } finally { busy.value = false }
}

async function copyHandoff() {
  if (!canCopy.value || waiting.value) return
  const generation = accountGeneration
  copying.value = true
  copied.value = false
  environment.value = null
  error.value = ''
  let readyToCopy = false
  try {
    if (mode.value === 'http' && backend.connected) {
      await backend.refreshMcp()
      if (!cloudAvailable.value) { error.value = '云端 MCP 不可用，未复制过期连接地址'; return }
      mcpUrl.value = backend.mcp!.url!
    } else if (mode.value === 'http') {
      mcpUrl.value = await checkHttpMcpAddress(mcpUrl.value.trim())
    }
    if (!alive || generation !== accountGeneration) return
    if (canConfigure.value) {
      const prepared = await ensureAgentMcpEnvironment({
        mode: mode.value,
        mcpUrl: mode.value === 'http' ? mcpUrl.value.trim() : null,
        token: mode.value === 'http' ? token.value.trim() || null : null,
        workspaceId: mode.value === 'http' ? workspaceId.value || null : null,
      })
      if (!alive || generation !== accountGeneration) return
      environment.value = prepared
    }
    readyToCopy = true
    try {
      await navigator.clipboard.writeText(handoff.value)
    } catch {
      const area = document.createElement('textarea')
      area.value = handoff.value
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.left = '-9999px'
      document.body.appendChild(area)
      try {
        area.select()
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable')
      } finally { area.remove() }
    }
    copied.value = true
  } catch (reason) {
    if (!alive || generation !== accountGeneration) return
    error.value = readyToCopy ? '复制失败，请检查浏览器剪贴板权限后重试'
      : reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '接入环境检查失败，未复制提示词'
  }
  finally { copying.value = false }
}

onMounted(() => { void checkAvailability() })
onBeforeUnmount(() => { alive = false; token.value = ''; environment.value = null })
</script>

<template>
  <section class="minio-config-form codex-mcp-form" aria-label="Agent 接入">
    <strong>Agent 知识库</strong>
    <small>复制通用接入提示词，交给任意支持 MCP 的 Agent 完成配置与连接验收。</small>
    <small role="status">{{ summary }}</small>
    <small v-if="cloudProblem" class="backend-error">{{ cloudProblem }}</small>
    <div class="mcp-setup-actions">
      <button type="button" :disabled="waiting" @click="checkAvailability">{{ checking ? '正在检查…' : '重新检查接入环境' }}</button>
    </div>
    <label v-if="canConfigure"><span>接入方式</span><TieSelect v-model="mode" :disabled="waiting" aria-label="MCP 接入方式" :options="[{ value: 'http', label: '云端 HTTP 直连' }, { value: 'local', label: '本地 MCP' }]" /></label>
    <label v-if="mode === 'http'"><span>MCP 地址</span><input v-model="mcpUrl" :disabled="waiting" :readonly="backend.connected" type="url" placeholder="https://服务器/mcp" /></label>
    <label v-if="mode === 'http' && backend.connected && workspaceOptions.length"><span>授权工作区</span><TieSelect v-model="workspaceId" :options="workspaceOptions" :disabled="waiting" aria-label="MCP 授权工作区" /></label>
    <label v-if="canConfigure && sources.length"><span>{{ mode === 'http' ? '本地备用工作区（可选）' : '本地工作区' }}</span><TieSelect v-model="sourceId" :options="sourceOptions" :disabled="waiting" aria-label="MCP 本地工作区" /></label>
    <small v-if="mode === 'http' && canConfigure && selectedSource">仅当本地工作区与目标云端工作区绑定一致时保存备用；切换到本地需要确认。</small>
    <label v-if="mode === 'http'"><span>{{ canConfigure && backend.connected ? 'MCP 令牌（可选，默认使用已有登录完成授权）' : 'MCP 令牌' }}</span><input v-model="token" :disabled="waiting" type="password" autocomplete="off" :placeholder="canConfigure ? '令牌会保存到本机私有环境，不会复制到提示词' : '令牌仅用于本次配置或验证，不会复制到提示词'" /></label>
    <small v-if="mode === 'http' && canConfigure">复制前会检查并补齐 MCP 授权环境；已有 Agent 进程需要重新加载环境。</small>
    <small v-if="mode === 'http' && !canConfigure">请在服务器“我的账号”签发令牌，在此验证连接；实际配置时通过 Agent 的凭据设置安全提供。</small>
    <small v-if="mode === 'local'">Tie 会自动准备本机运行环境；接入参数包含所选工作区，无需为每个 Agent 重复填写环境变量。</small>
    <small v-if="mode === 'local' && status?.mcpError" class="backend-error">{{ status.mcpError }}</small>
    <details v-if="canConfigure && availableClients.length" class="mcp-client-shortcuts">
      <summary>快捷配置已发现的客户端</summary>
      <small>也可以为下列客户端直接写入配置，其他 Agent 使用通用接入提示词。</small>
      <div class="codex-mcp-clients" role="group" aria-label="接入客户端">
        <label v-for="client in availableClients" :key="client.id" class="minio-config-checkbox">
          <input type="checkbox" :checked="selectedClients.includes(client.id)" :disabled="waiting" @change="toggleClient(client.id)" />
          <span>{{ client.label }}<em>{{ clientState(client.id) }}</em></span>
        </label>
      </div>
      <div v-if="fallbackPrompt" class="backend-notice" role="alert">
        <p>当前客户端使用云端连接。本地副本可能尚未同步，是否确认改用所选本地工作区？</p>
        <button type="button" :disabled="waiting" @click="configure(true)">确认切换本地并验证</button>
        <button type="button" @click="fallbackPrompt = false">取消</button>
      </div>
      <div class="mcp-setup-actions">
        <button type="button" class="primary" :disabled="waiting || !hasConnectionInput || !selectedClients.length" @click="configure(false)">{{ busy ? '正在配置和验证…' : '一键检查并配置' }}</button>
      </div>
    </details>
    <div class="mcp-setup-actions">
      <button type="button" :disabled="waiting || !hasConnectionInput || (!canConfigure && !token.trim())" @click="verifyConnection">{{ busy ? '正在验证…' : '验证真实连接' }}</button>
    </div>
    <div v-if="verification" class="mcp-verification" role="status">
      <strong>{{ verification.ok ? 'Tie 服务验证通过' : '连接验证未通过' }}</strong>
      <small>实际通道：{{ verification.transport }} · {{ verification.pageRead ? '已读取页面验证' : '未读取页面正文' }}</small>
      <small v-if="verification.workspaceId">实际工作区：{{ verification.workspaceId }}</small>
      <ul><li v-for="check in verification.checks" :key="check">{{ check }}</li></ul>
      <p v-if="verification.error" class="backend-error">{{ verification.error }}</p>
      <small>Agent 当前会话：待验收。请重连后粘贴接入提示词，确认能调用工具。</small>
    </div>
    <div class="mcp-handoff">
      <button type="button" :disabled="waiting || !canCopy" @click="copyHandoff">{{ copying ? '正在检查…' : copied ? '已复制' : '复制接入提示词' }}</button>
    </div>
    <p v-if="error" class="backend-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="backend-notice" role="status">{{ notice }}</p>
    <div><button type="button" @click="emit('close')">关闭</button></div>
  </section>
</template>

<style scoped>
.mcp-setup-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.mcp-client-shortcuts { display: grid; padding: 8px 0; border-top: 1px solid var(--border); }
.mcp-client-shortcuts summary { cursor: pointer; font-size: 12px; }
.mcp-client-shortcuts[open] > :not(summary) { margin-top: 10px; }
.mcp-verification { display: grid; gap: 6px; padding: 10px 0; border-top: 1px solid var(--border); }
.mcp-verification ul { margin: 0; padding-left: 18px; font-size: 12px; }
.mcp-verification p { margin: 0; }
</style>
