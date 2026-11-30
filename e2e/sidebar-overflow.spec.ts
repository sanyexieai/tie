import { expect, test, type Locator, type Page } from '@playwright/test'

const viewId = 'view_eeeeeeeeeeeeeeee'
const viewTitle = '排版测试选集'
const rootId = 'pg_sidebar_0'

async function openFixture(page: Page, width: number, activeView = false) {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true, service: 'tie-backend', mcp: { enabled: false, running: false, url: null } } }))
  await page.addInitScript(({ width, activeView, viewId, viewTitle, rootId }) => {
    if (localStorage.getItem('tie-sidebar-overflow-fixture')) return
    localStorage.clear()
    localStorage.setItem('tie-sidebar-overflow-fixture', '1')
    const sourceId = 'source-demo-local'
    const at = '2026-11-30T00:00:00.000Z'
    const pages = Array.from({ length: 1060 }, (_, index) => ({
      id: `pg_sidebar_${index}`, title: `布局测试 ${String(index).padStart(4, '0')}`,
      parentId: index === 0 ? null : rootId, sortKey: index,
      markdown: '# 布局测试\n\n仅用于验证侧栏排版的测试内容。', icon: '', tags: [],
      createdAt: at, updatedAt: at, deletedAt: null, storageSourceId: sourceId, storageSourceIds: [sourceId],
    }))
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'local-demo', name: '排版测试库', sources: [{ id: sourceId, name: '浏览器演示工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages,
    }))
    localStorage.setItem('tie-views-v1:local-demo', JSON.stringify([
      { id: viewId, title: viewTitle, anchors: [], includeSubtree: false, linkDepth: 0, pins: pages.map((page) => page.id), excludes: [], sourceId: '' },
    ]))
    localStorage.setItem('tie-workspace-preferences-v1:local-demo', JSON.stringify({
      favoritePageIds: [], recentPageIds: [rootId], collapsedPageIds: [rootId], activeViewId: activeView ? viewId : null,
      spellcheckEnabled: true, sourceMode: false, storageSourceOrder: [], skillsSectionCollapsed: true, viewsSectionCollapsed: false,
    }))
    localStorage.setItem('tie.sidebar.collapsedSections', JSON.stringify(['pages']))
    localStorage.setItem('tie:panel-widths', JSON.stringify({ sidebarWidth: width, contextWidth: 280 }))
  }, { width, activeView, viewId, viewTitle, rootId })
  await page.goto('/')
  const onboarding = page.getByRole('dialog', { name: '绑定服务器' })
  await expect(onboarding).toBeVisible()
  await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(pageHeader(page).getByText('1060 页', { exact: true })).toBeVisible()
  await expect(page.locator('.sidebar .page-tree [data-page-tree-id]')).toHaveCount(0)
}

function pageHeader(page: Page) {
  return page.locator('.sidebar .sidebar-section-title').filter({ has: page.getByText('我的页面', { exact: true }) })
}

function overflow(page: Page) {
  return pageHeader(page).getByRole('button', { name: '我的页面操作', exact: true })
}

function actionMenu(page: Page) {
  return page.getByRole('menu', { name: '我的页面操作', exact: true })
}

async function expectSingleRow(page: Page, action: Locator) {
  const header = pageHeader(page)
  const title = header.getByText('我的页面', { exact: true })
  const count = header.getByText('1060 页', { exact: true })
  await expect(title).toBeVisible()
  await expect(count).toBeVisible()
  await expect(action).toBeVisible()
  const titleBox = await title.boundingBox()
  const countBox = await count.boundingBox()
  const actionBox = await action.boundingBox()
  const toggleBox = await header.locator('.skills-section-toggle').boundingBox()
  const headerBox = await header.boundingBox()
  if (!titleBox || !countBox || !actionBox || !toggleBox || !headerBox) throw new Error('The sidebar heading is not visible')
  const center = (box: { y: number; height: number }) => box.y + box.height / 2
  expect(Math.abs(center(titleBox) - center(countBox))).toBeLessThanOrEqual(3)
  expect(Math.abs(center(countBox) - center(actionBox))).toBeLessThanOrEqual(3)
  expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(countBox.x + 1)
  expect(countBox.x + countBox.width).toBeLessThanOrEqual(toggleBox.x + toggleBox.width + 1)
  expect(countBox.x + countBox.width).toBeLessThanOrEqual(actionBox.x + 1)
  expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(headerBox.x + headerBox.width + 1)
}

async function resizeSidebar(page: Page, width: number) {
  const sidebar = page.locator('.sidebar')
  const handle = page.getByRole('separator', { name: '调整左侧栏宽度', exact: true })
  const before = await sidebar.boundingBox()
  const box = await handle.boundingBox()
  if (!before || !box) throw new Error('The sidebar resize handle is not visible')
  const x = box.x + box.width / 2
  const y = box.y + Math.min(box.height / 2, 200)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + width - before.width, y, { steps: 12 })
  await page.mouse.up()
  await expect.poll(async () => Math.round((await sidebar.boundingBox())?.width ?? 0)).toBe(width)
}

