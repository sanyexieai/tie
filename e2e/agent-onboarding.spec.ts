import { expect, test, type Page } from '@playwright/test'

const endpoint = 'https://agent-onboarding.example.test'
const workspaceId = 'ws_onboarding'
const sourceId = 'src_local_onboarding'
const localPath = 'C:\\Tie\\Onboarding'

interface SetupOptions {
  desktop: boolean
  loggedIn: boolean
  cloudHealthy: boolean
  configuredMode?: 'http' | 'local'
  verificationAuthorized?: boolean
  syncConflicts?: boolean
  legacyBridge?: boolean
  clients?: { id: string; label: string; detected: boolean }[]
  environmentPending?: boolean
  environmentError?: string
}

type NativeCall = { command: string; args: Record<string, unknown> }

async function openAgentSetup(page: Page, options: SetupOptions) {
  const user = { id: 'usr_onboarding', name: 'Agent fixture', email: 'agent@example.test', createdAt: '' }
  const remotePage = {
    id: 'pg_onboarding', title: '接入验收页面', icon: '', parentId: null, sortKey: 0,
    markdown: '# 接入验收页面\n\n验收读取成功。', tags: [], deletedAt: null,
    createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
  }
  const rpcCalls: { method: string; params?: { name?: string } }[] = []
  const rpcCredentials: string[] = []
  const unexpectedRequests: string[] = []
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.stack ?? error.message))
  await page.addInitScript(({ options, endpoint, user, workspaceId, sourceId, localPath, remotePage }) => {
    localStorage.clear()
    const profile = {
      endpoint, user: options.loggedIn ? user : null,
      accessToken: options.loggedIn ? 'fixture-account-session' : null, refreshToken: null,
      accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }
    localStorage.setItem('tie-backend-profile-v1', JSON.stringify(profile))
    localStorage.setItem('tie-backend-servers-v1', JSON.stringify([{ id: 'agent-fixture', endpoint, defaultPrompt: false }]))
    localStorage.setItem('tie-backend-workspace-mappings-v1', JSON.stringify({ [sourceId]: workspaceId }))
    const calls: NativeCall[] = []
    const unexpectedCommands: string[] = []
    const copied: string[] = []
    let releaseEnvironment!: () => void
    const environmentReady = options.environmentPending
      ? new Promise<void>((resolve) => { releaseEnvironment = resolve }) : Promise.resolve()
    Object.assign(window, { __TIE_ONBOARDING_TEST__: { calls, unexpectedCommands, copied,
      releaseEnvironment: () => releaseEnvironment?.() } })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { copied.push(text) },
    } })
    if (!options.desktop) return
    const snapshot = {
      workspace: { id: 'workspace_onboarding', name: '本机接入测试', sources: [
        { id: sourceId, name: '本机验收库', kind: 'local', path: localPath, available: true },
      ] },
      pages: [{ ...remotePage, storageSourceId: sourceId, storageSourceIds: [sourceId] }],
    }
    let configuredMode = options.configuredMode ?? null
    let fallbackRequired = options.legacyBridge ?? false
    const status = () => ({
      mcpReady: true, serverPath: 'C:\\Tie\\tie-cli.exe', mcpError: null,
      clients: (options.clients ?? [{ id: 'fixture-agent', label: 'Fixture Agent', detected: true }]).map((client) => ({
        ...client, configured: configuredMode !== null, mode: configuredMode,
        workspacePath: localPath, configPath: `C:\\Users\\Fixture\\${client.id}-config`,
        error: null, backupAvailable: configuredMode === 'http', restartRequired: false,
        fallbackRequired,
      })),
    })
    const verified = (mode: unknown) => ({
      ok: true, transport: mode, error: null, pageRead: true, agentSessionVerified: false,
      checks: ['MCP 握手通过', '工具列表通过', `tie_doctor 确认 transport=${mode}`, '普通页面实际读取通过'],
    })
    Object.assign(window, {
      __TAURI_OS_PLUGIN_INTERNALS__: { os_type: 'windows', arch: 'x86_64' },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        async invoke(command: string, args: Record<string, unknown> = {}) {
          calls.push({ command, args })
          switch (command) {
            case 'load_workspace': return structuredClone(snapshot)
            case 'load_backend_session': return options.loggedIn
              ? { endpoint, accessToken: profile.accessToken, refreshToken: '', accessExpiresAt: profile.accessExpiresAt,
                userId: user.id, name: user.name, email: user.email } : null
            case 'load_s3_provider_metadata':
            case 'load_s3_providers':
            case 'consume_open_file_paths':
            case 'list_skill_connections':
            case 'list_workspace_views':
            case 'list_page_audit_events': return []
            case 'list_page_reviews': return { entries: [] }
            case 'get_change_origin': return { clientId: 'tie-desktop', clientName: 'Tie 桌面', clientVersion: 'test', deviceId: 'dev_onboarding', deviceName: 'Onboarding fixture', platform: 'windows', actor: 'Tie 桌面' }
            case 'refresh_startup_integrations':
            case 'save_backend_session':
            case 'clear_backend_session': return null
            case 'backend_directory_bindings':
              if (args.url !== endpoint || args.userId !== user.id || args.workspaceId !== workspaceId) throw new Error('Unexpected binding scope')
              return { [sourceId]: 'bound' }
            case 'backend_sync_cursor': return {}
            case 'sync_backend_workspace': return { pushed: 0, pulled: 0, conflicts: options.syncConflicts ? [remotePage.id] : [], changed: false, changedPages: [], removedPageIds: [], localVersions: { pages: {}, reviews: {}, assets: {}, files: {}, views: {} } }
            case 'read_native_file_bytes': return [...new TextEncoder().encode(JSON.stringify({ applied: ['href-file-protocol-v1'] }))]
            case 'plugin:os|hostname': return 'Onboarding fixture'
            case 'plugin:app|version': return '1.0.76'
            case 'plugin:updater|check': return null
            case 'agent_mcp_status': return status()
            case 'ensure_agent_mcp_environment':
              await environmentReady
              if (options.environmentError) throw options.environmentError
              return args.mode === 'local' ? null : {
                environmentFile: 'C:\\Users\\Fixture\\Tie\\mcp-environment.sh',
                workspaceId: args.workspaceId || workspaceId,
              }
            case 'configure_agent_mcp':
              configuredMode = args.mode as 'http' | 'local'
              fallbackRequired = false
              return { ...status(), verification: verified(args.mode) }
            case 'verify_agent_mcp': return verified(args.mode)
            case 'plugin:event|listen': return 1
            case 'plugin:event|unlisten': return null
            default:
              unexpectedCommands.push(command)
              throw new Error(`Unexpected native command: ${command}`)
          }
        },
      },
    })
  }, { options, endpoint, user, workspaceId, sourceId, localPath, remotePage })
  await page.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.hostname === '127.0.0.1') return route.continue()
    if (url.pathname.endsWith('latest.json')) return route.fulfill({ json: {
      version: '1.0.76', platforms: { 'windows-x86_64': { url: 'https://example.test/Tie.exe' } },
    }, headers: { 'access-control-allow-origin': '*' } })
    if (url.origin !== endpoint) { unexpectedRequests.push(request.url()); return route.abort() }
    const headers = {
      'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    let body: unknown
    if (url.pathname === '/health') body = { ok: true, mcp: {
      enabled: options.cloudHealthy, running: options.cloudHealthy,
      url: options.cloudHealthy ? `${endpoint}/mcp` : null,
    } }
    else if (url.pathname === '/api/v1/me') body = user
    else if (url.pathname === '/api/v1/workspaces') body = [{ id: workspaceId, name: '云端验收库', default: true, ownerId: user.id }]
    else if (url.pathname === `/api/v1/workspaces/${workspaceId}/sync/manifest`) body = {
      version: 1, revision: 'onboarding-fixture', pages: [{ id: remotePage.id, version: remotePage.updatedAt }], reviews: [], assets: [], files: [], views: [],
    }
    else if (url.pathname === `/api/v1/workspaces/${workspaceId}/pages`) body = [remotePage]
    else if (url.pathname === `/api/v1/workspaces/${workspaceId}/pages/${remotePage.id}`) body = remotePage
    else if (url.pathname === `/api/v1/workspaces/${workspaceId}/pages/${remotePage.id}/reviews`) body = { entries: [] }
    else if (url.pathname === `/api/v1/workspaces/${workspaceId}/files`) body = { files: [] }
    else if (['/api/v1/providers', '/api/v1/invites', '/api/v1/shares', '/api/v1/me/mcp-tokens',
      `/api/v1/workspaces/${workspaceId}/views`, `/api/v1/workspaces/${workspaceId}/sources`].includes(url.pathname)) body = []
    else if (url.pathname === '/mcp' && request.method() === 'POST') {
      const rpc = request.postDataJSON()
      rpcCalls.push(rpc)
      rpcCredentials.push(request.headers().authorization ?? '')
      if (options.verificationAuthorized === false) return route.fulfill({
        status: 401, json: { error: `Rejected ${request.headers().authorization}` }, headers,
      })
      if (rpc.method === 'notifications/initialized') return route.fulfill({ status: 202, headers })
      const value = rpc.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
        : rpc.method === 'tools/list' ? { tools: ['tie_doctor', 'tie_tree', 'tie_get'].map((name) => ({ name })) }
          : rpc.params.name === 'tie_doctor' ? { ok: true, transport: 'http', workspace: `/data/workspaces/${workspaceId}` }
            : rpc.params.name === 'tie_tree' ? [{ id: remotePage.id, title: remotePage.title }]
              : remotePage
      const result = rpc.method === 'tools/call'
        ? { isError: false, content: [{ type: 'text', text: JSON.stringify(value) }] } : value
      body = { jsonrpc: '2.0', id: rpc.id, result }
    } else { unexpectedRequests.push(request.url()); return route.abort() }
    return route.fulfill({ json: body, headers })
  })
  await page.routeWebSocket('**/*', () => {})
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: '页面标题' })).toHaveValue(remotePage.title)
  await page.locator('.sidebar-storage-trigger').click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('button', { name: 'Agent 知识库', exact: true }).click()
  const form = settings.getByRole('region', { name: 'Agent 接入', exact: true })
  await expect(form.getByRole('button', { name: '重新检查接入环境', exact: true })).toBeEnabled()
  const state = () => page.evaluate(() => (window as unknown as {
    __TIE_ONBOARDING_TEST__: { calls: NativeCall[]; unexpectedCommands: string[]; copied: string[] }
  }).__TIE_ONBOARDING_TEST__)
  return { settings, form, state, rpcCalls, rpcCredentials, unexpectedRequests, pageErrors }
}

