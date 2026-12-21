import { expect, test } from '@playwright/test'
import { openSyncWorkspace } from './helpers/sync-workspace'

test('edits dimensions, filters across workspaces and keeps the local group separate', async ({ page }) => {
  await openSyncWorkspace(page, { deviceNotes: true })
  await expect(page.getByText('云端工作区', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('本地工作区', { exact: true }).first()).toBeVisible()
  await page.evaluate(() => window.__tieSyncTest.finish())
  await page.getByRole('treeitem', { name: /测试页面/ }).first().click()
  await page.getByRole('button', { name: '＋ 维度', exact: true }).click()
  await page.getByLabel('维度类型').selectOption('project')
  await page.getByLabel('维度值').fill('tie')
  await page.getByLabel('维度值').press('Enter')
  await page.getByLabel('维度类型').selectOption('account')
  await page.getByLabel('维度值').fill('alice')
  await page.getByLabel('维度值').press('Enter')
  await page.getByRole('button', { name: /维度与标签/ }).click()
  const group = page.getByRole('region', { name: '组合筛选维度' })
  await group.getByRole('button', { name: /tie/ }).click()
  await expect(page.locator('.tagged-pages button')).toHaveCount(2)
  await group.getByRole('button', { name: /office/ }).click()
  await expect(page.locator('.tagged-pages button')).toHaveCount(1)
  await expect(page.locator('.tagged-pages')).toContainText('设备配置')
  await group.getByRole('button', { name: /alice/ }).click()
  await expect(page.locator('.tagged-pages button')).toHaveCount(0)
  await group.getByRole('button', { name: '清除筛选' }).click()
  await expect(page.locator('.tagged-pages')).toHaveCount(0)
})

test('stable local relationships survive a rename and saved filter without sending private aliases', async ({ page }) => {
  const wire: string[] = []
  page.on('request', req => { if (req.url().includes('sync.example.test')) wire.push(req.url() + (req.postData() ?? '')) })
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  await page.getByRole('treeitem', { name: /设备配置/ }).first().click()
  await page.getByRole('button', { name: '关联对象', exact: true }).click()
  const panel = page.getByRole('region', { name: '独立文档关联' })
  await panel.getByLabel('对象类型').selectOption('device')
  await panel.getByLabel('对象名称').fill('PC-Local-A')
  await panel.getByRole('button', { name: '新建对象' }).click()
  await panel.getByRole('button', { name: /关联 · PC-Local-A/ }).click()
  await expect(panel.getByRole('button', { name: /已关联 · PC-Local-A/ })).toBeVisible()
  page.once('dialog', dialog => dialog.accept('PC-Local-B'))
  await panel.getByRole('button', { name: '重命名' }).click()
  await expect(panel.getByRole('button', { name: /已关联 · PC-Local-B/ })).toBeVisible()
  await page.getByRole('button', { name: /维度与标签/ }).click()
  const group = page.getByRole('region', { name: '组合筛选维度' })
  await group.getByRole('button', { name: /PC-Local-B/ }).click()
  await group.getByRole('button', { name: '保存组合' }).click()
  await group.getByRole('button', { name: '清除筛选' }).click()
  await group.getByRole('button', { name: '载入组合' }).click()
  await expect(page.locator('.tagged-pages button')).toHaveCount(1)
  await expect(page.locator('.tagged-pages')).toContainText('设备配置')
  expect(wire.join('')).not.toMatch(/PC-Local|pg_device|src_local_private_fixture/)
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('PC-Local-B')
})

test('publishing requires an explicit preview, verified audience and a separate path acknowledgement', async ({ page }) => {
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  const posts: Record<string, unknown>[] = []
  await page.route('https://sync.example.test/api/v1/workspaces/ws_progress/knowledge/**', route => {
    const req = route.request()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,accept',
      'access-control-allow-methods': 'GET,POST,OPTIONS' }
    if (req.method() === 'POST') {
      expect(req.headers()['x-tie-origin']).toBeUndefined()
      const body = req.postDataJSON()
      posts.push(body)
      return route.fulfill({ headers, json: { pageId: 'pg_new', opId: body.opId, status: 'saved' } })
    }
    return route.fulfill({ headers, json: { version: 1, userId: 'usr_progress', workspaceId: 'ws_progress', publications: 1 } })
  })
  const local = page.getByRole('treeitem', { name: /设备配置/ }).first()
  await local.hover()
  await local.getByRole('button', { name: '页面操作' }).click()
  await page.getByRole('button', { name: /复制本页到云端/ }).click()
  const dialog = page.getByRole('dialog', { name: '发布本地笔记副本' })
  await expect(dialog).toBeVisible()
  const editor = dialog.getByRole('textbox', { name: /正文预览/ })
  await editor.fill('C:\\Users\\Demo')
  await expect(dialog.getByRole('button', { name: '确认发布副本' })).toBeDisabled()
  expect(posts).toHaveLength(0)
  await editor.fill('已核对版本')
  await dialog.getByRole('button', { name: '确认发布副本' }).click()
  await expect(dialog.getByRole('status')).toContainText('pg_new')
  expect(posts).toEqual([{ title: '设备配置', markdown: '已核对版本', includeDeviceValues: false, opId: expect.any(String) }])
  await dialog.getByRole('button', { name: '完成' }).click()
  await expect(local).toBeVisible()
})