async function expectHiddenInlineActions(page: Page) {
  for (const name of ['批量选择页面', '添加页面到当前视图', '同步并载入工作区', '新建顶层页面', '新建页面并收入当前视图']) {
    await expect(pageHeader(page).getByRole('button', { name, exact: true })).toHaveCount(0)
  }
}

test('180 and 196 pixel sidebars keep the real page count and overflow control on one line and retain selection actions', async ({ page }) => {
  await openFixture(page, 180)
  await expectSingleRow(page, overflow(page))
  await expectHiddenInlineActions(page)
  await resizeSidebar(page, 196)
  await expectSingleRow(page, overflow(page))
  await expectHiddenInlineActions(page)
  await overflow(page).click()
  const menu = actionMenu(page)
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitemcheckbox', { name: '批量选择页面', exact: true })).toHaveAttribute('aria-checked', 'false')
  await expect(menu.getByRole('menuitem', { name: '同步并载入工作区', exact: true })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '新建顶层页面', exact: true })).toBeVisible()
  await expectHiddenInlineActions(page)
  await menu.getByRole('menuitemcheckbox', { name: '批量选择页面', exact: true }).click()
  await expect(menu).toHaveCount(0)
  const selection = page.getByRole('group', { name: '所选页面操作', exact: true })
  await expect(selection).toContainText('已选 0 页')
  await pageHeader(page).getByTitle('展开我的页面', { exact: true }).click()
  await page.locator(`.sidebar .page-tree [data-page-tree-id="${rootId}"]`).getByRole('checkbox', { name: '选择页面 布局测试 0000', exact: true }).check()
  await expect(selection).toContainText('已选 1 页')
})

test('a manual collection keeps its additional action on one line and opens the full-library picker from overflow', async ({ page }) => {
  await openFixture(page, 360, true)
  await expect(page.locator('.sidebar .view-row.selected')).toContainText(viewTitle)
  await expect(overflow(page)).toHaveCount(0)
  await expect(pageHeader(page).getByRole('button', { name: '添加页面到当前视图', exact: true })).toBeVisible()
  await expectSingleRow(page, pageHeader(page).getByRole('button', { name: '批量选择页面', exact: true }))
  await resizeSidebar(page, 256)
  const availableAction = overflow(page).or(pageHeader(page).getByRole('button', { name: '批量选择页面', exact: true }))
  await expectSingleRow(page, availableAction)
  await resizeSidebar(page, 196)
  await expectSingleRow(page, overflow(page))
  await expectHiddenInlineActions(page)
  await overflow(page).click()
  await actionMenu(page).getByRole('menuitem', { name: '添加页面到当前视图', exact: true }).click()
  await expect(actionMenu(page)).toHaveCount(0)
  const picker = page.getByRole('dialog', { name: `添加页面到「${viewTitle}」`, exact: true })
  await expect(picker).toBeVisible()
  const search = picker.getByRole('searchbox', { name: '搜索可加入的页面', exact: true })
  await expect(search).toBeFocused()
  await search.fill('布局测试 1059')
  await expect(picker.getByRole('checkbox', { name: '选择 布局测试 1059', exact: true })).toBeChecked()
  await expect(picker.getByRole('checkbox', { name: '选择 布局测试 1059', exact: true })).toBeDisabled()
})

test('dragging between wide and narrow layouts restores inline actions, and Escape and outside clicks preserve focus', async ({ page }) => {
  await openFixture(page, 360)
  const select = pageHeader(page).getByRole('button', { name: '批量选择页面', exact: true })
  await expect(overflow(page)).toHaveCount(0)
  await expectSingleRow(page, select)
  await resizeSidebar(page, 180)
  await expectSingleRow(page, overflow(page))
  await overflow(page).click()
  await expect(actionMenu(page).getByRole('menuitemcheckbox', { name: '批量选择页面', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(actionMenu(page)).toHaveCount(0)
  await expect(overflow(page)).toBeFocused()
  await overflow(page).click()
  const outside = page.locator('.sidebar').getByRole('button', { name: /^我的视图\s/ })
  await outside.click()
  await expect(actionMenu(page)).toHaveCount(0)
  await expect(outside).toBeFocused()
  await overflow(page).click()
  await resizeSidebar(page, 360)
  await expect(actionMenu(page)).toHaveCount(0)
  await expect(overflow(page)).toHaveCount(0)
  await expect(select).toHaveCount(1)
  await expectSingleRow(page, select)
  await resizeSidebar(page, 196)
  await expectSingleRow(page, overflow(page))
  await expectHiddenInlineActions(page)
})
