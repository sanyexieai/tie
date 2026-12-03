import { describe, expect, it } from 'vitest'
import { buildMcpHandoffPrompt } from './mcp-handoff'

describe('buildMcpHandoffPrompt', () => {
  it('renders the HTTP entry already selected by the client', () => {
    const text = buildMcpHandoffPrompt({
      mode: 'http',
      mcpUrl: 'http://192.168.1.8:8787/mcp',
    })
    expect(text).toContain('http://192.168.1.8:8787/mcp')
    expect(text).toContain('原生 HTTP MCP')
    expect(text).toContain('Authorization: Bearer <MCP token>')
    expect(text).toContain('transport: "http"')
    expect(text).not.toContain('tie-mcp-connect')
    expect(text).not.toContain('tie-upgrade-cli')
    expect(text).not.toMatch(/CLI|本机|本地|降级|tie_connection|\/health/)
    expect(text).not.toContain('args ["mcp"]')
    expect(text).not.toContain('先构建或安装')
    expect(text).not.toContain('127.0.0.1:3927')
    expect(text).not.toContain('start:http')
  })

  it('does not leak local paths into an HTTP handoff', () => {
    const input = {
      mode: 'http' as const,
      mcpUrl: 'https://example.test/mcp',
      workspaceName: '仅本机资料库', workspacePath: '/private/notes', cliPath: '/private/bin/tie',
      clients: [{ id: 'codex', label: 'Codex', configPath: '/private/agent/config.toml' }],
    }
    const text = buildMcpHandoffPrompt(input)
    expect(text).not.toContain('/private/')
    expect(text).not.toContain('仅本机资料库')
    expect(text).toContain('/me/')
  })

  it('renders the selected bridge without delegating routing to the Agent', () => {
    const input = {
      mode: 'local' as const, workspaceName: '笔记', workspacePath: '/notes',
      cliPath: '/bin/tie', mcpUrl: 'https://example.test/mcp',
      clients: [{ id: 'codex', label: 'Codex' }],
    }
    const text = buildMcpHandoffPrompt(input)
    expect(text).toContain('command "/bin/tie"')
    expect(text).toContain('args ["mcp"]')
    expect(text).toContain('由此 MCP 进程处理')
    expect(text).toContain('TIE_MCP_LOCAL_ONLY 为 "1"')
    expect(text).toContain('transport: "local"')
    expect(text).not.toMatch(/https:\/\/example.test|\/health|tie_connection|confirm_local|先试|不通再/)
  })

  it.each([
    ['codex', 'bearer_token_env_var = "TIE_MCP_TOKEN"'],
    ['cursor', 'Bearer ${env:TIE_MCP_TOKEN}'],
    ['claude', 'Bearer ${TIE_MCP_TOKEN}'],
  ] as const)('provides a concrete private HTTP configuration for %s', (client, credential) => {
    const text = buildMcpHandoffPrompt({ mode: 'http', mcpUrl: 'https://tie.example/mcp', client })
    expect(text).toContain('https://tie.example/mcp')
    expect(text).toContain(credential)
    expect(text).toContain('保留其他 MCP')
    expect(text).toContain('当前会话无法加载新工具')
    expect(text).toContain('initialize')
    expect(text).toContain('tie_doctor')
    expect(text).toContain('不打印正文')
    expect(text).toContain('空工作区或只有加密页')
    expect(text).not.toMatch(/tie mcp|TIE_WORKSPACE|TIE_MCP_LOCAL_ONLY|server\.js|confirm_local/)
    if (client === 'claude') {
      expect(text).toContain('"type": "http"')
      expect(text).toContain('--scope user')
    }
  })

  it('ignores extraneous credentials rather than copying them into a prompt', () => {
    const input = { mode: 'http' as const, mcpUrl: 'https://tie.example/mcp', token: 'fixture-private-token', client: 'cursor' as const }
    expect(buildMcpHandoffPrompt(input)).not.toContain('fixture-private-token')
  })

  it('keeps an HTTP connection already configured by Tie instead of replacing its credentials', () => {
    const text = buildMcpHandoffPrompt({ mode: 'http', mcpUrl: 'https://tie.example/mcp', client: 'codex', alreadyConfigured: true })
    expect(text).toContain('Tie 已为 Codex 写入')
    expect(text).toContain('保留现有配置和有效凭据')
    expect(text).toContain('不再次索要令牌')
    expect(text).toContain('先让客户端重连或新开会话')
    expect(text).toContain('继续完成连接验收')
    expect(text).not.toContain('Bearer <MCP token>')
    expect(text).not.toContain('TIE_MCP_TOKEN')
    expect(text).not.toContain('codex mcp add')
    expect(text).not.toContain('签发并提供令牌')
  })

  it.each([false, true])('requires the target HTTP workspace before accepting or keeping an existing configuration (alreadyConfigured=%s)', (alreadyConfigured) => {
    const text = buildMcpHandoffPrompt({
      mode: 'http', mcpUrl: 'https://tie.example/mcp', client: 'cursor',
      workspaceId: 'ws_selected_library', alreadyConfigured,
    })
    expect(text).toContain('目标工作区 ID：ws_selected_library')
    expect(text).toContain('与目标 ID "ws_selected_library" 完整相等')
    expect(text).toContain('优先检查 tie_doctor.workspaceId；仅在该字段缺失时')
    expect(text).toContain('tie_doctor.workspace 路径的最后一段')
    expect(text).toContain('不能用前缀或包含匹配')
    expect(text).toContain('项目级 MCP 配置或绑定其他知识库的 token')
    expect(text).toContain('实际工作区不匹配时，停止验收和正文读取')
    expect(text).toContain('不能将该配置保留为有效接入')
    expect(text).not.toMatch(/TIE_WORKSPACE|TIE_MCP_LOCAL_ONLY|tie_connection/)
  })

  it('requires the full local workspace directory rather than another directory with the same name', () => {
    const text = buildMcpHandoffPrompt({
      mode: 'local', workspaceName: 'notes', workspacePath: 'D:\\work\\notes',
      cliPath: 'C:\\Tie\\tie-cli.exe', clients: [{ id: 'codex', label: 'Codex' }],
    })
    expect(text).toContain('核对 tie_doctor.workspace 与给定工作区路径 "D:\\work\\notes"')
    expect(text).toContain('解析为实际绝对目录')
    expect(text).toContain('必须指向同一目录')
    expect(text).toContain('不能只比较目录名或 transport')
    expect(text).toContain('路径不匹配时停止验收和正文读取')
    expect(text).toContain('transport: "local"')
    expect(text).not.toContain('workspaceId')
  })

  it('uses the local tie CLI when the backend MCP is absent', () => {
    const text = buildMcpHandoffPrompt({
      mode: 'local',
      workspaceName: '笔记',
      workspacePath: '/notes',
      cliPath: 'C:\\tie\\tie.exe',
      clients: [],
    })
    expect(text).toContain('本机 MCP 桥接')
    expect(text).toContain('command "C:\\tie\\tie.exe"')
    expect(text).toContain('args ["mcp"]')
    expect(text).toContain('TIE_WORKSPACE 为 "/notes"')
    expect(text).not.toContain('tie-mcp-connect')
    expect(text).not.toContain('当前没有可用的后台 HTTP')
    expect(text).not.toContain('127.0.0.1')
    expect(text).not.toContain('start:http')
  })
})
