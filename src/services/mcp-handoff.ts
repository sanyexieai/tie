export interface McpHandoffClient {
  id: string
  label: string
  configPath?: string | null
}

export type McpHandoffTarget = 'codex' | 'cursor' | 'claude'

const DEFAULT_CONFIG: Record<string, string> = {
  cursor: '~/.cursor/mcp.json',
  codex: '~/.codex/config.toml',
  claude: '~/.claude.json',
}

const ACTOR: Record<string, string> = {
  cursor: 'Cursor',
  codex: 'Codex',
  claude: 'Claude Code',
}

function clientsOrDefault(clients: McpHandoffClient[]) {
  return clients.length
    ? clients
    : [
      { id: 'cursor', label: 'Cursor' },
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
    ]
}

function localConfigLine(client: McpHandoffClient, cli: string, workspace: string) {
  const actor = ACTOR[client.id] ?? client.label
  const config = client.configPath?.trim() || DEFAULT_CONFIG[client.id] || '该客户端的 MCP 配置文件'
  const shape = client.id === 'claude'
    ? `写 type "stdio"、command "${cli}"、args ["mcp"]。`
    : `写 command "${cli}"、args ["mcp"]，不要写 url。`
  return `- ${actor}：${config}。${shape} 环境变量 TIE_WORKSPACE 为 "${workspace}"，TIE_MCP_LOCAL_ONLY 为 "1"。TIE_ACTOR 用「${actor}」，不要写「我」。不要写 command 为 node。`
}

type McpHandoffInput = {
  mode: 'http'
  mcpUrl: string
  client?: McpHandoffTarget
  alreadyConfigured?: boolean
  workspaceId?: string
} | {
  mode: 'local'
  workspaceName: string
  workspacePath: string
  cliPath: string
  clients: McpHandoffClient[]
}

export function buildMcpHandoffPrompt(input: McpHandoffInput) {
  if (input.mode === 'http') {
    const workspaceId = input.workspaceId?.trim()
    return [
      input.alreadyConfigured
        ? `Tie 已为 ${input.client ? ACTOR[input.client] : '目标 Agent'} 写入原生 HTTP MCP 配置，请先进行只读身份核对，再完成连接验收。`
        : '本次 Tie 接入方式已确定为原生 HTTP MCP，按以下参数配置当前 Agent 客户端。',
      '',
      `MCP 地址：${input.mcpUrl.trim()}`,
      ...(workspaceId ? [`目标工作区 ID：${workspaceId}`] : []),
      ...(input.alreadyConfigured ? [
        '先用已有 tie 配置检查上述地址和目标工作区；只有两者与实际诊断一致，才保留现有配置和有效凭据，继续完成连接验收。不要覆盖 Authorization 或改成环境变量占位，不再次索要令牌。',
        '当前会话已有工具时先核对实际工作区；已写入但工具尚未加载时，先让客户端重连或新开会话。地址或工作区不一致时报告差异，请回到 Tie 检查配置，不擅自替换有效授权。',
      ] : [
        '授权：Authorization: Bearer <MCP token>。由用户在同一服务器的 /me/ 页面签发并提供令牌，令牌已绑定工作区。',
        '使用客户端原生 HTTP MCP 配置和 Bearer 凭据管理，连接上述远程地址。',
        '真实令牌通过客户端凭据管理或私有环境变量提供，不写进提示词、共享配置、知识库或日志。',
        '先检查当前名为 tie 的配置。地址、目标工作区与实际诊断一致且授权有效时保留配置和有效凭据，继续验收；工具尚未加载时先重连。只有配置缺失或错误时才执行下面配置步骤，不替换已有有效授权。',
        '仅备份并更新名为 tie 的配置，保留其他 MCP，不新建重名项。',
        ...httpClientConfig(input.client, input.mcpUrl.trim()),
      ]),
      '',
      ...verificationSteps('http', workspaceId),
      '检索先用 tie_tree 按层选择分类，再用 tie_search 的 root/exclude 缩小范围，必要时 tie_get 读全文；写入尽量通过 parentId 归入已有分类。',
    ].join('\n')
  }
  const clients = clientsOrDefault(input.clients)
  const cli = input.cliPath.trim()
  return [
    '本次 Tie 接入方式已确定为本机 MCP 桥接，按以下参数配置当前 Agent 客户端。',
    '',
    `工作区：${input.workspaceName}`,
    `路径：${input.workspacePath}`,
    `tie CLI：${cli}`,
    '连接方式已确定为本地工作区。本机数据读写由此 MCP 进程处理，不自行改变接入模式。',
    '',
    '客户端配置：',
    ...clients.map((client) => localConfigLine(client, cli, input.workspacePath)),
    '仅备份并更新名为 tie 的配置，保留其他 MCP，不新建重名项。',
    '',
    ...verificationSteps('local', input.workspacePath),
    '检索先用 tie_tree 选择分类，再用 tie_search 的 root/exclude 和 tie_get；写入尽量指定 parentId。不要手改 pages 里的 frontmatter。',
  ].join('\n')
}

