import { describe, expect, it } from 'vitest'
import { buildMcpHandoffPrompt } from './mcp-handoff'

describe('buildMcpHandoffPrompt', () => {
  it('renders generic HTTP parameters after checking the existing configuration', () => {
    const text = buildMcpHandoffPrompt({
      mode: 'http',
      mcpUrl: ' http://192.168.1.8:8787/mcp ',
    })
    expect(text).toContain('MCP 地址：http://192.168.1.8:8787/mcp')
    expect(text).toContain('原生 HTTP MCP')
    expect(text).toContain('Authorization: Bearer <MCP token>')
    expect(text).toContain('先检查当前客户端已有的 tie 配置')
    expect(text).toContain('按当前客户端支持的原生 HTTP MCP 配置规则')
    expect(text).toContain('按该客户端支持的语法配置')
    expect(text).toContain('未经用户确认，不切换接入方式')
    expect(text.indexOf('先检查当前客户端已有的 tie 配置')).toBeLessThan(text.indexOf('按当前客户端支持的原生 HTTP MCP 配置规则'))
    expect(text).toContain('transport: "http"')
    expect(text).not.toMatch(/Codex|Cursor|Claude|mcpServers|mcp_servers|TIE_MCP_TOKEN/)
    expect(text).not.toMatch(/CLI|本机|本地|tie_connection|\/health|server\.js/)
  })

  it('does not leak local paths into an HTTP handoff', () => {
    const input = {
      mode: 'http' as const,
      mcpUrl: 'https://example.test/mcp',
      workspaceName: '仅本机资料库', workspacePath: '/private/notes', cliPath: '/private/bin/tie',
      clients: [{ id: 'unrelated-client', label: 'Unrelated client', configPath: '/private/agent/config.toml' }],
    }
    const text = buildMcpHandoffPrompt(input)
    expect(text).not.toContain('/private/')
    expect(text).not.toContain('仅本机资料库')
    expect(text).not.toContain('Unrelated client')
    expect(text).toContain('/me/')
  })

  it('renders a local CLI connection without per-client environment configuration', () => {
    const text = buildMcpHandoffPrompt({
      mode: 'local', workspaceName: '笔记', workspacePath: '/notes', cliPath: '/bin/tie',
    })
    expect(text).toContain('command "/bin/tie"')
    expect(text).toContain('args ["--workspace","/notes","mcp","--local-only"]')
    expect(text).toContain('由此 MCP 进程处理')
    expect(text).toContain('传输方式：stdio')
    expect(text).toContain('运行所需的环境由 Tie 在安装后的首次启动及后续启动、登录时准备')
    expect(text).toContain('无须在各个 Agent 的 MCP 配置里逐项填写环境变量')
    expect(text).toContain('transport: "local"')
    expect(text).not.toMatch(/Codex|Cursor|Claude|TIE_WORKSPACE|TIE_MCP_LOCAL_ONLY|TIE_ACTOR/)
    expect(text).not.toMatch(/\/health|tie_connection|confirm_local|先试|不通再/)
  })

  it('requires confirmation before changing an existing cloud connection to local', () => {
    const text = buildMcpHandoffPrompt({
      mode: 'local', workspaceName: '笔记', workspacePath: '/notes', cliPath: '/bin/tie',
    })
    expect(text).toContain('先检查当前客户端已有的 tie 配置')
    expect(text).toContain('如果已有配置使用 HTTP 或云端优先桥接，不要直接覆盖为本地')
    expect(text).toContain('先在 Tie 中核对原工作区，并由用户确认切换接入方式')
    expect(text).toContain('复制这段提示词本身不代表已确认降级')
  })

  it.each(['http', 'local'] as const)('requires actual MCP and ordinary-page verification for %s', (mode) => {
    const text = buildMcpHandoffPrompt(mode === 'http'
      ? { mode, mcpUrl: 'https://tie.example/mcp' }
      : { mode, workspaceName: '笔记', workspacePath: '/notes', cliPath: '/bin/tie' })
    expect(text).toContain('保留其他 MCP')
    expect(text).toContain('当前会话无法加载新工具')
    expect(text).toContain('initialize')
    expect(text).toContain('tools/list')
    expect(text).toContain('tie_doctor')
    expect(text).toContain('tie_tree(depth=1)')
    expect(text).toContain('tie_get')
    expect(text).toContain('不打印正文')
    expect(text).toContain('空工作区或只有加密页')
    expect(text).toContain('只有当前 Agent 会话实际完成上述调用')
  })

  it('ignores extraneous credentials rather than copying them into a prompt', () => {
    const input = { mode: 'http' as const, mcpUrl: 'https://tie.example/mcp', token: 'fixture-private-token' }
    const text = buildMcpHandoffPrompt(input)
    expect(text).not.toContain('fixture-private-token')
    expect(text).toContain('不写进提示词、共享配置、知识库或日志')
  })

  it('uses prepared desktop credentials without copying a secret or assuming the client inherited its environment', () => {
    const text = buildMcpHandoffPrompt({
      mode: 'http', mcpUrl: 'https://tie.example/mcp', workspaceId: 'ws_prepared',
      environmentFile: 'C:\\Users\\Fixture\\Tie\\mcp-environment.sh',
    })
    expect(text).toContain('Tie 已检查并保存上述环境变量')
    expect(text).toContain('C:\\Users\\Fixture\\Tie\\mcp-environment.sh')
    expect(text).toContain('TIE_MCP_TOKEN')
    expect(text).toContain('确认 TIE_MCP_URL 与上述地址一致')
    expect(text).toContain('shell export 格式')
    expect(text).toContain('不要打印文件内容或令牌')
    expect(text).toContain('已有客户端进程不会自动获得新环境')
    expect(text).toContain('确认其实际读到变量后再验收')
    expect(text).toContain('按该客户端支持的语法配置')
    expect(text).toContain('与目标 ID "ws_prepared" 完整相等')
    expect(text).toContain('不要覆盖 Authorization')
    expect(text).not.toContain('/me/')
    expect(text).not.toMatch(/Codex|Cursor|Claude|mcpServers|mcp_servers|bearer_token_env_var/)
  })

  it.each([false, true])('supports a new client while retaining valid existing credentials (alreadyConfigured=%s)', (alreadyConfigured) => {
    const text = buildMcpHandoffPrompt({ mode: 'http', mcpUrl: 'https://tie.example/mcp', alreadyConfigured })
    if (alreadyConfigured) expect(text).toContain('Tie 已为所选客户端准备连接配置，但这不代表当前客户端已经配置')
    expect(text).toContain('保留现有配置和有效凭据')
    expect(text).toContain('不再次索要令牌')
    expect(text).toContain('先让客户端重连或新开会话')
    expect(text).toContain('已有配置的地址或工作区不一致时停止验收并报告差异')
    expect(text).toContain('当前客户端缺少 tie 配置时，按当前客户端支持的原生 HTTP MCP 配置规则')
    expect(text).toContain('继续完成连接验收')
    expect(text).toContain('Authorization: Bearer <MCP token>')
    expect(text).toContain('优先使用客户端已有的有效凭据；确实缺少凭据时')
    expect(text).not.toContain('TIE_MCP_TOKEN')
  })

  it.each([false, true])('requires the exact HTTP workspace before retaining a configuration (alreadyConfigured=%s)', (alreadyConfigured) => {
    const text = buildMcpHandoffPrompt({
      mode: 'http', mcpUrl: 'https://tie.example/mcp',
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

  it('preserves Windows paths and spaces as individual arguments and verifies the full directory', () => {
    const workspacePath = 'D:\\work notes\\notes'
    const cliPath = 'C:\\Program Files\\Tie\\tie-cli.exe'
    const text = buildMcpHandoffPrompt({ mode: 'local', workspaceName: 'notes', workspacePath, cliPath })
    const command = text.split('\n').find((line) => line.startsWith('command '))!
    const args = text.split('\n').find((line) => line.startsWith('args '))!
    expect(JSON.parse(command.slice('command '.length))).toBe(cliPath)
    expect(JSON.parse(args.slice('args '.length))).toEqual(['--workspace', workspacePath, 'mcp', '--local-only'])
    expect(text).toContain(`核对 tie_doctor.workspace 与给定工作区路径 "${workspacePath}"`)
    expect(text).toContain('解析为实际绝对目录')
    expect(text).toContain('必须指向同一目录')
    expect(text).toContain('不能只比较目录名或 transport')
    expect(text).toContain('路径不匹配时停止验收和正文读取')
    expect(text).not.toContain('workspaceId')
  })
})