test('uses a logged-in desktop account to configure native HTTP and keeps service/session verification separate', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: true, cloudHealthy: true,
  })
  await expect(form.getByRole('button', { name: 'MCP 接入方式', exact: true })).toContainText('云端 HTTP 直连')
  await form.locator('summary', { hasText: '快捷配置已发现的客户端' }).click()
  await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
  await expect(form).toContainText('Tie 服务验证通过')
  await expect(form).toContainText('Agent 当前会话：待验收')
  let configured = (await state()).calls.filter((call) => call.command === 'configure_agent_mcp')
  expect(configured).toHaveLength(1)
  expect(configured[0]!.args).toMatchObject({ mode: 'http', mcpUrl: `${endpoint}/mcp`, workspaceId, workspacePath: localPath, token: null, fallbackConfirmed: false })
  const canary = 'fixture-manually-provided-mcp-token'
  await form.locator('input[type="password"]').fill(canary)
  await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
  await expect(form.locator('input[type="password"]')).toHaveValue('')
  await expect(form).toContainText('Tie 服务验证通过')
  await expect(form).toContainText('Agent 当前会话：待验收')
  configured = (await state()).calls.filter((call) => call.command === 'configure_agent_mcp')
  expect(configured[1]!.args.token).toBe(canary)
  expect(await form.innerText()).not.toContain(canary)
  await form.getByRole('button', { name: '复制接入提示词', exact: true }).click()
  await expect(form.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  const copied = (await state()).copied
  expect(copied).toHaveLength(1)
  expect(copied[0]).toContain('不要覆盖 Authorization')
  expect(copied[0]).toContain('不再次索要令牌')
  expect(copied[0]).toContain('当前 Agent')
  expect(copied[0]).toContain('Bearer <MCP token>')
  expect(copied[0]).toContain('TIE_MCP_TOKEN')
  expect(copied[0]).toContain('C:\\Users\\Fixture\\Tie\\mcp-environment.sh')
  expect(copied[0]).not.toMatch(/Codex|Cursor|Claude|bearer_token_env_var|fixture-account-session/)
  expect(copied[0]).not.toContain(canary)
  expect((await state()).unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('waits for the desktop credential environment before copying and clears it when switching to local', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: true, cloudHealthy: true, environmentPending: true,
  })
  const token = 'fixture-copy-time-token'
  await form.locator('input[type="password"]').fill(token)
  await form.getByRole('button', { name: '复制接入提示词', exact: true }).click()
  await expect.poll(async () => (await state()).calls.filter((call) => call.command === 'ensure_agent_mcp_environment').length).toBe(1)
  expect((await state()).copied).toEqual([])
  expect((await state()).calls.find((call) => call.command === 'ensure_agent_mcp_environment')?.args).toEqual({
    mode: 'http', mcpUrl: `${endpoint}/mcp`, workspaceId, token,
  })
  await page.evaluate(() => (window as unknown as {
    __TIE_ONBOARDING_TEST__: { releaseEnvironment: () => void }
  }).__TIE_ONBOARDING_TEST__.releaseEnvironment())
  await expect(form.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  expect((await state()).copied[0]).toContain('TIE_MCP_TOKEN')
  expect((await state()).copied[0]).not.toContain(token)
  await form.getByRole('button', { name: 'MCP 接入方式', exact: true }).click()
  await form.getByRole('option', { name: '本地 MCP', exact: true }).click()
  await form.getByRole('button', { name: '复制接入提示词', exact: true }).click()
  await expect(form.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  const { calls, copied, unexpectedCommands } = await state()
  expect(calls.filter((call) => call.command === 'ensure_agent_mcp_environment')[1]?.args).toEqual({
    mode: 'local', mcpUrl: null, workspaceId: null, token: null,
  })
  expect(copied).toHaveLength(2)
  expect(copied[1]).toContain('--local-only')
  expect(copied[1]).not.toMatch(/TIE_MCP_TOKEN|mcp-environment\.sh|fixture-copy-time-token/)
  expect(unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('persists a manually configured desktop token before clearing it so a logged-out user can copy', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: false, cloudHealthy: true,
  })
  await form.getByRole('button', { name: 'MCP 接入方式', exact: true }).click()
  await form.getByRole('option', { name: '云端 HTTP 直连', exact: true }).click()
  await form.locator('input[type="url"]').fill(`${endpoint}/mcp`)
  const token = 'fixture-logged-out-configured-token'
  await form.locator('input[type="password"]').fill(token)
  await form.locator('summary', { hasText: '快捷配置已发现的客户端' }).click()
  await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
  await expect(form.locator('input[type="password"]')).toHaveValue('')
  await expect(form).toContainText('Tie 服务验证通过')
  const prepared = (await state()).calls.filter((call) => call.command === 'ensure_agent_mcp_environment')
  expect(prepared).toHaveLength(1)
  expect(prepared[0]?.args).toEqual({ mode: 'http', mcpUrl: `${endpoint}/mcp`, token, workspaceId: null })
  await form.getByRole('button', { name: '复制接入提示词', exact: true }).click()
  await expect(form.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  const result = await state()
  expect(result.calls.filter((call) => call.command === 'ensure_agent_mcp_environment')[1]?.args.token).toBeNull()
  expect(result.copied[0]).toContain('TIE_MCP_TOKEN')
  expect(result.copied[0]).not.toContain(token)
  expect(result.unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('retains the manually configured token when saving its desktop environment fails', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: false, cloudHealthy: true, environmentError: '无法写入 MCP 私有环境文件',
  })
  await form.getByRole('button', { name: 'MCP 接入方式', exact: true }).click()
  await form.getByRole('option', { name: '云端 HTTP 直连', exact: true }).click()
  await form.locator('input[type="url"]').fill(`${endpoint}/mcp`)
  const token = 'fixture-retained-configured-token'
  await form.locator('input[type="password"]').fill(token)
  await form.locator('summary', { hasText: '快捷配置已发现的客户端' }).click()
  await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
  await expect(form.getByRole('alert')).toContainText('无法写入 MCP 私有环境文件')
  await expect(form.locator('input[type="password"]')).toHaveValue(token)
  expect((await state()).copied).toEqual([])
  expect((await state()).unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('reports desktop environment write failure without copying an incomplete handoff', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: true, cloudHealthy: true, environmentError: '无法写入 MCP 私有环境文件',
  })
  await form.getByRole('button', { name: '复制接入提示词', exact: true }).click()
  await expect(form.getByRole('alert')).toContainText('无法写入 MCP 私有环境文件')
  expect((await state()).copied).toEqual([])
  await expect(form.getByRole('button', { name: '已复制', exact: true })).toHaveCount(0)
  expect((await state()).unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('configures an installed but logged-out desktop as an explicit local connection', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: false, cloudHealthy: false,
  })
  await expect(form.getByRole('button', { name: 'MCP 接入方式', exact: true })).toContainText('本地 MCP')
  await form.locator('summary', { hasText: '快捷配置已发现的客户端' }).click()
  await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
  await expect(form).toContainText('实际通道：local')
  const configured = (await state()).calls.filter((call) => call.command === 'configure_agent_mcp')
  expect(configured).toHaveLength(1)
  expect(configured[0]!.args).toMatchObject({ mode: 'local', workspacePath: localPath, mcpUrl: null, fallbackConfirmed: false })
  expect((await state()).unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

for (const legacyBridge of [false, true]) {
  test(`requires explicit confirmation before replacing an existing ${legacyBridge ? 'legacy cloud bridge' : 'HTTP connection'} with local fallback`, async ({ page }) => {
    const { form, state, pageErrors } = await openAgentSetup(page, {
      desktop: true, loggedIn: true, cloudHealthy: false,
      configuredMode: legacyBridge ? 'local' : 'http', legacyBridge,
    })
    await expect(form.getByRole('button', { name: 'MCP 接入方式', exact: true })).toContainText('本地 MCP')
    await form.locator('summary', { hasText: '快捷配置已发现的客户端' }).click()
    await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
    await expect(form.getByRole('button', { name: '确认切换本地并验证', exact: true })).toBeVisible()
    expect((await state()).calls.filter((call) => call.command === 'configure_agent_mcp')).toHaveLength(0)
    await form.getByRole('button', { name: '确认切换本地并验证', exact: true }).click()
    await expect(form).toContainText('Tie 服务验证通过')
    const configured = (await state()).calls.filter((call) => call.command === 'configure_agent_mcp')
    expect(configured).toHaveLength(1)
    expect(configured[0]!.args).toMatchObject({ mode: 'local', fallbackConfirmed: true })
    expect(pageErrors).toEqual([])
  })
}

test('blocks local-to-HTTP recovery when the original local workspace has conflicts even without selecting a backup', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: true, cloudHealthy: true, configuredMode: 'local', syncConflicts: true,
  })
  await expect(form.getByRole('button', { name: 'MCP 接入方式', exact: true })).toContainText('云端 HTTP 直连')
  await form.getByRole('button', { name: 'MCP 本地工作区', exact: true }).click()
  await form.getByRole('option', { name: '不配置本地备用', exact: true }).click()
  await form.locator('summary', { hasText: '快捷配置已发现的客户端' }).click()
  const syncsBefore = (await state()).calls.filter((call) => call.command === 'sync_backend_workspace').length
  await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
  await expect(form.getByRole('alert')).toContainText('本地仍有待同步内容或冲突')
  const calls = (await state()).calls
  expect(calls.filter((call) => call.command === 'sync_backend_workspace').length).toBeGreaterThan(syncsBefore)
  expect(calls.filter((call) => call.command === 'configure_agent_mcp')).toEqual([])
  expect((await state()).unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('verifies HTTP from a browser without native tools and never copies the supplied token into the handoff', async ({ page }) => {
  const { form, state, rpcCalls, rpcCredentials, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: false, loggedIn: true, cloudHealthy: true,
  })
  await expect(form.getByRole('button', { name: '一键检查并配置', exact: true })).toHaveCount(0)
  const token = 'fixture-browser-mcp-secret'
  await form.locator('input[type="password"]').fill(token)
  await form.getByRole('button', { name: '验证真实连接', exact: true }).click()
  await expect(form).toContainText('Tie 服务验证通过')
  await expect(form).toContainText('已读取页面验证')
  await expect(form).toContainText('Agent 当前会话：待验收')
  expect(rpcCalls.map((call) => call.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call', 'tools/call'])
  expect(rpcCalls.filter((call) => call.method === 'tools/call').map((call) => call.params?.name)).toEqual(['tie_doctor', 'tie_tree', 'tie_get'])
  expect(rpcCredentials.every((credential) => credential === `Bearer ${token}`)).toBe(true)
  await expect(form.getByRole('button', { name: '接入提示词客户端', exact: true })).toHaveCount(0)
  await form.getByRole('button', { name: '复制接入提示词', exact: true }).click()
  await expect(form.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  const copied = (await state()).copied
  expect(copied).toHaveLength(1)
  expect(copied[0]).toContain(`${endpoint}/mcp`)
  expect(copied[0]).toContain('凭据')
  expect(copied[0]).not.toContain(token)
  expect(copied[0]).not.toMatch(/Codex|Cursor|Claude|TIE_MCP_TOKEN|tie-cli|TIE_WORKSPACE|TIE_MCP_LOCAL_ONLY|stdio|tie mcp|C:\\Tie/)
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(token)
  expect((await state()).calls).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('offers quick setup for the clients discovered by the backend', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: false, cloudHealthy: false,
    clients: [
      { id: 'example-agent', label: 'Example Agent', detected: true },
      { id: 'absent-agent', label: 'Absent Agent', detected: false },
    ],
  })
  await expect(form.getByRole('button', { name: '接入提示词客户端', exact: true })).toHaveCount(0)
  await expect(form.getByRole('button', { name: '一键检查并配置', exact: true })).toBeHidden()
  await expect(form.getByRole('button', { name: '复制接入提示词', exact: true })).toBeVisible()
  await expect(form.getByRole('button', { name: '验证真实连接', exact: true })).toBeVisible()
  await form.locator('summary', { hasText: '快捷配置已发现的客户端' }).click()
  await expect(form.getByRole('checkbox')).toHaveCount(1)
  await expect(form.getByRole('checkbox', { name: /Example Agent/ })).toBeChecked()
  await expect(form).not.toContainText('Absent Agent')
  await form.getByRole('button', { name: '一键检查并配置', exact: true }).click()
  await expect(form).toContainText('Tie 服务验证通过')
  const configured = (await state()).calls.filter((call) => call.command === 'configure_agent_mcp')
  expect(configured).toHaveLength(1)
  expect(configured[0]!.args.clients).toEqual(['example-agent'])
  expect((await state()).unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('supports generic local handoff and verification without a discovered client', async ({ page }) => {
  const { form, state, unexpectedRequests, pageErrors } = await openAgentSetup(page, {
    desktop: true, loggedIn: false, cloudHealthy: false, clients: [],
  })
  await expect(form.getByRole('checkbox')).toHaveCount(0)
  await expect(form.getByRole('button', { name: '接入提示词客户端', exact: true })).toHaveCount(0)
  await form.getByRole('button', { name: '验证真实连接', exact: true }).click()
  await expect(form).toContainText('实际通道：local')
  await form.getByRole('button', { name: '复制接入提示词', exact: true }).click()
  await expect(form.getByRole('button', { name: '已复制', exact: true })).toBeVisible()
  const { calls, copied, unexpectedCommands } = await state()
  expect(copied).toHaveLength(1)
  expect(copied[0]).toContain('--workspace')
  expect(copied[0]).toContain('--local-only')
  expect(copied[0]).not.toMatch(/Codex|Cursor|Claude|TIE_WORKSPACE|TIE_MCP_LOCAL_ONLY|TIE_ACTOR/)
  expect(calls.filter((call) => call.command === 'verify_agent_mcp')).toHaveLength(1)
  expect(calls.filter((call) => call.command === 'configure_agent_mcp')).toHaveLength(0)
  expect(calls.filter((call) => call.command === 'ensure_agent_mcp_environment').map((call) => call.args)).toEqual([
    { mode: 'local', mcpUrl: null, workspaceId: null, token: null },
  ])
  expect(unexpectedCommands).toEqual([])
  expect(unexpectedRequests).toEqual([])
  expect(pageErrors).toEqual([])
})

test('reports rejected HTTP authorization without claiming service connectivity or exposing the credential', async ({ page }) => {
  const { form, state, rpcCalls, pageErrors } = await openAgentSetup(page, {
    desktop: false, loggedIn: true, cloudHealthy: true, verificationAuthorized: false,
  })
  const token = 'fixture-rejected-secret'
  await form.locator('input[type="password"]').fill(token)
  await form.getByRole('button', { name: '验证真实连接', exact: true }).click()
  await expect(form.locator('.mcp-verification')).toContainText('连接验证未通过')
  await expect(form.locator('.mcp-verification')).toContainText('MCP 授权未通过')
  await expect(form).not.toContainText('Tie 服务验证通过')
  expect(await form.innerText()).not.toContain(token)
  expect(rpcCalls.map((call) => call.method)).toEqual(['initialize'])
  expect((await state()).calls).toEqual([])
  expect(pageErrors).toEqual([])
})
