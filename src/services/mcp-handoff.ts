type McpHandoffInput = {
  mode: 'http'
  mcpUrl: string
  alreadyConfigured?: boolean
  workspaceId?: string
  environmentFile?: string
} | {
  mode: 'local'
  workspaceName: string
  workspacePath: string
  cliPath: string
}

export function buildMcpHandoffPrompt(input: McpHandoffInput) {
  if (input.mode === 'http') {
    const workspaceId = input.workspaceId?.trim()
    return [
      '本次 Tie 接入方式已确定为原生 HTTP MCP，以下参数适用于支持 HTTP MCP 的 Agent 客户端。',
      '',
      'MCP 服务名称：tie',
      `MCP 地址：${input.mcpUrl.trim()}`,
      ...(workspaceId ? [`目标工作区 ID：${workspaceId}`] : []),
      '先检查当前客户端已有的 tie 配置，并进行只读身份核对；配置存在不代表当前会话已经加载该连接。',
      ...(input.alreadyConfigured ? [
        'Tie 已为所选客户端准备连接配置，但这不代表当前客户端已经配置。',
      ] : []),
      '先用已有 tie 配置检查上述地址和目标工作区；只有两者与实际诊断一致且授权有效，才保留现有配置和有效凭据，继续完成连接验收。对有效配置，不要覆盖 Authorization 或改成环境变量占位，不再次索要令牌。',
      '当前会话已有工具时先核对实际工作区；已写入但工具尚未加载时，先让客户端重连或新开会话。已有配置的地址或工作区不一致时停止验收并报告差异，请回到 Tie 检查配置，不擅自替换有效授权。',
      '当前客户端缺少 tie 配置时，按当前客户端支持的原生 HTTP MCP 配置规则，将上述地址配置为名为 tie 的服务；使用客户端自己的设置入口、配置结构和凭据管理方式。',
      ...(input.environmentFile ? [
        '授权：Authorization: Bearer <MCP token>。优先使用客户端已有的有效凭据；确实缺少凭据时，使用 Tie 已保存的 TIE_MCP_TOKEN，地址为 TIE_MCP_URL。',
        `Tie 已检查并保存上述环境变量，私有环境文件：${input.environmentFile}`,
        '先检查客户端运行环境中的 TIE_MCP_TOKEN 是否存在，并确认 TIE_MCP_URL 与上述地址一致；不要输出变量值。',
        '客户端尚未继承环境时，后台安全读取该 shell export 格式的私有环境文件，将变量加载到客户端实际运行环境或私有凭据设置；不要打印文件内容或令牌，也不要复制到聊天、提示词、共享配置、知识库或日志。已有客户端进程不会自动获得新环境，需要重新加载环境并重启连接或客户端，确认其实际读到变量后再验收。',
      ] : [
        '授权：Authorization: Bearer <MCP token>。优先使用客户端已有的有效凭据；确实缺少凭据时，由用户在同一服务器的 /me/ 页面签发并安全提供令牌，令牌已绑定工作区。',
      ]),
      '真实令牌通过客户端凭据管理或私有环境变量提供，不写进提示词、共享配置、知识库或日志。',
      '如果客户端使用环境变量引用，按该客户端支持的语法配置，并确认其实际运行环境能读取凭据；不要把占位文字当成真实授权。',
      '仅备份并更新名为 tie 的配置，保留其他 MCP，不新建重名项。',
      '连接失败时报告原因；未经用户确认，不切换接入方式。',
      '',
      ...verificationSteps('http', workspaceId),
      '检索先用 tie_tree 按层选择分类，再用 tie_search 的 root/exclude 缩小范围，必要时 tie_get 读全文；写入尽量通过 parentId 归入已有分类。',
    ].join('\n')
  }
  const cli = input.cliPath.trim()
  return [
    '本次 Tie 接入方式已确定为本机 MCP 桥接，以下参数适用于支持 stdio MCP 的 Agent 客户端。',
    '',
    `工作区：${input.workspaceName}`,
    `路径：${input.workspacePath}`,
    `tie CLI：${cli}`,
    '连接方式已确定为本地工作区。本机数据读写由此 MCP 进程处理，不自行改变接入模式。',
    '',
    '先检查当前客户端已有的 tie 配置；命令、参数和实际工作区一致时保留配置，继续连接验收。',
    '如果已有配置使用 HTTP 或云端优先桥接，不要直接覆盖为本地；必须先在 Tie 中核对原工作区，并由用户确认切换接入方式。复制这段提示词本身不代表已确认降级。',
    '配置缺失或错误时，按当前客户端的原生 MCP 配置规则填写以下连接参数：',
    'MCP 服务名称：tie',
    '传输方式：stdio',
    `command ${JSON.stringify(cli)}`,
    `args ${JSON.stringify(['--workspace', input.workspacePath, 'mcp', '--local-only'])}`,
    'command 使用上述 tie CLI 的绝对路径；args 中每一项独立传递，包含空格的路径仍是一个参数。',
    '运行所需的环境由 Tie 在安装后的首次启动及后续启动、登录时准备，复制接入提示词前再次检查；无须在各个 Agent 的 MCP 配置里逐项填写环境变量。',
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
