import { expect, test, type Locator, type Page } from '@playwright/test'

const viewId = 'view_1122334455667788'

async function openHome(page: Page, width: number, inView = false) {
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true, service: 'tie-backend', mcp: { enabled: false, running: false, url: null } } }))
  await page.addInitScript(({ viewId, inView }) => {
    localStorage.clear()
    const sourceId = 'source-demo-local'
    const stamp = '2026-12-03T00:00:00.000Z'
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'mobile-header-test', name: '我的知识库', sources: [{ id: sourceId, name: '浏览器工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages: [{ id: 'pg_mobile_header', title: '手机测试页', markdown: '# 手机测试页\n\n正文', parentId: null, sortKey: 0, icon: '', tags: [], storageSourceId: sourceId, storageSourceIds: [sourceId], createdAt: stamp, updatedAt: stamp, deletedAt: null }],
    }))
    localStorage.setItem('tie-views-v1:mobile-header-test', JSON.stringify([
      { id: viewId, title: '手机测试视图', anchors: [], includeSubtree: false, linkDepth: 0, pins: ['pg_mobile_header'], excludes: [], sourceId: '' },
    ]))
    localStorage.setItem('tie-workspace-preferences-v1:mobile-header-test', JSON.stringify({
      favoritePageIds: [], recentPageIds: ['pg_mobile_header'], collapsedPageIds: [], activeViewId: inView ? viewId : null,
    }))
  }, { viewId, inView })
  await page.goto('/')
  const onboarding = page.getByRole('dialog', { name: '绑定服务器', exact: true })
  await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue('手机测试页')
  await page.setViewportSize({ width, height: 844 })
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  await expect(page.locator('.mobile-home')).toBeVisible()
}

async function expectSingleLine(header: Locator, action: Locator) {
  const label = header.locator('.sidebar-section-label')
  await expect(action).toBeVisible()
  const titleBox = await label.boundingBox()
  const actionBox = await action.boundingBox()
  const headerBox = await header.boundingBox()
  if (!titleBox || !actionBox || !headerBox) throw new Error('The mobile section header is not visible')
  expect(Math.abs(titleBox.y + titleBox.height / 2 - actionBox.y - actionBox.height / 2)).toBeLessThan(3)
  expect(actionBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width)
  expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(headerBox.x + headerBox.width)
  expect(await action.evaluate((button) => {
    const range = document.createRange()
    range.selectNodeContents(button)
    return range.getClientRects().length
  })).toBe(1)
}

test('mobile page headers keep selection on one line at 320, 390 and 640 pixels', async ({ page }) => {
  await openHome(page, 320)
  const home = page.locator('.mobile-home')
  const header = home.locator('.mobile-home-section-head')
  const selection = header.getByRole('button', { name: '选择多个页面', exact: true })
  for (const width of [320, 390, 640]) {
    await page.setViewportSize({ width, height: 844 })
    await expectSingleLine(header, selection)
    await expect(selection).toHaveText('选择')
  }
  await selection.click()
  await expectSingleLine(header, selection)
  await expect(selection).toHaveText('完成')
  await home.getByRole('checkbox', { name: '选择页面 手机测试页', exact: true }).check()
  await expect(home.locator('.mobile-view-selection')).toContainText('已选 1 页')
  await selection.click()
  await expect(home.locator('.mobile-view-selection')).toHaveCount(0)
})

test('mobile view headers fit their additional action without wrapping selection', async ({ page }) => {
  await openHome(page, 320, true)
  const header = page.locator('.mobile-home-section-head')
  await expect(header.getByRole('button', { name: '加入已有页面', exact: true })).toBeVisible()
  await expectSingleLine(header, header.getByRole('button', { name: '选择多个页面', exact: true }))
})

test('large mobile text moves actions into overflow and restores inline controls when space returns', async ({ page }) => {
  await openHome(page, 320, true)
  const header = page.locator('.mobile-home-section-head')
  await page.addStyleTag({ content: '.mobile-home-section-head .sidebar-section-actions button { font-size: 28px !important; }' })
  const overflow = header.getByRole('button', { name: '视图页面操作', exact: true })
  await expectSingleLine(header, overflow)
  await expect(header.getByRole('button', { name: '选择多个页面', exact: true })).toHaveCount(0)
  await overflow.click()
  const menu = page.getByRole('menu', { name: '视图页面操作', exact: true })
  await expect(menu).toBeVisible()
  expect(await page.evaluate(() => {
    const detail = { handled: false }
    window.dispatchEvent(new CustomEvent('tie:mobile-back', { detail }))
    return detail.handled
  })).toBe(true)
  await expect(menu).toHaveCount(0)
  await overflow.click()
  await expect(menu.getByRole('menuitemcheckbox', { name: '选择多个页面', exact: true })).toHaveAttribute('aria-checked', 'false')
  await menu.getByRole('menuitemcheckbox', { name: '选择多个页面', exact: true }).click()
  await expect(page.locator('.mobile-view-selection')).toContainText('已选 0 页')
  await overflow.click()
  await expect(menu.getByRole('menuitemcheckbox', { name: '选择多个页面', exact: true })).toHaveAttribute('aria-checked', 'true')
  await menu.getByRole('menuitemcheckbox', { name: '选择多个页面', exact: true }).click()
  await overflow.click()
  await menu.getByRole('menuitem', { name: '加入已有页面', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '添加页面到「手机测试视图」', exact: true })
  await expect(picker).toBeVisible()
  await picker.getByRole('button', { name: '关闭加入视图', exact: true }).click()
  await page.setViewportSize({ width: 640, height: 844 })
  await expect(overflow).toHaveCount(0)
  await expectSingleLine(header, header.getByRole('button', { name: '选择多个页面', exact: true }))
})
