import { expect, test, type Page } from '@playwright/test'

const referenceViewId = 'view_aaaaaaaaaaaaaaaa'
const singleViewId = 'view_bbbbbbbbbbbbbbbb'

test.beforeEach(async ({ page }) => {
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true, service: 'tie-backend', mcp: { enabled: false, running: false, url: null } } }))
  await page.addInitScript(({ referenceViewId, singleViewId }) => {
    if (localStorage.getItem('tie-view-actions-fixture')) return
    localStorage.clear()
    localStorage.setItem('tie-view-actions-fixture', '1')
    const sourceId = 'source-demo-local'
    const at = '2026-11-28T00:00:00.000Z'
    const makePage = (id: string, title: string, parentId: string | null, sortKey: number, body = '页面正文。') => ({
      id, title, parentId, sortKey, markdown: `# ${title}\n\n${body}`, icon: '', tags: [],
      createdAt: at, updatedAt: at, deletedAt: null, storageSourceId: sourceId, storageSourceIds: [sourceId],
    })
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'local-demo', name: '我的知识库', sources: [{ id: sourceId, name: '浏览器演示工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages: [
        makePage('pg_a', '项目A', null, 0, '[参考项目B](tie://page/pg_b)'),
        makePage('pg_a_child', 'A子页', 'pg_a', 0),
        makePage('pg_b', '项目B', null, 1),
        makePage('pg_b_child', 'B子页', 'pg_b', 0),
        makePage('pg_extra', '其他页', null, 2),
      ],
    }))
    localStorage.setItem('tie-views-v1:local-demo', JSON.stringify([
      { id: referenceViewId, title: '参考集', anchors: ['pg_a'], includeSubtree: true, linkDepth: 1, pins: ['pg_b'], excludes: [], excludedPages: [], notes: { pg_b: '可参考它的冲突处理。' }, sourceId: '' },
      { id: singleViewId, title: '仅一页', anchors: [], includeSubtree: false, linkDepth: 0, pins: ['pg_extra'], excludes: [], excludedPages: [], sourceId: '' },
    ]))
    localStorage.setItem('tie-workspace-preferences-v1:local-demo', JSON.stringify({
      favoritePageIds: [], recentPageIds: ['pg_a'], collapsedPageIds: [], activeViewId: referenceViewId,
      spellcheckEnabled: true, sourceMode: false, storageSourceOrder: [], skillsSectionCollapsed: true, viewsSectionCollapsed: false,
    }))
  }, { referenceViewId, singleViewId })
  await page.goto('/')
  const onboarding = page.getByRole('dialog', { name: '绑定服务器' })
  await expect(onboarding).toBeVisible()
  await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.locator('.sidebar .view-row.selected')).toContainText('参考集')
  await expect(row(page, 'pg_a')).toBeVisible()
})

const row = (page: Page, id: string) => page.locator(`.sidebar .page-tree [data-page-tree-id="${id}"]`)
const menu = (page: Page) => page.locator('.tree-action-menu-portal[role="menu"]')

async function openPageActions(page: Page, pageId: string) {
  await row(page, pageId).hover()
  await row(page, pageId).getByRole('button', { name: '页面操作', exact: true }).click()
}

async function originalPages(page: Page) {
  return page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('tie-demo-workspace-v1')!)
    return saved.pages.map(({ id, title, parentId, sortKey, markdown, deletedAt }: { id: string; title: string; parentId: string | null; sortKey: number; markdown: string; deletedAt: string | null }) => ({ id, title, parentId, sortKey, markdown, deletedAt }))
  })
}

test('view menu excludes a pinned linked page persistently and only displays an existing reference note', async ({ page }) => {
  const originals = await originalPages(page)
  await openPageActions(page, 'pg_a')
  await expect(menu(page).locator('.view-reference-note')).toHaveCount(0)
  await expect(menu(page).getByRole('button', { name: /删除页面|重命名|新建子页面|分享页面/ })).toHaveCount(0)
  await page.locator('.sidebar .workspace-heading > span').click()
  await openPageActions(page, 'pg_b')
  await expect(menu(page).locator('.view-reference-note')).toContainText('可参考它的冲突处理。')
  await menu(page).getByRole('button', { name: '移出当前视图', exact: true }).click()
  await expect(row(page, 'pg_b')).toHaveCount(0)
  await expect(row(page, 'pg_a_child')).toBeVisible()
  await page.reload()
  await expect(row(page, 'pg_a')).toBeVisible()
  await expect(row(page, 'pg_b')).toHaveCount(0)
  expect(await originalPages(page)).toEqual(originals)
})

test('Delete in a view excludes only the focused page and undo restores membership without changing original pages', async ({ page }) => {
  const originals = await originalPages(page)
  await row(page, 'pg_a').focus()
  await page.keyboard.press('Delete')
  await expect(row(page, 'pg_a')).toHaveCount(0)
  await expect(row(page, 'pg_a_child')).toBeVisible()
  await expect(row(page, 'pg_a_child')).toHaveAttribute('aria-level', '1')
  await page.getByRole('button', { name: '撤销移出', exact: true }).click()
  await expect(row(page, 'pg_a')).toBeVisible()
  await expect(row(page, 'pg_a_child')).toHaveAttribute('aria-level', '2')
  expect(await originalPages(page)).toEqual(originals)
})

