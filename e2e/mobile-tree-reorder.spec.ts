import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test'

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

test.beforeEach(async ({ page }) => {
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true, service: 'tie-backend', mcp: { enabled: false, running: false, url: null } } }))
  await page.addInitScript(() => {
    if (localStorage.getItem('tie-mobile-reorder-fixture')) return
    localStorage.clear()
    localStorage.setItem('tie-mobile-reorder-fixture', '1')
    const sourceId = 'source-demo-local'
    const at = '2026-12-05T00:00:00.000Z'
    const makePage = (id: string, title: string, sortKey: number) => ({
      id, title, parentId: null, sortKey, markdown: `# ${title}\n\n页面正文。`, icon: '', tags: [],
      createdAt: at, updatedAt: at, deletedAt: null, storageSourceId: sourceId, storageSourceIds: [sourceId],
    })
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'mobile-reorder-test', name: '我的知识库', sources: [{ id: sourceId, name: '浏览器演示工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages: [
        makePage('pg_move', '待整理页面', 0),
        makePage('pg_target', '目标分类', 1),
        ...Array.from({ length: 30 }, (_, index) => makePage(`pg_extra_${index}`, `其他页面 ${index + 1}`, index + 2)),
      ],
    }))
    localStorage.setItem('tie-workspace-preferences-v1:mobile-reorder-test', JSON.stringify({
      favoritePageIds: [], recentPageIds: ['pg_move'], collapsedPageIds: [], activeViewId: null,
      spellcheckEnabled: true, sourceMode: false, storageSourceOrder: [], skillsSectionCollapsed: true,
    }))
  })
  await page.goto('/')
  await page.getByRole('dialog', { name: '绑定服务器', exact: true }).getByRole('button', { name: '关闭', exact: true }).click()
  await expect(row(page, 'pg_move')).toBeVisible()
})

const home = (page: Page) => page.locator('.mobile-home')
const row = (page: Page, id: string) => home(page).locator(`[data-page-tree-id="${id}"]`)
const menu = (page: Page) => page.locator('.tree-action-menu-portal[role="menu"]')

async function hierarchy(page: Page) {
  return page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('tie-demo-workspace-v1')!)
    return saved.pages.map(({ id, parentId, sortKey }: { id: string; parentId: string | null; sortKey: number }) => ({ id, parentId, sortKey }))
  })
}

async function openActions(page: Page, id = 'pg_move') {
  await row(page, id).getByRole('button', { name: '页面操作', exact: true }).tap()
  await expect(menu(page)).toBeVisible()
}

async function enableReorder(page: Page) {
  await openActions(page)
  await menu(page).getByRole('button', { name: '调整层级', exact: true }).tap()
  await expect(home(page).getByRole('button', { name: '完成调整', exact: true })).toBeVisible()
  const handle = row(page, 'pg_move').getByRole('button', { name: '拖动调整层级', exact: true })
  await expect(handle).toBeVisible()
  expect((await handle.boundingBox())?.x, 'The entire drag handle must clear the Android Back gesture edge').toBeGreaterThanOrEqual(40)
}

async function expectReorderDisabled(page: Page) {
  await expect(home(page).locator('.tree-drag-handle, .top-level-drop-zone')).toHaveCount(0)
  await expect(home(page).getByRole('button', { name: '完成调整', exact: true })).toHaveCount(0)
  await expect(row(page, 'pg_move')).toHaveAttribute('draggable', 'false')
}

async function center(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('Touch target is not visible')
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

async function touchPath(session: CDPSession, from: { x: number; y: number }, to: { x: number; y: number }) {
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
  for (let step = 1; step <= 12; step += 1) {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: from.x + (to.x - from.x) * step / 12, y: from.y + (to.y - from.y) * step / 12 }],
    })
  }
}

async function startReparentTouch(page: Page, session: CDPSession) {
  await touchPath(session, await center(row(page, 'pg_move').getByRole('button', { name: '拖动调整层级', exact: true })), await center(row(page, 'pg_target')))
  await expect(page.locator('body')).toHaveClass(/page-tree-reordering/)
  await expect(row(page, 'pg_target')).toHaveClass(/drag-over/)
}

test('normal mobile browsing scrolls from the left edge without rearranging pages or accepting HTML5 drops', async ({ page, context }) => {
  const original = await hierarchy(page)
  await expectReorderDisabled(page)
  const dataTransfer = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.setData('text/plain', 'pg_move')
    return data
  })
  const target = await center(row(page, 'pg_target'))
  await row(page, 'pg_target').dispatchEvent('dragover', { dataTransfer, clientX: target.x, clientY: target.y })
  await row(page, 'pg_target').dispatchEvent('drop', { dataTransfer, clientX: target.x, clientY: target.y })
  await dataTransfer.dispose()
  const session = await context.newCDPSession(page)
  const start = await center(row(page, 'pg_extra_4'))
  await touchPath(session, { x: 22, y: start.y }, { x: 22, y: start.y - 260 })
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect.poll(() => home(page).locator('.mobile-home-scroll').evaluate((element) => element.scrollTop)).toBeGreaterThan(100)
  await expect(home(page)).toBeVisible()
  expect(await hierarchy(page)).toEqual(original)
  await session.detach()
})

