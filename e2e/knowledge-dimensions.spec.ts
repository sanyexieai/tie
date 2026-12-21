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

test('project splits require a reviewed selection and keep device-only names local', async ({ page }) => {
  const requests: string[] = []
  page.on('request', req => { if (req.url().includes('sync.example.test')) requests.push(req.url() + (req.postData() ?? '')) })
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  await page.getByRole('treeitem', { name: /设备配置/ }).first().click()
  await page.getByRole('button', { name: '关联对象', exact: true }).click()
  const panel = page.getByRole('region', { name: '独立文档关联' })
  await panel.getByLabel('对象类型').selectOption('project')
  for (const name of ['PrivateFrom', 'PrivateTo']) {
    await panel.getByLabel('对象名称').fill(name)
    await panel.getByRole('button', { name: '新建对象' }).click()
    await expect(panel.getByRole('button', { name: new RegExp('关联 · ' + name) })).toBeVisible()
  }
  await panel.getByRole('button', { name: /关联 · PrivateFrom/ }).click()
  await expect(panel.getByRole('button', { name: /已关联 · PrivateFrom/ })).toBeVisible()
  await page.getByRole('button', { name: /维度与标签/ }).click()
  await page.getByText('拆分或合并项目关联').click()
  const org = page.locator('details.organize')
  await org.locator('select').first().selectOption({ index: 1 })
  await org.locator('select').last().selectOption({ index: 1 })
  await expect(org).toContainText('设备配置')
  await org.getByLabel('同时保留原项目关联').uncheck()
  await org.getByRole('button', { name: '选择当前全部可调整页' }).click()
  page.once('dialog', dialog => dialog.accept())
  await org.getByRole('button', { name: '核对 1 页并调整关联' }).click()
  await expect(org.getByRole('status')).toContainText('整理 1 页')
  const facets = page.getByRole('region', { name: '组合筛选维度' })
  await expect(facets.getByRole('button', { name: /PrivateFrom/ })).toHaveCount(0)
  await facets.getByRole('button', { name: /PrivateTo/ }).click()
  await expect(page.locator('.tagged-pages')).toContainText('设备配置')
  expect(requests.join('')).not.toMatch(/PrivateFrom|PrivateTo|src_local_private_fixture|pg_device/)
})

test('personal cloud filters use stable server references and recheck the complete scope before applying', async ({ page }) => {
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  const project = 'ent_aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee'
  const common = { version: 1, userId: 'usr_progress', workspaceId: 'ws_progress' }
  const sent: unknown[] = []
  let revoked = false
  await page.route('https://sync.example.test/api/v1/workspaces/ws_progress/knowledge/**', route => {
    const req = route.request()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,accept,if-match',
      'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS' }
    if (req.method() === 'OPTIONS') return route.fulfill({ headers, json: {} })
    if (req.url().endsWith('/filters')) {
      if (req.method() === 'POST') {
        expect(req.headers()['if-match']).toBe('"f0"')
        sent.push(req.postDataJSON())
      }
      const filters = revoked ? [{ id: 'x', unavailable: true }] : sent.map(row => ({ ...(row as object), id: 'x' }))
      return route.fulfill({ headers, json: { ...common, revision: 'f' + sent.length, filters } })
    }
    if (req.url().endsWith('/review')) return route.fulfill({ headers, json: { ...common,
      items: [{ projectId: project, pageId: 'pg_progress', reason: 'expired' }] } })
    return route.fulfill({ headers, json: {
      entities: [{ id: project, kind: 'project', visibility: 'workspace', name: '云端项目', revision: 'v1' }],
      bindings: [{ pageId: 'pg_progress', entityIds: [project], revision: 'r1' }], emptyRevision: 'v0',
    } })
  })
  await page.getByRole('button', { name: /维度与标签/ }).click()
  const group = page.getByRole('region', { name: '组合筛选维度' })
  await group.getByRole('button', { name: /云端项目/ }).click()
  const shelf = page.getByRole('region', { name: '云端个人组合' })
  await shelf.getByRole('button', { name: '云端组合' }).click()
  await group.getByRole('button', { name: /office/ }).click()
  await expect(shelf.getByLabel('个人组合名称')).toHaveCount(0)
  await group.getByRole('button', { name: /office/ }).click()
  await shelf.getByLabel('个人组合名称').fill('跨设备个人筛选')
  await shelf.getByRole('button', { name: '保存到我的账号' }).click()
  const saved = shelf.getByRole('button', { name: /跨设备个人筛选/ })
  await expect(saved).toBeVisible()
  expect(sent).toEqual([{ name: '跨设备个人筛选', all: false, references: [{ workspaceId: 'ws_progress', entityId: project }] }])
  await group.getByRole('button', { name: '清除筛选' }).click()
  await saved.click()
  await expect(page.locator('.tagged-pages button')).toHaveCount(1)
  await expect(page.locator('.tagged-pages')).toContainText('测试页面')
  const review = page.getByRole('region', { name: '资料待整理' })
  await review.getByRole('button', { name: '待整理' }).click()
  await expect(review.locator('.review-row')).toContainText('已过期')
  await group.getByRole('button', { name: '清除筛选' }).click()
  revoked = true
  await saved.click()
  await expect(shelf.getByRole('status')).toContainText('未应用')
  await expect(saved).toHaveCount(0)
  await expect(page.locator('.tagged-pages')).toHaveCount(0)
})

