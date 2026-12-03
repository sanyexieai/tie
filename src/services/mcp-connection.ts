export interface McpVerification {
  ok: boolean
  transport: string
  checks: string[]
  error: string | null
  pageRead: boolean
  agentSessionVerified: false
  workspaceId?: string
}

type JsonObject = Record<string, unknown>

class VerificationError extends Error {}

/** This probes the service from Tie; it cannot verify another Agent's running session. */
export async function verifyHttpMcp(
  mcpUrl: string,
  token: string,
  options: { timeoutMs?: number; workspaceId?: string } = {},
): Promise<McpVerification> {
  const result: McpVerification = {
    ok: false, transport: 'http', checks: [], error: null, pageRead: false, agentSessionVerified: false,
  }
  let stage = '服务器地址和授权'
  try {
    const { endpoint, health } = connectionUrls(mcpUrl)
    const credential = token.trim()
    if (!credential || /[\r\n]/.test(credential)) throw new VerificationError('请安全提供有效的 MCP token')
    const timeoutMs = options.timeoutMs ?? 10_000
    stage = '服务器健康检查'
    await checkHealth(endpoint, health, timeoutMs)
    result.checks.push('服务器健康检查通过')

    let id = 0
    let sessionId: string | null = null
    let protocolVersion = '2025-06-18'
    const request = async (method: string, params?: JsonObject, notification = false): Promise<unknown> => {
      const requestId = notification ? undefined : ++id
      const headers: Record<string, string> = {
        Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
        Authorization: `Bearer ${credential}`, 'MCP-Protocol-Version': protocolVersion,
      }
      if (sessionId) headers['Mcp-Session-Id'] = sessionId
      return fetchBody(endpoint, {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: requestId }), method, ...(params ? { params } : {}) }),
      }, timeoutMs, requestId, (response) => {
        sessionId = response.headers.get('Mcp-Session-Id') ?? sessionId
      })
    }
    const tool = async (name: string, args: JsonObject) => toolValue(await request('tools/call', { name, arguments: args }))

    stage = 'MCP 握手'
    const initialized = await request('initialize', {
      protocolVersion, capabilities: {}, clientInfo: { name: 'Tie connection check', version: '1' },
    })
    if (!isObject(initialized) || !isObject(initialized.capabilities) || typeof initialized.protocolVersion !== 'string') {
      throw new VerificationError('MCP 握手返回格式无效')
    }
    protocolVersion = initialized.protocolVersion
    await request('notifications/initialized', undefined, true)
    result.checks.push('MCP 握手通过')

    stage = '工具列表'
    const discovered = await request('tools/list')
    if (!isObject(discovered) || !Array.isArray(discovered.tools)) throw new VerificationError('MCP 工具列表格式无效')
    const names = new Set(discovered.tools.filter(isObject).map((item) => item.name))
    if (!['tie_doctor', 'tie_tree', 'tie_get'].every((name) => names.has(name))) {
      throw new VerificationError('HTTP MCP 缺少诊断或读取工具')
    }
    result.checks.push('工具列表通过')

    stage = '实际通道诊断'
    const doctor = await tool('tie_doctor', {})
    if (!isObject(doctor) || doctor.ok !== true || doctor.transport !== 'http') {
      throw new VerificationError('诊断未确认 HTTP 通道正常')
    }
    result.workspaceId = typeof doctor.workspaceId === 'string' ? doctor.workspaceId
      : typeof doctor.workspace === 'string' ? doctor.workspace.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) : undefined
    if (options.workspaceId && result.workspaceId !== options.workspaceId) {
      throw new VerificationError('令牌实际授权的工作区与所选工作区不一致')
    }
    result.checks.push('tie_doctor 确认 transport=http')

    stage = '分类树读取'
    const tree = await tool('tie_tree', { depth: 1 })
    if (!Array.isArray(tree) || !tree.every((node) => isObject(node) && typeof node.id === 'string')) {
      throw new VerificationError('分类树返回格式无效')
    }
    result.checks.push('分类树读取通过')
    stage = '页面实际读取'
    for (const node of tree.slice(0, 5)) {
      if (node.encrypted === true) continue
      const page = await tool('tie_get', { id_or_title: node.id })
      if (!isObject(page) || page.id !== node.id) throw new VerificationError('页面读取结果与请求不一致')
      if (page.locked === true || page.encrypted === true) continue
      if (typeof page.markdown !== 'string') throw new VerificationError('页面未返回可验证的正文')
      result.pageRead = true
      break
    }
    result.checks.push(result.pageRead ? '普通页面实际读取通过' : tree.length ? '抽样页面已加密，未解密正文' : '工作区为空，无普通页面可验收')
    result.ok = true
  } catch (error) {
    result.error = error instanceof VerificationError ? error.message : `${stage}失败，请检查连接或授权后重试`
  }
  return result
}