test('the page menu explicitly enables touch reparenting and saves moves across Back and reload', async ({ page, context }) => {
  await enableReorder(page)
  const topLevel = home(page).locator('.top-level-drop-zone')
  await expect(topLevel).toBeVisible()
  expect((await topLevel.boundingBox())?.height).toBeGreaterThanOrEqual(30)
  const session = await context.newCDPSession(page)
  await startReparentTouch(page, session)
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect.poll(async () => (await hierarchy(page)).find((item: { id: string }) => item.id === 'pg_move')?.parentId).toBe('pg_target')
  await expect(row(page, 'pg_move')).toHaveAttribute('aria-level', '2')
  await touchPath(session, await center(row(page, 'pg_move').getByRole('button', { name: '拖动调整层级', exact: true })), await center(topLevel))
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect.poll(async () => (await hierarchy(page)).find((item: { id: string }) => item.id === 'pg_move')?.parentId).toBeNull()
  await expect(row(page, 'pg_move')).toHaveAttribute('aria-level', '1')
  // Android OS input covers drag → Done; CDP touch injection can suppress the next tap.
  expect(await page.evaluate(() => (window as Window & { __tieHandleAndroidBack?: () => boolean }).__tieHandleAndroidBack?.())).toBe(false)
  await expectReorderDisabled(page)
  await session.detach()
  await page.reload()
  await expect(row(page, 'pg_move')).toHaveAttribute('aria-level', '1')
  await expectReorderDisabled(page)
})

test('touch cancellation and system Back abandon an in-progress drop without changing the hierarchy', async ({ page, context }) => {
  const original = await hierarchy(page)
  await enableReorder(page)
  const session = await context.newCDPSession(page)
  await startReparentTouch(page, session)
  await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
  await expect(page.locator('body')).not.toHaveClass(/page-tree-reordering/)
  await expect(row(page, 'pg_target')).not.toHaveClass(/drag-over/)
  expect(await hierarchy(page)).toEqual(original)
  await startReparentTouch(page, session)
  expect(await page.evaluate(() => (window as Window & { __tieHandleAndroidBack?: () => boolean }).__tieHandleAndroidBack?.())).toBe(false)
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expectReorderDisabled(page)
  await expect(page.locator('body')).not.toHaveClass(/page-tree-reordering/)
  expect(await hierarchy(page)).toEqual(original)
  await session.detach()
})

test('Done, selection, opening a page, settings and switching to a view leave reorder mode', async ({ page }) => {
  await enableReorder(page)
  await home(page).getByRole('button', { name: '完成调整', exact: true }).tap()
  await expectReorderDisabled(page)
  await enableReorder(page)
  await row(page, 'pg_move').click({ modifiers: ['Control'] })
  await expect(home(page).getByRole('checkbox', { name: '选择页面 待整理页面', exact: true })).toBeChecked()
  await expectReorderDisabled(page)
  await home(page).locator('.mobile-view-selection').getByRole('button', { name: '取消', exact: true }).tap()
  await enableReorder(page)
  await row(page, 'pg_move').locator('.tree-name').tap()
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue('待整理页面')
  await page.getByRole('button', { name: '返回列表', exact: true }).tap()
  await expectReorderDisabled(page)
  await enableReorder(page)
  await home(page).getByRole('button', { name: '设置', exact: true }).tap()
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { __tieHandleAndroidBack?: () => boolean }).__tieHandleAndroidBack?.())).toBe(false)
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toHaveCount(0)
  await expectReorderDisabled(page)
  await enableReorder(page)
  await openActions(page)
  await menu(page).getByRole('button', { name: '聚焦为视图', exact: true }).tap()
  await expect(home(page).locator('.mobile-home-brand-text strong')).toHaveText('待整理页面')
  await expectReorderDisabled(page)
  await home(page).getByRole('button', { name: '全部页面', exact: true }).tap()
  await expectReorderDisabled(page)
})

test('normal browsing still opens a page and supports swipe actions to rename it', async ({ page }) => {
  await row(page, 'pg_move').locator('.tree-name').tap()
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue('待整理页面')
  await page.getByRole('button', { name: '返回列表', exact: true }).tap()
  const position = await center(row(page, 'pg_move'))
  // Like view-page-actions, mouse input exercises the shared pointer handlers here.
  // It avoids CDP's subsequent tap suppression; this is not an OS touch simulation.
  await page.mouse.move(325, position.y)
  await page.mouse.down()
  await page.mouse.move(65, position.y, { steps: 12 })
  await page.mouse.up()
  await expect(row(page, 'pg_move')).toHaveClass(/swipe-open/)
  await row(page, 'pg_move').locator('..').getByRole('button', { name: '重命名', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '重命名页面', exact: true })
  await dialog.getByRole('textbox', { name: '页面标题', exact: true }).fill('左滑重命名成功')
  await dialog.getByRole('button', { name: '保存', exact: true }).tap()
  await expect(row(page, 'pg_move').locator('.tree-name')).toHaveText('左滑重命名成功')
  await expectReorderDisabled(page)
  expect((await hierarchy(page)).find((item: { id: string }) => item.id === 'pg_move')?.parentId).toBeNull()
})
