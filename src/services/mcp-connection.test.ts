import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { checkHttpMcpAddress, verifyHttpMcp } from './mcp-connection'

const token = 'fixture-private-mcp-token'
const privateText = 'fixture-page-body-not-for-diagnostics'
type RequestRecord = { method: string; params: Record<string, unknown>; authorization?: string; session?: string; protocol?: string }
type FixtureOptions = {
  sse?: boolean
  empty?: boolean
  locked?: boolean
  badTransport?: boolean
  toolError?: boolean
  stallBody?: boolean
  advertise?: string
  redirect?: string
  workspaceId?: string
}

describe('HTTP MCP connection verification', () => {
  it('discovers the actual HTTP address using public health without a token or tool call', async () => {
    await withMcpServer({}, async (url, calls, healthHeaders) => {
      expect(await checkHttpMcpAddress(new URL(url).origin)).toBe(url)
      expect(calls).toEqual([])
      expect(healthHeaders).toEqual([undefined])
    })
  })

  it('rejects different-origin discovery without any authorized request', async () => {
    await withMcpServer({ advertise: 'https://different-origin.example/mcp' }, async (url, calls, healthHeaders) => {
      await expect(checkHttpMcpAddress(url)).rejects.toThrow('不同来源')
      expect(calls).toEqual([])
      expect(healthHeaders).toEqual([undefined])
    })
  })

  it('checks a real JSON connection and reads a page without returning its body or token', async () => {
    await withMcpServer({}, async (url, calls, healthHeaders) => {
      const result = await verifyHttpMcp(url, token)
      expect(result).toMatchObject({ ok: true, transport: 'http', error: null, pageRead: true, agentSessionVerified: false })
      expect(result.checks).toContain('普通页面实际读取通过')
      expect(calls.map((call) => call.method)).toEqual([
        'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call', 'tools/call',
      ])
      expect(calls.filter((call) => call.method === 'tools/call').map((call) => call.params.name))
        .toEqual(['tie_doctor', 'tie_tree', 'tie_get'])
      expect(calls.every((call) => call.authorization === `Bearer ${token}`)).toBe(true)
      expect(calls.slice(1).every((call) => call.session === 'fixture-session')).toBe(true)
      expect(calls.slice(1).every((call) => call.protocol === '2025-11-25')).toBe(true)
      expect(healthHeaders).toEqual([undefined])
      expect(JSON.stringify(result)).not.toContain(token)
      expect(JSON.stringify(result)).not.toContain(privateText)
    })
  })

  it('accepts SSE results without waiting for the event stream to close', async () => {
    await withMcpServer({ sse: true }, async (url) => {
      const result = await verifyHttpMcp(url, token, { timeoutMs: 500 })
      expect(result.ok).toBe(true)
      expect(result.pageRead).toBe(true)
    })
  })

  it('confirms the selected workspace using the actual doctor result', async () => {
    await withMcpServer({ workspaceId: 'ws_expected' }, async (url) => {
      const result = await verifyHttpMcp(url, token, { workspaceId: 'ws_expected' })
      expect(result).toMatchObject({ ok: true, workspaceId: 'ws_expected', pageRead: true })
    })
  })

  it('rejects a valid token for another workspace before reading its tree or pages', async () => {
    await withMcpServer({ workspaceId: 'ws_other' }, async (url, calls) => {
      const result = await verifyHttpMcp(url, token, { workspaceId: 'ws_expected' })
      expect(result).toMatchObject({ ok: false, workspaceId: 'ws_other', pageRead: false })
      expect(result.error).toContain('工作区不一致')
      expect(calls.filter((call) => call.method === 'tools/call').map((call) => call.params.name)).toEqual(['tie_doctor'])
      expect(JSON.stringify(result)).not.toContain('/private/')
    })
  })

  it('keeps double-slash endpoint paths on the configured origin', async () => {
    await withMcpServer({}, async (url) => {
      const target = new URL(url)
      target.pathname = '//mcp'
      expect((await verifyHttpMcp(target.href, token)).ok).toBe(true)
    })
  })

  it('reports an empty workspace without pretending it read a document', async () => {
    await withMcpServer({ empty: true }, async (url, calls) => {
      const result = await verifyHttpMcp(url, token)
      expect(result).toMatchObject({ ok: true, pageRead: false, agentSessionVerified: false })
      expect(result.checks).toContain('工作区为空，无普通页面可验收')
      expect(calls.some((call) => call.params.name === 'tie_get')).toBe(false)
    })
  })

  it('does not decrypt protected pages and continues to an ordinary page', async () => {
    await withMcpServer({ locked: true }, async (url, calls) => {
      const result = await verifyHttpMcp(url, token)
      expect(result).toMatchObject({ ok: true, pageRead: true })
      const reads = calls.filter((call) => call.params.name === 'tie_get')
      expect(reads.map((call) => call.params.arguments)).toEqual([{ id_or_title: 'pg_locked' }, { id_or_title: 'pg_readable' }])
      expect(JSON.stringify(result)).not.toContain('fixture-ciphertext')
    })
  })

  it('does not accept a tool list as proof of the expected transport', async () => {
    await withMcpServer({ badTransport: true }, async (url, calls) => {
      const result = await verifyHttpMcp(url, token)
      expect(result.ok).toBe(false)
      expect(result.error).toContain('未确认 HTTP')
      expect(calls.some((call) => call.params.name === 'tie_tree')).toBe(false)
    })
  })

  it('does not expose server error text, credentials, or page contents', async () => {
    await withMcpServer({ toolError: true }, async (url) => {
      const result = await verifyHttpMcp(url, token)
      expect(result.ok).toBe(false)
      expect(result.error).toContain('工具调用失败')
      expect(JSON.stringify(result)).not.toContain(token)
      expect(JSON.stringify(result)).not.toContain(privateText)
    })
  })

  it('rejects a different-origin health advertisement before sending credentials', async () => {
    await withMcpServer({ advertise: 'https://different-origin.example/mcp' }, async (url, calls) => {
      const result = await verifyHttpMcp(url, token)
      expect(result.error).toContain('不同来源')
      expect(result.ok).toBe(false)
      expect(calls).toEqual([])
    })
  })

  it('does not follow an MCP redirect to another server', async () => {
    let received = 0
    await withHttpServer((_request, response) => {
      received += 1
      response.end('{}')
    }, async (otherUrl) => {
      await withMcpServer({ redirect: `${otherUrl}/mcp` }, async (url) => {
        const result = await verifyHttpMcp(url, token)
        expect(result.ok).toBe(false)
        expect(received).toBe(0)
        expect(JSON.stringify(result)).not.toContain(token)
      })
    })
  })

  it('aborts while the MCP JSON response body is stalled', async () => {
    await withMcpServer({ stallBody: true }, async (url, calls) => {
      const result = await verifyHttpMcp(url, token, { timeoutMs: 100 })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('超时')
      expect(calls.some((call) => call.params.name === 'tie_doctor')).toBe(true)
      expect(calls.some((call) => call.params.name === 'tie_tree')).toBe(false)
    })
  })

  it('rejects credentials embedded in the address and missing tokens', async () => {
    expect((await verifyHttpMcp('https://user:private-password@example.test/mcp', token)).ok).toBe(false)
    const result = await verifyHttpMcp('https://example.test/mcp', '')
    expect(result.error).toContain('MCP token')
    expect(JSON.stringify(result)).not.toContain('private-password')
  })

  it('does not verify another URL by silently appending an MCP path to the configured address', async () => {
    await withMcpServer({}, async (url, calls, healthHeaders) => {
      const result = await verifyHttpMcp(new URL(url).origin, token)
      expect(result.ok).toBe(false)
      expect(result.error).toContain('/mcp 接入地址')
      expect(calls).toEqual([])
      expect(healthHeaders).toEqual([])
    })
  })
})

