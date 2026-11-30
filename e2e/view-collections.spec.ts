import { expect, test, type Page } from '@playwright/test'

const targetViewId = 'view_cccccccccccccccc'

test.beforeEach(async ({ page }) => {
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true, service: 'tie-backend', mcp: { enabled: false, running: false, url: null } } }))
  await page.addInitScript(({ targetViewId }) => {
    if (localStorage.getItem('tie-view-collections-fixture')) return
    localStorage.clear()
    localStorage.setItem('tie-view-collections-fixture', '1')
    const sourceId = 'source-demo-local'
    const at = '2026-11-28T00:00:00.000Z'
    const makePage = (id: string, title: string, parentId: string | null, sortKey: number) => ({
      id, title, parentId, sortKey, markdown: `# ${title}\n\n${title}的独立项目内容。`, icon: '', tags: [],
      createdAt: at, updatedAt: at, deletedAt: null, storageSourceId: sourceId, storageSourceIds: [sourceId],
    })
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'local-demo', name: '我的知识库', sources: [{ id: sourceId, name: '浏览器演示工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages: [
        makePage('pg_alpha', '项目甲', null, 0),
        makePage('pg_alpha_plan', '方案甲', 'pg_alpha', 0),
        makePage('pg_beta', '项目乙', null, 1),
        makePage('pg_beta_plan', '排期乙', 'pg_beta', 0),
        makePage('pg_beta_note', '记录乙', 'pg_beta', 1),
        makePage('pg_starter', '已有参考', null, 2),
      ],
    }))
    localStorage.setItem('tie-views-v1:local-demo', JSON.stringify([
      { id: targetViewId, title: '研制参考', anchors: [], includeSubtree: false, linkDepth: 0, pins: ['pg_starter'], excludes: [], sourceId: '' },
      { id: 'view_dddddddddddddddd', title: '会议资料', anchors: [], includeSubtree: false, linkDepth: 0, pins: [], excludes: [], sourceId: '' },
    ]))
    localStorage.setItem('tie-workspace-preferences-v1:local-demo', JSON.stringify({
      favoritePageIds: [], recentPageIds: ['pg_alpha_plan'], collapsedPageIds: [], activeViewId: null,
      spellcheckEnabled: true, sourceMode: false, storageSourceOrder: [], skillsSectionCollapsed: true, viewsSectionCollapsed: false,
    }))
  }, { targetViewId })
  await page.goto('/')
  const onboarding = page.getByRole('dialog', { name: '绑定服务器' })
  await expect(onboarding).toBeVisible()
  await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(row(page, 'pg_alpha_plan')).toBeVisible()
  await expect(row(page, 'pg_beta_plan')).toBeVisible()
})

const row = (page: Page, id: string) => page.locator(`.sidebar .page-tree [data-page-tree-id="${id}"]`)
const viewRow = (page: Page, title: string) => page.locator('.sidebar .view-row').filter({ has: page.getByRole('button', { name: title, exact: true }) })

async function originals(page: Page) {
  return page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('tie-demo-workspace-v1')!)
    return saved.pages.map(({ id, title, parentId, sortKey, markdown, deletedAt }: { id: string; title: string; parentId: string | null; sortKey: number; markdown: string; deletedAt: string | null }) => ({ id, title, parentId, sortKey, markdown, deletedAt }))
  })
}

async function savedView(page: Page, id: string) {
  return page.evaluate((viewId) => JSON.parse(localStorage.getItem('tie-views-v1:local-demo')!).find((view: { id: string }) => view.id === viewId), id)
}

async function manuallySelectProjectPages(page: Page) {
  await page.getByRole('button', { name: '批量选择页面', exact: true }).click()
  await row(page, 'pg_alpha_plan').getByRole('checkbox', { name: '选择页面 方案甲', exact: true }).check()
  await row(page, 'pg_beta_plan').getByRole('checkbox', { name: '选择页面 排期乙', exact: true }).check()
  await expect(page.locator('.view-selection-actions')).toContainText('已选 2 页')
}

test('the selection button creates a collection of unrelated project pages without a name or reason form', async ({ page }) => {
  const before = await originals(page)
  const nativeDialogs: string[] = []
  page.on('dialog', async (dialog) => { nativeDialogs.push(dialog.type()); await dialog.dismiss() })
  await manuallySelectProjectPages(page)
  await page.locator('.view-selection-actions').getByRole('button', { name: '创建视图', exact: true }).click()
  await expect(page.locator('.sidebar .view-row.selected')).toContainText('方案甲等 2 页')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: /视图名称|理由|参考说明/ })).toHaveCount(0)
  const created = await page.evaluate(() => JSON.parse(localStorage.getItem('tie-views-v1:local-demo')!).find((view: { title: string }) => view.title === '方案甲等 2 页'))
  expect(created.pins).toEqual(['pg_alpha_plan', 'pg_beta_plan'])
  expect(created.anchors).toEqual([])
  expect(created.includeSubtree).toBe(false)
  expect(created.linkDepth).toBe(0)
  expect(Object.keys(created.notes ?? {})).toEqual([])
  await expect(row(page, 'pg_alpha')).toHaveCount(0)
  await expect(row(page, 'pg_beta')).toHaveCount(0)
  await expect(row(page, 'pg_beta_note')).toHaveCount(0)
  expect(nativeDialogs).toEqual([])
  expect(await originals(page)).toEqual(before)
})

