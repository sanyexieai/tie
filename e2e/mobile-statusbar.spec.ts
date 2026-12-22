import { expect, test, type Locator, type Page } from '@playwright/test'

const pageId = 'pg_mobile_status'

async function openEditor(page: Page) {
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true, service: 'tie-backend', mcp: { enabled: false, running: false, url: null } } }))
  await page.addInitScript((pageId) => {
    localStorage.clear()
    const sourceId = 'source-demo-local'
    const stamp = '2026-12-09T00:00:00.000Z'
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'mobile-status-test', name: '状态栏测试库', sources: [{ id: sourceId, name: '浏览器工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages: [{ id: pageId, title: '状态栏测试', markdown: '# 状态栏测试\n\n正文', parentId: null, sortKey: 0, icon: '', tags: [],
        storageSourceId: sourceId, storageSourceIds: [sourceId], createdAt: stamp, updatedAt: stamp, deletedAt: null }],
    }))
    localStorage.setItem('tie-workspace-preferences-v1:mobile-status-test', JSON.stringify({
      favoritePageIds: [], recentPageIds: [pageId], collapsedPageIds: [], sourceMode: false, liveMarkdownEnabled: false,
    }))
  }, pageId)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  const onboarding = page.getByRole('dialog', { name: '绑定服务器', exact: true })
  await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue('状态栏测试')
}

async function expectSingleRow(bar: Locator) {
  const box = await bar.boundingBox()
  if (!box) throw new Error('状态栏不可见')
  const boxes = (await Promise.all((await bar.locator('> *').all()).map((child) => child.boundingBox()))).filter((item) => item !== null)
  expect(boxes.length).toBeGreaterThan(1)
  const mid = boxes[0]!.y + boxes[0]!.height / 2
  const ordered = [...boxes].sort((left, right) => left.x - right.x)
  for (const [index, child] of ordered.entries()) {
    expect(Math.abs(child.y + child.height / 2 - mid)).toBeLessThan(4)
    expect(child.x).toBeGreaterThanOrEqual(box.x - 1)
    expect(child.x + child.width).toBeLessThanOrEqual(box.x + box.width + 1)
    if (index > 0) expect(child.x).toBeGreaterThanOrEqual(ordered[index - 1]!.x + ordered[index - 1]!.width - 1)
  }
}

test('mobile status bar stays on one line and parks the extra actions in a menu', async ({ page }) => {
  await openEditor(page)
  const bar = page.locator('.editor-statusbar')
  await page.setViewportSize({ width: 320, height: 800 })
  const overflow = bar.getByRole('button', { name: '更多编辑操作', exact: true })
  await expect(overflow).toBeVisible()
  await expect(bar.getByRole('button', { name: '上传文件', exact: true })).toBeVisible()
  await expect(bar.getByRole('button', { name: '关系' })).toBeVisible()
  await expectSingleRow(bar)

  await overflow.click()
  const menu = page.getByRole('menu', { name: '更多编辑操作', exact: true })
  const spellcheck = menu.getByRole('menuitemcheckbox', { name: /拼写检查/ })
  await expect(spellcheck).toBeVisible()
  await spellcheck.click()
  await expect(menu).toBeHidden()
  await overflow.click()
  await expect(menu.getByRole('menuitemcheckbox', { name: '开启拼写检查', exact: true })).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(overflow).toBeHidden()
  await expect(bar.getByRole('button', { name: '拼写检查' })).toHaveAttribute('title', '开启拼写检查')
  await expectSingleRow(bar)
})