test('device aliases on a synced page default to this device, with explicit workspace sharing still available', async ({ page }) => {
  const sent: string[] = []
  page.on('request', req => { if (req.url().includes('sync.example.test')) sent.push(req.url() + (req.postData() ?? '')) })
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  const project = 'ent_aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee'
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,if-match',
    'access-control-allow-methods': 'GET,PATCH,POST,OPTIONS' }
  const posts: unknown[] = []
  await page.route('https://sync.example.test/api/v1/workspaces/ws_progress/knowledge/**', route => {
    if (route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON())
      return route.fulfill({ headers, json: {} })
    }
    return route.fulfill({ headers, json: {
      entities: [{ id: project, visibility: 'workspace', kind: 'project', name: '项目甲', revision: 'v1' }],
      bindings: [{ pageId: 'pg_progress', entityIds: [project], revision: 'r1' }], emptyRevision: 'v0',
    } })
  })
  await page.getByRole('treeitem', { name: /测试页面/ }).first().click()
  await page.getByRole('button', { name: '关联对象', exact: true }).click()
  const panel = page.getByRole('region', { name: '独立文档关联' })
  await panel.getByLabel('对象类型').selectOption('device')
  await expect(panel.getByRole('button', { name: '仅此设备' })).toHaveAttribute('aria-pressed', 'true')
  await panel.getByLabel('对象名称').fill('machine-unique-private')
  await panel.getByRole('button', { name: '新建对象' }).click()
  await panel.getByRole('button', { name: /关联 · machine-unique-private/ }).click()
  await panel.getByRole('button', { name: '保存到服务器' }).click()
  await expect(panel.getByLabel('对象名称')).toHaveValue('')
  await panel.getByLabel('对象名称').fill('machine-shared')
  await panel.getByLabel('库成员可见').check()
  await panel.getByRole('button', { name: '新建对象' }).click()
  await expect.poll(() => posts.length).toBe(1)
  expect(posts[0]).toEqual({ name: 'machine-shared', visibility: 'workspace', kind: 'device' })
  await page.getByRole('button', { name: /维度与标签/ }).click()
  const facets = page.getByRole('region', { name: '组合筛选维度' })
  await facets.getByRole('button', { name: /项目甲/ }).click()
  await facets.getByRole('button', { name: /machine-unique-private/ }).click()
  await expect(page.locator('.tagged-pages button')).toHaveCount(1)
  await expect(page.locator('.tagged-pages')).toContainText('测试页面')
  expect(sent.join('')).not.toContain('machine-unique-private')
})

test('review an explicitly linked project and protect unresolved edits when a relation changes', async ({ page }) => {
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  const project = 'ent_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const calls: unknown[] = []
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,if-match',
    'access-control-allow-methods': 'GET,PATCH,POST,OPTIONS' }
  await page.route('https://sync.example.test/api/v1/workspaces/ws_progress/knowledge/catalog', route => route.fulfill({ headers, json: {
    entities: [{ id: project, visibility: 'workspace', kind: 'project', name: '手册', revision: 'v1' }],
    bindings: [{ pageId: 'pg_progress', entityIds: [project], revision: 'r1' }], emptyRevision: 'v0',
  } }))
  const { createHash } = await import('node:crypto')
  const contentDigest = createHash('sha256').update(JSON.stringify(['测试页面', '# 测试页面\n'])).digest('hex')
  await page.route('https://sync.example.test/api/v1/workspaces/ws_progress/pages/pg_progress/knowledge/**', route => {
    const req = route.request()
    expect(req.headers()['x-tie-origin']).toBeUndefined()
    if (req.method() === 'PATCH') {
      expect(req.headers()['if-match']).toBe('"e1"')
      calls.push(req.postDataJSON())
      return route.fulfill({ headers, status: 412, json: { error: '资料已更新，请重新查看后再修改' } })
    }
    return route.fulfill({ headers, json: {
      version: 1, revision: 'e1', visibility: 'private', state: 'reference', contentDigest, pageUpdatedAt: '2026-11-25T00:00:00Z',
      key: '', value: '', evidence: '', validUntil: null, appliesTo: [], canEdit: true, canVerify: true,
    } })
  })
  await page.getByRole('treeitem', { name: /测试页面/ }).first().click()
  await page.getByRole('button', { name: '关联对象', exact: true }).click()
  const panel = page.getByRole('region', { name: '独立文档关联' })
  await panel.getByRole('button', { name: /登记或查看核实记录/ }).click()
  await panel.getByLabel('事项').fill('sync.git')
  await panel.getByLabel('结论').fill('需要 Git')
  await panel.getByRole('button', { name: '添加适用条件' }).click()
  await panel.getByLabel('等于').fill('Windows')
  await panel.getByLabel('核实依据').fill('C:\\Private\\demo')
  await panel.getByRole('button', { name: '保存为待核实' }).click()
  await expect(panel.getByRole('status')).toContainText('请先移除')
  expect(calls).toEqual([])
  await panel.getByLabel('核实依据').fill('测试通过')
  await panel.getByRole('button', { name: '保存为待核实' }).click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toEqual({ key: 'sync.git', value: '需要 Git', state: 'draft', validUntil: null, evidence: '测试通过',
    appliesTo: [[{ field: 'target.platform', op: 'eq', value: 'Windows' }]] })
  await expect(panel.getByLabel('结论')).toHaveValue('需要 Git')
  await expect(panel.getByRole('status')).toBeVisible()
})
