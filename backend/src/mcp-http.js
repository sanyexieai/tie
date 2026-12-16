import { spawn } from 'node:child_process'
import jwt from 'jsonwebtoken'
import { detectCli, loadSettings } from './settings.js'
import { findMcpToken, touchMcpToken } from './mcp-tokens.js'
import { store } from './store.js'
import { callVaultTool, isVaultTool, vaultTools } from './vault-mcp.js'
import { requestChangeOrigin } from './change-origin.js'
import { higherRole, mcpToolAllowed, memberRole, workspaceKind } from './access.js'
import { shareScopeFor } from './shares.js'
import { notifyWorkspace } from './live.js'
import { serializeViewWrite } from './view-write-queue.js'
import { appendPlaybooks } from './mcp-playbooks.js'

const LOCAL_FILE_TOOLS = new Set(['tie_file_ingest', 'tie_file_open_hint', 'tie_export', 'tie_import'])
const SHARE_TOOLS = new Set([
  'tie_doctor', 'tie_search', 'tie_list_recent', 'tie_tree', 'tie_get', 'tie_history', 'tie_revision_get', 'tie_diff',
  'tie_changes', 'tie_signal_list', 'tie_signal_add', 'tie_signal_resolve', 'tie_write', 'tie_restore',
])

export function mcpAccessFor(workspace, userId) {
  if (!workspace) return null
  const role = memberRole(workspace, userId)
  if (role) return { role, scope: null }
  if (workspaceKind(workspace) === 'team') return null
  const scope = shareScopeFor(workspace.id, userId)
  if (!scope) return null
  // Older servers return a roots map, recent servers return individual views.
  // Pass the original scope to the installed CLI so exclusions stay intact.
  const roles = Array.isArray(scope.views) ? scope.views.map(view => view.role) : Object.values(scope.roots ?? {})
  const sharedRole = roles.reduce((best, item) => higherRole(best, item), null)
  return sharedRole ? { role: sharedRole, scope } : null
}

function toolAllowed(caller, name) {
  if (caller.scope && !SHARE_TOOLS.has(name)) return false
  return mcpToolAllowed(caller.role, name)
}
const INTERNAL_TOOLS = new Set(['tie_internal_protection_read', 'tie_internal_protection_replace', 'tie_internal_view_replace'])

export function mcpStatus() {
  const settings = loadSettings()
  const cli = detectCli(settings.mcp.cliPath)
  return {
    enabled: settings.mcp.enabled,
    running: settings.mcp.enabled && cli.ok,
    error: settings.mcp.enabled && !cli.ok ? cli.error : null,
    transport: 'tie-cli',
    cli: cli.path,
  }
}

export function mcpUrlForRequest(req) {
  const status = mcpStatus()
  if (!status.enabled) return null
  const forwarded = req.headers?.['x-forwarded-proto']
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded) || req.protocol || 'http'
  const hostHeader = req.headers?.['x-forwarded-host'] || req.headers?.host
  if (!hostHeader) return null
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader
  return `${proto}://${host}/mcp`
}