test('selected pages can choose an existing destination view through the target picker', async ({ page }) => {
  const before = await originals(page)
  await manuallySelectProjectPages(page)
  await page.locator('.view-selection-actions').getByRole('button', { name: '加入视图', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '加入视图', exact: true })
  await expect(picker).toContainText('已选 2 页')
  await picker.getByRole('searchbox', { name: '搜索目标视图', exact: true }).fill('研制')
  await expect(picker.getByRole('button', { name: '会议资料', exact: true })).toHaveCount(0)
  await picker.getByRole('button', { name: '研制参考', exact: true }).click()
  await expect(picker).toHaveCount(0)
  await expect(page.locator('.view-selection-actions')).toHaveCount(0)
  expect((await savedView(page, targetViewId)).pins).toEqual(['pg_starter', 'pg_alpha_plan', 'pg_beta_plan'])
  await viewRow(page, '研制参考').getByRole('button', { name: '研制参考', exact: true }).click()
  await expect(row(page, 'pg_alpha_plan')).toBeVisible()
  await expect(row(page, 'pg_beta_plan')).toBeVisible()
  await expect(row(page, 'pg_alpha_plan')).toHaveAttribute('aria-level', '1')
  await expect(row(page, 'pg_beta_note')).toHaveCount(0)
  expect(await originals(page)).toEqual(before)
})

test('the current view can pick pages from the full library by their original directory', async ({ page }) => {
  const before = await originals(page)
  await viewRow(page, '研制参考').getByRole('button', { name: '研制参考', exact: true }).click()
  await expect(row(page, 'pg_alpha_plan')).toHaveCount(0)
  await page.getByRole('button', { name: '添加页面到当前视图', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '添加页面到「研制参考」', exact: true })
  const existing = picker.getByRole('checkbox', { name: '选择 已有参考', exact: true })
  await expect(existing).toBeChecked()
  await expect(existing).toBeDisabled()
  const search = picker.getByRole('searchbox', { name: '搜索可加入的页面', exact: true })
  await search.fill('项目乙')
  await picker.getByRole('checkbox', { name: '选择 排期乙', exact: true }).check()
  await expect(picker.getByRole('checkbox', { name: '选择 方案甲', exact: true })).toHaveCount(0)
  await search.fill('项目甲')
  await picker.getByRole('checkbox', { name: '选择 方案甲', exact: true }).check()
  await picker.getByRole('button', { name: /^加入\s*2\s*页$/ }).click()
  await expect(picker).toHaveCount(0)
  await expect(row(page, 'pg_alpha_plan')).toBeVisible()
  await expect(row(page, 'pg_beta_plan')).toBeVisible()
  await expect(row(page, 'pg_alpha_plan').locator('.tree-origin')).toContainText('项目甲')
  await expect(row(page, 'pg_beta_plan').locator('.tree-origin')).toContainText('项目乙')
  expect((await savedView(page, targetViewId)).pins).toEqual(['pg_starter', 'pg_beta_plan', 'pg_alpha_plan'])
  expect(await originals(page)).toEqual(before)
})

test('dragging an original page onto a view name adds a reference without moving or copying it', async ({ page }) => {
  const before = await originals(page)
  await expect(row(page, 'pg_beta_plan')).toHaveAttribute('draggable', 'true')
  await row(page, 'pg_beta_plan').dragTo(viewRow(page, '研制参考'))
  await expect.poll(async () => (await savedView(page, targetViewId)).pins).toEqual(['pg_starter', 'pg_beta_plan'])
  await expect(row(page, 'pg_beta_plan')).toHaveAttribute('aria-level', '2')
  await viewRow(page, '研制参考').getByRole('button', { name: '研制参考', exact: true }).click()
  await expect(row(page, 'pg_beta_plan')).toHaveAttribute('aria-level', '1')
  await expect(row(page, 'pg_beta_plan').locator('.tree-origin')).toContainText('项目乙')
  await expect(row(page, 'pg_beta')).toHaveCount(0)
  expect(await originals(page)).toEqual(before)
})

test('the command palette creates a page inside a manual collection without changing its rules or existing pages', async ({ page }) => {
  const before = await originals(page)
  await viewRow(page, '研制参考').getByRole('button', { name: '研制参考', exact: true }).click()
  await page.keyboard.press('Control+k')
  const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
  await palette.getByRole('textbox').fill('新建页面')
  await palette.getByRole('button', { name: /新建页面\s+在视图所属工作区创建并收入当前视图/ }).click()
  await expect(palette).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue('无标题')
  const view = await savedView(page, targetViewId)
  expect(view.pins).toHaveLength(2)
  const createdId = view.pins.find((id: string) => id !== 'pg_starter') as string
  await expect(row(page, createdId)).toBeVisible()
  await expect(row(page, createdId)).toHaveAttribute('aria-selected', 'true')
  expect(view.anchors).toEqual([])
  expect(view.includeSubtree).toBe(false)
  expect(view.linkDepth).toBe(0)
  const after = await originals(page)
  expect(after.filter((item: { id: string }) => item.id !== createdId)).toEqual(before)
  expect(after.find((item: { id: string }) => item.id === createdId)?.parentId).toBeNull()
})