test('view rows cannot reparent pages and view collapsing does not alter original directory expansion', async ({ page }) => {
  const originals = await originalPages(page)
  await expect(row(page, 'pg_b')).toHaveAttribute('draggable', 'false')
  await expect(page.locator('.sidebar .tree-drag-handle')).toHaveCount(0)
  const dataTransfer = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.setData('text/plain', 'pg_b')
    return data
  })
  await row(page, 'pg_a').dispatchEvent('dragover', { dataTransfer })
  await row(page, 'pg_a').dispatchEvent('drop', { dataTransfer })
  await row(page, 'pg_a').getByRole('button', { name: '收起子页面', exact: true }).click()
  await expect(row(page, 'pg_a_child')).toHaveCount(0)
  await openPageActions(page, 'pg_b')
  await menu(page).getByRole('button', { name: '定位原页面', exact: true }).click()
  await expect(page.locator('.sidebar .view-row.selected')).toContainText('全部页面')
  await expect(row(page, 'pg_a_child')).toBeVisible()
  await expect(row(page, 'pg_b_child')).toBeVisible()
  await expect(row(page, 'pg_b')).toHaveAttribute('aria-selected', 'true')
  await openPageActions(page, 'pg_b')
  await expect(menu(page).getByRole('button', { name: '× 删除页面', exact: true })).toBeVisible()
  expect(await originalPages(page)).toEqual(originals)
})

test('selecting unrelated pages creates a set view directly without asking for a title or reason', async ({ page }) => {
  const originals = await originalPages(page)
  const dialogs: string[] = []
  page.on('dialog', async (dialog) => { dialogs.push(dialog.type()); await dialog.dismiss() })
  await row(page, 'pg_a').click({ modifiers: ['Control'] })
  await row(page, 'pg_b').click()
  await expect(row(page, 'pg_a').getByRole('checkbox')).toBeChecked()
  await expect(row(page, 'pg_b').getByRole('checkbox')).toBeChecked()
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue('项目A')
  await page.locator('.view-selection-actions').getByRole('button', { name: '创建视图', exact: true }).click()
  await expect(page.locator('.sidebar .view-row.selected')).toContainText('项目A等 2 页')
  await expect(row(page, 'pg_a')).toBeVisible()
  await expect(row(page, 'pg_b')).toBeVisible()
  await expect(row(page, 'pg_a_child')).toHaveCount(0)
  await expect(row(page, 'pg_b_child')).toHaveCount(0)
  expect(dialogs).toEqual([])
  expect(await originalPages(page)).toEqual(originals)
})

test('mobile swipe can remove the last view member while preserving its original page', async ({ page }) => {
  const originals = await originalPages(page)
  await page.locator('.view-row').getByRole('button', { name: '仅一页', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  const home = page.locator('.mobile-home')
  const mobileRow = home.locator('[data-page-tree-id="pg_extra"]')
  await expect(mobileRow).toBeVisible()
  await expect(home.locator('.tree-drag-handle, .top-level-drop-zone')).toHaveCount(0)
  const box = await mobileRow.boundingBox()
  if (!box) throw new Error('The mobile page row is not visible')
  await page.mouse.move(box.x + box.width - 45, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + 35, box.y + box.height / 2, { steps: 12 })
  await page.mouse.up()
  const shell = mobileRow.locator('..')
  await shell.getByRole('button', { name: '移出视图', exact: true }).click()
  await expect(home.locator('.mobile-home-empty')).toContainText('视图里还没有页面')
  expect(await originalPages(page)).toEqual(originals)
  await home.getByRole('button', { name: '全部页面', exact: true }).click()
  await expect(home.locator('[data-page-tree-id="pg_extra"]')).toBeVisible()
})

test('mobile selection provides actions to create and populate a view without forms', async ({ page }) => {
  const originals = await originalPages(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  const home = page.locator('.mobile-home')
  await home.getByRole('button', { name: '选择多个页面', exact: true }).click()
  await home.getByRole('checkbox', { name: '选择页面 项目A', exact: true }).check()
  await home.getByRole('checkbox', { name: '选择页面 项目B', exact: true }).check()
  const actions = home.locator('.mobile-view-selection')
  await expect(actions).toContainText('已选 2 页')
  await expect(actions.getByRole('button', { name: '加入视图', exact: true })).toBeEnabled()
  await expect(actions.getByRole('button', { name: '移出视图', exact: true })).toBeEnabled()
  await actions.getByRole('button', { name: '创建视图', exact: true }).click()
  await expect(home.locator('.mobile-home-brand-text strong')).toHaveText('项目A等 2 页')
  await expect(home.locator('[data-page-tree-id="pg_a"]')).toBeVisible()
  await expect(home.locator('[data-page-tree-id="pg_b"]')).toBeVisible()
  await expect(home.locator('[data-page-tree-id="pg_a_child"]')).toHaveCount(0)
  await expect(home.locator('.mobile-view-selection')).toHaveCount(0)
  expect(await originalPages(page)).toEqual(originals)
})