export function exchangeWithTie(executable, args, message, timeoutMs = 20000, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const script = executable.toLowerCase().endsWith('.cmd') || executable.toLowerCase().endsWith('.bat')
    const child = script
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', executable, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: mcpChildEnv(extraEnv) })
      : spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], env: mcpChildEnv(extraEnv) })
    let out = ''
    let err = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(reject, new Error('tie mcp 超时'))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8') })
    child.on('error', (error) => finish(reject, error))
    child.on('close', () => {
      const line = out.split(/\r?\n/).map((item) => item.trim()).find((item) => item.startsWith('{'))
      if (!line) {
        finish(reject, new Error(err.trim() || 'tie mcp 没有返回'))
        return
      }
      try {
        finish(resolve, JSON.parse(line))
      } catch (error) {
        finish(reject, error)
      }
    })
    child.stdin.write(`${JSON.stringify(message)}\n`)
    child.stdin.end()
  })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function bearer(req) {
  const header = req.headers?.authorization ?? ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

function mcpChildEnv(extraEnv) {
  return { ...process.env, ...extraEnv, TIE_MCP_VIA: 'http' }
}

function headerValue(req, name) {
  const value = req.headers?.[name]
  return String(Array.isArray(value) ? value[0] : value ?? '').trim()
}

function resolveCaller(req, jwtSecret) {
  const rawToken = bearer(req)
  if (!rawToken) return { error: 401, message: '需要登录会话或 MCP 令牌' }
  const token = findMcpToken(rawToken)
  if (token) {
    const workspace = store.loadWorkspaces().find((item) => item.id === token.workspaceId)
    const access = mcpAccessFor(workspace, token.userId)
    if (!access) return { error: 404, message: '这个令牌绑定的工作区已经不存在，或分享已经收回' }
    const user = store.loadUsers().find((item) => item.id === token.userId)
    if (!user || user.disabled) return { error: 403, message: '账号已停用' }
    return { workspace, ...access, userId: user.id, userName: user.name, clientName: token.name || 'HTTP MCP', principal: { type: 'mcp-token', id: token.id }, touch: token.id }
  }
  let payload
  try {
    payload = jwt.verify(rawToken, jwtSecret)
  } catch {
    return { error: 401, message: '登录已失效' }
  }
  const user = store.loadUsers().find((item) => item.id === payload.sub)
  if (!user) return { error: 401, message: '用户不存在' }
  if (user.disabled) return { error: 403, message: '账号已停用' }
  const workspaceId = headerValue(req, 'x-tie-workspace')
  if (!workspaceId) return { error: 400, message: '缺少工作区' }
  const workspace = store.loadWorkspaces().find((item) => item.id === workspaceId)
  const access = mcpAccessFor(workspace, user.id)
  if (!access) return { error: 404, message: '工作区不存在' }
  return { workspace, ...access, userId: user.id, userName: user.name, clientName: 'HTTP MCP', principal: { type: 'session', id: payload.sid || '' }, touch: null }
}

export async function handleMcpRequest(req, res, jwtSecret) {
  res.set('Cache-Control', 'no-store')
  const status = mcpStatus()
  if (!status.enabled) {
    res.status(503).json({ message: 'MCP 未开启。请管理员在服务设置里打开。' })
    return
  }
  if (!status.running || !status.cli) {
    res.status(503).json({ message: status.error || '未找到 tie-cli' })
    return
  }
  if (req.method !== 'POST') {
    res.status(405).json({ message: 'MCP 使用 POST，正文是一条 JSON-RPC 消息' })
    return
  }
  const caller = resolveCaller(req, jwtSecret)
  if (caller.error) {
    res.status(caller.error).json({ message: caller.message })
    return
  }
  const workspace = caller.workspace
  let message
  try {
    message = JSON.parse(await readBody(req) || 'null')
  } catch {
    res.status(400).json({ message: 'MCP 正文不是 JSON' })
    return
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    res.status(400).json({ message: 'MCP 每次只接收一条 JSON-RPC 消息' })
    return
  }
  // CLI 不回应通知；HTTP 在鉴权后直接确认接收，不能把空 stdout 当作上游失败。
  if (message.jsonrpc === '2.0' && !Object.hasOwn(message, 'id')
      && typeof message.method === 'string' && message.method.startsWith('notifications/')) {
    if (caller.touch) touchMcpToken(caller.touch)
    res.status(202).end()
    return
  }
  if (message.method === 'tools/call' && !toolAllowed(caller, message.params?.name)) {
    res.json({
      jsonrpc: '2.0', id: message.id ?? null,
      result: { isError: true, content: [{ type: 'text', text: caller.scope
        ? '通过分享访问时不能使用这个工具，或你的分享权限不够。'
        : '当前角色不能使用这个工具。团队库的写入只对编辑者开放，评论只对评论者以上开放。' }] },
    })
    return
  }
  if (message.method === 'tools/call' && LOCAL_FILE_TOOLS.has(message.params?.name)) {
    res.json({
      jsonrpc: '2.0', id: message.id ?? null,
      result: { isError: true, content: [{ type: 'text', text: '此 HTTP MCP 连接不提供本机文件操作，包括文件登记、打开提示及导入导出。请使用此连接提供的知识库工具。' }] },
    })
    return
  }
  if (message.method === 'tools/call' && INTERNAL_TOOLS.has(message.params?.name)) {
    res.json({ jsonrpc: '2.0', id: message.id ?? null, result: { isError: true,
      content: [{ type: 'text', text: message.params.name === 'tie_internal_view_replace'
        ? '此接口不属于公共 MCP 工具；视图整理请使用 tie_view_save 或 tie_view_update_members。'
        : '此接口不属于公共 MCP 工具；页面保护转换请使用 tie_page_protection 并提供本次调用的解锁密码。' }] } })
    return
  }
  if (message.method === 'tools/call' && isVaultTool(message.params?.name)) {
    const result = await callVaultTool({ userId: caller.userId, workspaceId: workspace.id, principal: caller.principal }, message.params.name, message.params.arguments)
    if (caller.touch) touchMcpToken(caller.touch)
    res.json({ jsonrpc: '2.0', id: message.id ?? null, result })
    return
  }
  const workspaceDir = store.workspaceDir(workspace.id)
  try {
    const origin = requestChangeOrigin(req, { userId: caller.userId, actor: caller.userName, clientName: caller.clientName })
    const collaborative = workspaceKind(workspace) === 'team' || Boolean(caller.scope)
    if (collaborative) origin.actor = caller.userName
    const protectionCall = message.method === 'tools/call' && (message.params?.name === 'tie_page_protection' || message.params?.arguments?.password !== undefined)
    const args = ['--workspace', workspaceDir, 'mcp', ...(caller.scope ? ['--scope', JSON.stringify(caller.scope)] : [])]
    const extraEnv = {
      TIE_CHANGE_ORIGIN: JSON.stringify(origin),
      ...(collaborative ? { TIE_MCP_REQUIRE_EXPECTED: '1' } : {}),
    }
    // An independently deployed playbook CLI must never handle existing writes,
    // authentication or shared access. Normally everything uses the main CLI.
    const extension = !caller.scope && process.env.TIE_MCP_PLAYBOOK_CLI
    const isLookup = message.method === 'tools/call' && message.params?.name === 'tie_playbook'
    const exchange = () => exchangeWithTie(extension && isLookup ? extension : status.cli, args, message, protectionCall ? 120000 : 20000, extraEnv)
    const viewWrite = message.method === 'tools/call' && ['tie_view_save', 'tie_view_update_members', 'tie_view_delete'].includes(message.params?.name)
    const response = viewWrite ? await serializeViewWrite(workspace.id, message.params?.arguments?.id, exchange) : await exchange()
    if (extension && !isLookup && !response.error && !response.result?.isError) {
      await appendPlaybooks(message, response.result, (input, mode = 'mcp') =>
        exchangeWithTie(extension, ['--workspace', workspaceDir, mode], input, 12000, extraEnv))
    }
    if (viewWrite && !response.error && !response.result?.isError) notifyWorkspace(workspace.id)
    if (message.method === 'tools/list' && Array.isArray(response.result?.tools)) {
      const tools = response.result.tools.filter((tool) => !LOCAL_FILE_TOOLS.has(tool.name) && !isVaultTool(tool.name) && toolAllowed(caller, tool.name))
      response.result.tools = caller.scope ? tools : [...tools, ...vaultTools]
    }
    if (caller.touch) touchMcpToken(caller.touch)
    res.json(response)
  } catch (error) {
    res.status(error.status || 502).json({ message: error instanceof Error ? error.message : 'tie mcp 调用失败' })
  }
}