async function withMcpServer(
  options: FixtureOptions,
  run: (url: string, calls: RequestRecord[], healthHeaders: (string | undefined)[]) => Promise<void>,
) {
  const calls: RequestRecord[] = []
  const healthHeaders: (string | undefined)[] = []
  await withHttpServer(async (request, response, baseUrl) => {
    if (request.url?.endsWith('/health')) {
      healthHeaders.push(request.headers.authorization)
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ ok: true, mcp: { enabled: true, running: true, url: options.advertise ?? `${baseUrl}/mcp` } }))
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const message = JSON.parse(Buffer.concat(chunks).toString())
    calls.push({ method: message.method, params: message.params ?? {}, authorization: request.headers.authorization,
      session: request.headers['mcp-session-id'] as string | undefined, protocol: request.headers['mcp-protocol-version'] as string | undefined })
    if (options.redirect) {
      response.writeHead(302, { Location: options.redirect })
      response.end()
      return
    }
    if (message.method === 'notifications/initialized') {
      response.writeHead(202)
      response.end()
      return
    }
    let result: unknown
    if (message.method === 'initialize') {
      response.setHeader('Mcp-Session-Id', 'fixture-session')
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Tie fixture', version: '1' } }
    } else if (message.method === 'tools/list') {
      result = { tools: ['tie_doctor', 'tie_tree', 'tie_get'].map((name) => ({ name, inputSchema: { type: 'object' } })) }
    } else {
      let body: unknown
      const name = message.params?.name
      if (name === 'tie_doctor') body = { ok: true, transport: options.badTransport ? 'local' : 'http',
        ...(options.workspaceId ? { workspace: `/private/workspaces/${options.workspaceId}` } : {}) }
      else if (name === 'tie_tree') body = options.empty ? [] : options.locked ? [{ id: 'pg_locked' }, { id: 'pg_readable' }] : [{ id: 'pg_readable' }]
      else {
        const id = message.params.arguments.id_or_title
        body = id === 'pg_locked' ? { id, encrypted: true, locked: true, markdown: 'fixture-ciphertext' }
          : { id, markdown: privateText, encrypted: false }
      }
      result = { content: [{ type: 'text', text: JSON.stringify(body) }] }
      if (options.toolError) result = { isError: true, content: [{ type: 'text', text: `${token} ${privateText}` }] }
      if (options.stallBody && name === 'tie_doctor') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.write('{"jsonrpc":')
        return
      }
    }
    const payload = { jsonrpc: '2.0', id: message.id, result }
    if (options.sse) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('event: message\r')
      const timer = setTimeout(() => {
        response.write(`\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' })}\r\n\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`)
      }, 5)
      response.on('close', () => clearTimeout(timer))
    } else {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(payload))
    }
  }, async (baseUrl) => run(`${baseUrl}/mcp`, calls, healthHeaders))
}

async function withHttpServer(
  handler: (request: IncomingMessage, response: ServerResponse, baseUrl: string) => void | Promise<void>,
  run: (baseUrl: string) => Promise<void>,
) {
  let baseUrl = ''
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response, baseUrl)).catch(() => {
      response.writeHead(500)
      response.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try { await run(baseUrl) } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}