/** Public discovery only. A successful address check does not prove authorization or tool access. */
export async function checkHttpMcpAddress(
  mcpUrl: string,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  try {
    const { endpoint, health } = connectionUrls(mcpUrl, true)
    const actual = await checkHealth(endpoint, health, options.timeoutMs ?? 10_000)
    return actual.href
  } catch (error) {
    if (error instanceof VerificationError) throw error
    throw new VerificationError('服务器健康检查失败，请检查地址或网络后重试')
  }
}

async function checkHealth(endpoint: URL, health: URL, timeoutMs: number): Promise<URL> {
  const status = await fetchBody(health, { headers: { Accept: 'application/json' } }, timeoutMs)
  if (!isObject(status) || status.ok !== true || !isObject(status.mcp)
    || status.mcp.enabled !== true || status.mcp.running !== true || typeof status.mcp.url !== 'string') {
    throw new VerificationError('服务器 HTTP MCP 未启用或未正常运行')
  }
  const advertised = connectionUrls(status.mcp.url).endpoint
  if (advertised.origin !== endpoint.origin) throw new VerificationError('服务器报告了不同来源的 MCP 地址，未发送凭据')
  return advertised
}

function connectionUrls(raw: string, allowServerAddress = false) {
  let url: URL
  try { url = new URL(raw.trim()) } catch { throw new VerificationError('MCP 地址无效') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new VerificationError('MCP 地址须为不含凭据、查询参数或片段的 HTTP(S) 地址')
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (!allowServerAddress && !path.endsWith('/mcp')) throw new VerificationError('请使用服务器提供的 /mcp 接入地址')
  const base = path.endsWith('/mcp') ? path.slice(0, -4) : path
  const endpoint = new URL(url)
  const health = new URL(url)
  endpoint.pathname = `${base}/mcp`
  health.pathname = `${base}/health`
  return { endpoint, health }
}

async function fetchBody(
  url: URL,
  init: RequestInit,
  timeoutMs: number,
  requestId?: number,
  onResponse?: (response: Response) => void,
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, redirect: 'error', cache: 'no-store' })
    if (!response.ok) throw new VerificationError(response.status === 401 || response.status === 403 ? 'MCP 授权未通过，请检查令牌和权限' : '服务器请求未成功，请稍后重试')
    onResponse?.(response)
    if (response.status === 202 || response.status === 204) {
      if (requestId !== undefined) throw new VerificationError('MCP 请求未返回结果')
      return null
    }
    const value = response.headers.get('content-type')?.includes('text/event-stream')
      ? await readEventResponse(response, requestId)
      : await response.json()
    return requestId === undefined ? value : rpcValue(value, requestId)
  } catch (error) {
    if (controller.signal.aborted) throw new VerificationError('MCP 连接验证超时，请稍后重试')
    throw error
  } finally { clearTimeout(timer) }
}

async function readEventResponse(response: Response, requestId?: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new VerificationError('MCP 事件响应为空')
  const decoder = new TextDecoder()
  let pending = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      pending = (pending + decoder.decode(value, { stream: !done })).replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = pending.indexOf('\n\n')) >= 0) {
        const event = pending.slice(0, boundary)
        pending = pending.slice(boundary + 2)
        const data = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        let parsed: unknown
        try { parsed = JSON.parse(data) } catch { throw new VerificationError('MCP 事件响应格式无效') }
        if (isObject(parsed) && parsed.id === requestId) return parsed
      }
      if (done) throw new VerificationError('MCP 事件流未返回请求结果')
    }
  } finally { await reader.cancel().catch(() => {}) }
}

function rpcValue(value: unknown, requestId: number): unknown {
  if (!isObject(value) || value.jsonrpc !== '2.0' || value.id !== requestId || !('result' in value)) {
    throw new VerificationError('MCP 请求未返回有效结果')
  }
  return value.result
}

function toolValue(value: unknown): unknown {
  if (!isObject(value) || value.isError === true) throw new VerificationError('MCP 工具调用失败，请检查权限和服务状态')
  if (value.structuredContent !== undefined) return value.structuredContent
  const content = value.content
  if (!Array.isArray(content)) throw new VerificationError('MCP 工具未返回可验证结果')
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
      try { return JSON.parse(block.text) } catch { throw new VerificationError('MCP 工具返回格式无效') }
    }
  }
  throw new VerificationError('MCP 工具未返回可验证结果')
}

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