test('a publication reminder retains only the original page reference on the device', async ({ page }) => {
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  const posts: string[] = []
  page.on('request', req => { if (req.url().includes('/knowledge/') && req.method() === 'POST') posts.push(req.url()) })
  const local = page.getByRole('treeitem', { name: /设备配置/ }).first()
  await local.hover()
  await local.getByRole('button', { name: '页面操作' }).click()
  await page.getByRole('button', { name: /复制本页到云端/ }).click()
  const dialog = page.getByRole('dialog', { name: '发布本地笔记副本' })
  await dialog.getByRole('textbox', { name: /正文预览/ }).fill('preview-only-notes-12345')
  await dialog.getByRole('button', { name: '提醒我稍后发布原页' }).click()
  await dialog.getByRole('button', { name: '取消' }).click()
  await page.getByRole('button', { name: /维度与标签/ }).click()
  const review = page.getByRole('region', { name: '资料待整理' })
  await review.getByRole('button', { name: '待整理' }).click()
  await review.getByLabel('整理原因').selectOption('publish')
  await expect(review.locator('.review-row')).toContainText('设备配置')
  await review.getByRole('button', { name: '核对原页' }).click()
  await expect(dialog.getByRole('textbox', { name: /正文预览/ })).toHaveValue('# 设备配置')
  await dialog.getByRole('button', { name: '取消' }).click()
  await review.getByRole('button', { name: '移除提醒' }).click()
  await expect(review.locator('.review-row')).toHaveCount(0)
  expect(posts).toHaveLength(0)
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('preview-only-notes')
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
  await dialog.getByText(/附带普通标签/).click()
  await dialog.getByLabel('project:tie').check()
  await dialog.getByLabel('device:office').check()
  await expect(dialog.getByRole('button', { name: '确认发布副本' })).toBeDisabled()
  await dialog.getByLabel('device:office').uncheck()
  await dialog.getByRole('button', { name: '确认发布副本' }).click()
  await expect(dialog.getByRole('status')).toContainText('pg_new')
  expect(posts).toEqual([{ title: '设备配置', markdown: '已核对版本', tags: ['project:tie'], includeDeviceValues: false, opId: expect.any(String) }])
  await dialog.getByRole('button', { name: '完成' }).click()
  await expect(local).toBeVisible()
})