function verificationSteps(transport: 'http' | 'local', workspace?: string): string[] {
  return [
    '配置写入成功只表示已配置，不能报告当前 Agent 会话已连通。',
    '配置后让客户端重新加载 MCP；如当前会话无法加载新工具，明确说明需重启连接或新开会话，并在重连后继续下面的验收。工具尚未加载时，不要假装已调用它们。',
    `验收依次检查 initialize 握手、tools/list，以及实际调用 tie_doctor；必须看到 ok: true、transport: "${transport}"。`,
    ...(transport === 'http' && workspace ? [
      `实际工作区必须与目标 ID "${workspace}" 完整相等：优先检查 tie_doctor.workspaceId；仅在该字段缺失时，才取 tie_doctor.workspace 路径的最后一段作为 ID（兼容两种路径分隔符并去掉末尾分隔符）。不能用前缀或包含匹配。`,
      '即使地址相同，项目级 MCP 配置或绑定其他知识库的 token 也可能覆盖用户配置。实际工作区不匹配时，停止验收和正文读取，报告差异；不能将该配置保留为有效接入，也不能报告已连通。',
    ] : []),
    ...(transport === 'local' && workspace ? [
      `核对 tie_doctor.workspace 与给定工作区路径 "${workspace}"：将两者解析为实际绝对目录，并按所在平台规范化后，必须指向同一目录；不能只比较目录名或 transport。路径不匹配时停止验收和正文读取，报告差异。`,
    ] : []),
    '再调用 tie_tree(depth=1)，选择一篇可读取的普通页面调用 tie_get，确认真实读取成功；不要求解密页面，不打印正文。空工作区或只有加密页时，说明未验收普通正文，不伪造页面读取成功。',
    '只有当前 Agent 会话实际完成上述调用，才报告该会话已连通。工具列表成功不代表连接正常。',
  ]
}

function httpClientConfig(client: McpHandoffTarget | undefined, mcpUrl: string): string[] {
  if (!client) return []
  const credential = 'TIE_MCP_TOKEN'
  if (client === 'codex') {
    return [
      '目标客户端：Codex。优先使用其原生命令配置用户范围的 HTTP MCP：',
      'codex mcp add tie --url <上面的 MCP 地址> --bearer-token-env-var TIE_MCP_TOKEN',
      '将地址作为一个参数传给原生命令，按当前终端正确转义；也可仅更新用户配置中的以下段落：',
      `[mcp_servers.tie]\nurl = ${JSON.stringify(mcpUrl)}\nbearer_token_env_var = "${credential}"`,
      `将用户安全提供的令牌交给该客户端实际运行环境中的 ${credential}；命令成功不代表运行环境已获得该变量。若客户端有独立凭据入口，使用其凭据入口。`,
    ]
  }
  const tokenReference = client === 'cursor' ? '${env:TIE_MCP_TOKEN}' : '${TIE_MCP_TOKEN}'
  const entry = {
    ...(client === 'claude' ? { type: 'http' } : {}),
    url: mcpUrl,
    headers: { Authorization: `Bearer ${tokenReference}` },
  }
  return [
    `目标客户端：${ACTOR[client]}。在当前用户的私有 MCP 配置中更新 mcpServers.tie，配置内容：`,
    JSON.stringify({ mcpServers: { tie: entry } }, null, 2),
    client === 'claude'
      ? '也可以使用 claude mcp add-json --scope user tie，参数为上面 tie 内的对象，不含 mcpServers 包装。'
      : '使用 Cursor 的用户级 MCP 设置，保留同一文件中的其他服务器。',
    `令牌通过客户端实际运行环境中的 ${credential} 提供；确认客户端能读取该变量，不能把占位文字当成真实授权。`,
  ]
}
