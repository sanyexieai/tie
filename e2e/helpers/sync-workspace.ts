import { expect, type Page } from '@playwright/test'

type SyncStage = 'connecting' | 'pages' | 'assets' | 'files' | 'reviews'

declare global {
  interface Window {
    __tieSyncTest: {
      calls: number
      loadCalls: number
      resolveCalls: number
      saveCalls: number
      failResolution: boolean
      listenerCount: () => number
      progress: (stage: SyncStage, completed: number, total: number, sourceId?: string) => void
      finish: (report?: Record<string, unknown>) => void
      fail: () => void
    }
  }
}

export async function openSyncWorkspace(page: Page, options: { platform?: 'linux' | 'android'; connected?: boolean; width?: number; deviceNotes?: boolean } = {}) {
  const platform = options.platform ?? 'linux'
  const connected = options.connected !== false
  if (platform === 'android') await page.setViewportSize({ width: options.width ?? 390, height: 844 })
  const endpoint = 'https://sync.example.test'
  const user = { id: 'usr_progress', name: 'Progress Test', email: 'progress@example.test', createdAt: '' }
  await page.clock.install()
  await page.route(`${endpoint}/**`, (route) => {
    const path = new URL(route.request().url()).pathname
    const body = path === '/api/v1/me' ? user
      : path === '/health' ? { ok: true }
      : path === '/api/v1/workspaces' ? [{ id: 'ws_progress', name: '我的工作区', default: true, ownerId: user.id }]
      : []
    return route.fulfill({ json: body, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,accept', 'access-control-allow-methods': 'GET,POST,OPTIONS' } })
  })
  await page.route('**/*latest.json', (route) => route.fulfill({ json: { version: '1.0.52', platforms: {} }, headers: { 'access-control-allow-origin': '*' } }))
  await page.routeWebSocket('wss://sync.example.test/api/v1/live', () => {})
  await page.addInitScript(({ endpoint, user, platform, connected, deviceNotes }) => {
    if (platform === 'android') Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36', configurable: true })
    localStorage.clear()
    localStorage.setItem('tie-backend-servers-v1', JSON.stringify([{ id: 'sync-fixture', endpoint, defaultPrompt: true }]))
    const sourceId = 'local:progress'
    const updatedAt = '2026-11-25T00:00:00Z'
    const snapshot = {
      workspace: { id: 'local_progress', name: '进度测试', sources: [{ id: sourceId, name: '资料库', kind: 'local', path: '/fixture/progress', available: true }] },
      pages: [{ id: 'pg_progress', title: '测试页面', markdown: '# 测试页面\n', icon: '', tags: [] as string[], parentId: null,
        sortKey: 0, storageSourceId: sourceId, storageSourceIds: [sourceId], createdAt: updatedAt, updatedAt, deletedAt: null }],
    }
    if (deviceNotes) {
      const id = 'src_local_private_fixture'
      snapshot.workspace.sources.push({ id, name: '本机知识', kind: 'local', path: '/fixture/device', available: true })
      snapshot.pages.push({ ...snapshot.pages[0]!, id: 'pg_device', storageSourceId: id, storageSourceIds: [id],
        title: '设备配置', markdown: '# 设备配置', tags: ['project:tie', 'device:office', 'team:研发'] })
    }
    let privateDirectory: { revision: string; catalog: unknown } = {
      revision: 'r1', catalog: { entities: [], bindings: [], emptyRevision: 'new' },
    }
    let nextCallback = 1
    const callbacks = new Map<number, (data: unknown) => void>()
    const listeners = new Map<number, string>()
    let pending: { resolve: (value: unknown) => void; reject: (error: Error) => void } | null = null
    const control: Window['__tieSyncTest'] = {
      calls: 0,
      loadCalls: 0,
      resolveCalls: 0,
      saveCalls: 0,
      failResolution: false,
      listenerCount: () => [...listeners.values()].filter((event) => event === 'backend-sync-progress').length,
      progress(stage, completed, total, id = sourceId) {
        for (const [callback, event] of listeners) {
          if (event === 'backend-sync-progress') callbacks.get(callback)?.({ event, id: callback, payload: { sourceId: id, stage, completed, total } })
        }
      },
      finish(report) {
        pending?.resolve(report ?? { pushed: 0, pulled: 0, conflicts: [] })
        pending = null
      },
      fail() {
        pending?.reject(new Error('测试连接中断'))
        pending = null
      },
    }
    Object.assign(window, {
      __tieSyncTest: control,
      __TAURI_OS_PLUGIN_INTERNALS__: { os_type: platform, arch: 'x86_64' },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (_event: string, id: number) => callbacks.delete(id) },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
        transformCallback(callback: (data: unknown) => void) {
          const id = nextCallback++
          callbacks.set(id, callback)
          return id
        },
        async invoke(command: string, args: Record<string, unknown> = {}) {
          if (command === 'plugin:event|listen') { listeners.set(Number(args.handler), String(args.event)); return args.handler }
          if (command === 'plugin:event|unlisten') { listeners.delete(Number(args.eventId)); return }
          if (command === 'plugin:os|type') return platform
          if (command === 'plugin:os|hostname') return 'fixture'
          if (command === 'plugin:app|version') return '1.0.52'
          if (command === 'plugin:updater|check') return null
          if (command === 'load_backend_session') return !connected ? null : { endpoint, accessToken: 'fixture-access', refreshToken: '', accessExpiresAt: '', userId: user.id, email: user.email, name: user.name }
          if (command === 'load_workspace' || command === 'load_mobile_workspace') { control.loadCalls += 1; return snapshot }
          if (command === 'save_page') {
            const draft = args.page as typeof snapshot.pages[number]
            const index = snapshot.pages.findIndex(row => row.id === draft.id)
            if (args.expectedUpdatedAt && snapshot.pages[index]?.updatedAt !== args.expectedUpdatedAt) throw new Error('页面已在其他设备更新')
            control.saveCalls += 1
            if (index < 0) snapshot.pages.push(draft)
            else snapshot.pages[index] = draft
            return draft
          }
          if (command === 'resolve_backend_sync_conflict') {
            control.resolveCalls += 1
            if (control.failResolution) throw new Error('503 fixture service unavailable')
            return { pushed: 1, pulled: 0, conflicts: [] }
          }
          if (command === 'read_private_relations' || command === 'save_private_relations') {
            if (args.sourceId !== 'src_local_private_fixture') throw new Error('wrong partition')
            if (command === 'save_private_relations') {
              if (args.expected !== privateDirectory.revision) throw new Error('stale update')
              privateDirectory = { revision: crypto.randomUUID(), catalog: args.catalog }
            }
            return JSON.parse(JSON.stringify(privateDirectory))
          }
          if (command === 'backend_directory_bindings') return { [sourceId]: 'bound' }
          if (command === 'backend_sync_cursor') return { pg_progress: { local: updatedAt, remote: updatedAt } }
          if (command === 'sync_backend_workspace') {
            control.calls += 1
            return new Promise((resolve, reject) => { pending = { resolve, reject } })
          }
          if (command === 'list_page_reviews') return { entries: [] }
          if (command === 'load_s3_providers' || command === 'list_skill_connections') return []
          return null
        },
      },
    })
  }, { endpoint, user, platform, connected, deviceNotes: options.deviceNotes })
  await page.goto('/')
  if (platform === 'android') {
    const onboarding = page.getByRole('dialog', { name: '绑定服务器', exact: true })
    if (!connected) await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
    const back = page.getByRole('button', { name: '返回列表', exact: true })
    if (await back.isVisible()) await back.click()
    await expect(page.locator('.mobile-home')).toBeVisible()
  } else await expect(page.locator('.sidebar-storage-trigger')).toBeVisible()
  if (connected) {
    await expect.poll(() => page.evaluate(() => window.__tieSyncTest.calls)).toBe(1)
    await expect.poll(() => page.evaluate(() => window.__tieSyncTest.listenerCount())).toBe(1)
  }
}