test('linking a matching copy requires consent and supports pull, pause and unlink', async ({ page }) => {
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  const remote = { version: 1, userId: 'usr_progress', workspaceId: 'ws_progress', pageId: 'pg_new', audience: 'b'.repeat(64),
    title: '设备配置', markdown: '# 设备配置', revision: 'a'.repeat(64) }
  const writes: string[] = []
  await page.route('https://sync.example.test/api/v1/workspaces/ws_progress/knowledge/**', route => {
    const req = route.request()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,accept,if-match',
      'access-control-allow-methods': 'GET,POST,PUT,OPTIONS' }
    if (req.method() === 'POST') return route.fulfill({ headers, json: { pageId: 'pg_new', opId: req.postDataJSON().opId, status: 'saved' } })
    if (req.method() === 'PUT') writes.push(req.postData() || '')
    if (req.url().includes('/links/')) return route.fulfill({ headers, json: remote })
    return route.fulfill({ headers, json: { version: 1, userId: 'usr_progress', workspaceId: 'ws_progress', publications: 1, links: 1 } })
  })
  const local = page.getByRole('treeitem', { name: /设备配置/ }).first()
  await local.hover()
  await local.getByRole('button', { name: '页面操作' }).click()
  await page.getByRole('button', { name: /复制本页到云端/ }).click()
  const dialog = page.getByRole('dialog', { name: '发布本地笔记副本' })
  await dialog.getByRole('button', { name: '确认发布副本' }).click()
  const link = dialog.getByRole('region', { name: '持续同步' })
  const start = link.getByRole('button', { name: '启用持续同步' })
  await expect(start).toBeDisabled()
  await link.getByRole('checkbox').check()
  await start.click()
  await expect(link.getByText('已同步', { exact: true })).toBeVisible()
  remote.markdown = '# 设备配置\n来自云端'
  remote.revision = 'c'.repeat(64)
  await link.getByRole('button', { name: '立即同步' }).click()
  await expect(link).toContainText('已接收云端修改')
  await link.getByRole('button', { name: '对照两侧' }).click()
  await expect(link.locator('details').first()).toContainText('来自云端')
  await link.getByRole('button', { name: '暂停同步' }).click()
  await expect(link).toContainText('已暂停')
  await link.getByRole('button', { name: /解除同步/ }).click()
  await expect(link.getByRole('button', { name: /解除同步/ })).toHaveCount(0)
  expect(writes).toEqual([])
})

test('automatic saves stop before any outgoing write and a device line can be split or deliberately synced', async ({ page }) => {
  await openSyncWorkspace(page, { deviceNotes: true })
  await page.evaluate(() => window.__tieSyncTest.finish())
  await page.getByRole('treeitem', { name: /测试页面/ }).first().click()
  const content = page.locator('.tiptap').first()
  const notice = page.getByRole('region', { name: '核对写入范围' })
  const snapshot = () => page.evaluate(async () => {
    const api = (window as unknown as { __TAURI_INTERNALS__: { invoke: (name: string) =>
      Promise<{ pages: { id: string; markdown: string; storageSourceId: string }[] }> } }).__TAURI_INTERNALS__
    return (await api.invoke('load_workspace')).pages
  })
  await content.press('Control+End')
  await page.keyboard.insertText('通用步骤')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('/home/demo/device-private')
  await expect(notice).toContainText('已暂停保存')
  await page.keyboard.press('Control+s')
  await page.waitForTimeout(850)
  expect(JSON.stringify(await snapshot())).not.toContain('device-private')
  await notice.getByText('查看并拆分').click()
  await expect(notice).toContainText('通用步骤')
  await notice.getByText('分开保存两份').click()
  await expect(notice).toContainText('已保存本机记录')
  await expect.poll(async () => (await snapshot()).find(p => p.id === 'pg_progress')?.markdown).toContain('通用步骤')
  const result = await snapshot()
  expect(result.filter(p => p.markdown.includes('device-private')).map(p => p.storageSourceId)).toEqual(['src_local_private_fixture'])
  await expect(content).not.toContainText('device-private')
  await content.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('/home/demo/shared-doc')
  await notice.getByText('确认在当前工作区保留设备信息').click()
  await expect.poll(async () => (await snapshot()).find(p => p.id === 'pg_progress')?.markdown).toContain('shared-doc')
  await content.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('password=sample')
  await expect(notice).toContainText('疑似包含凭据')
  await page.keyboard.press('Control+s')
  expect(JSON.stringify(await snapshot())).not.toContain('password=sample')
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
      key: '', value: '', evidence: '', validUntil: null, appliesTo: [], requirements: [], canEdit: true, canVerify: true,
    } })
  })
  await page.getByRole('treeitem', { name: /测试页面/ }).first().click()
  await page.getByRole('button', { name: '关联对象', exact: true }).click()
  const panel = page.getByRole('region', { name: '独立文档关联' })
  await panel.getByRole('button', { name: /登记或查看核实记录/ }).click()
  await panel.getByLabel('事项').fill('sync.git')
  await panel.getByLabel('结论').fill('需要 Git')
  await panel.getByLabel('Tie 进程能否使用 Git').check()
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
    requirements: ['sync.git.status'], appliesTo: [[{ field: 'target.platform', op: 'eq', value: 'Windows' }]] })
  await expect(panel.getByLabel('结论')).toHaveValue('需要 Git')
  await expect(panel.getByRole('status')).toBeVisible()
})
