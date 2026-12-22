import { expect, test, type Page } from '@playwright/test'
import { openSyncWorkspace } from './helpers/sync-workspace'

async function openEditor(page: Page) {
  await page.getByRole('treeitem', { name: /测试页面/ }).click()
  const editor = page.locator('main.editor-pane')
  const source = editor.getByRole('textbox', { name: 'Markdown 源码', exact: true })
  if (!await source.isVisible()) await editor.getByRole('button', { name: '</> 源码', exact: true }).click()
  return { editor, source }
}

async function retainedDrafts(page: Page) {
  return page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('tie-editor-draft-v1:')).map((key) => JSON.parse(localStorage.getItem(key)!)))
}

test('returns to the mobile list after a native save failure and restores the draft until saving succeeds', async ({ page }) => {
  await openSyncWorkspace(page, { platform: 'android', connected: false })
  await expect(page.locator('.mobile-sync-status')).toContainText('本地')
  await page.evaluate(() => {
    const native = (window as any).__TAURI_INTERNALS__
    const invoke = native.invoke
    ;(window as any).__tieDraftFailSave = true
    native.invoke = (command: string, args: unknown) => {
      if (command === 'save_page' && (window as any).__tieDraftFailSave) return Promise.reject('Permission denied (os error 13)')
      return invoke(command, args)
    }
  })
  const { source } = await openEditor(page)
  await source.fill('save-failure-draft-that-must-survive-mobile-back')
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  await expect(page.locator('.mobile-home')).toBeVisible()
  await expect(page.locator('.mobile-sync-status')).toContainText('保存待重试')
  await expect(page.locator('.mobile-sync-status')).not.toContainText('本地已保存')
  await expect.poll(async () => (await retainedDrafts(page)).length).toBe(1)
  expect((await retainedDrafts(page))[0].page.markdown).toContain('save-failure-draft-that-must-survive-mobile-back')

  const reopened = await openEditor(page)
  await expect(reopened.source).toHaveValue('save-failure-draft-that-must-survive-mobile-back')
  await expect(reopened.editor.getByRole('button', { name: '重试', exact: true })).toHaveAttribute('title', /保存失败/)
  await page.evaluate(() => { (window as any).__tieDraftFailSave = false })
  await reopened.editor.getByRole('button', { name: '重试', exact: true }).click()
  await expect(reopened.editor.locator('.save-state')).not.toContainText('失败')
  await expect.poll(async () => (await retainedDrafts(page)).length).toBe(0)
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  await expect(page.locator('.mobile-home')).toBeVisible()
  await expect(page.locator('.mobile-sync-status')).toContainText('本地')
  await expect(page.locator('.mobile-sync-status')).not.toContainText('待同步')
  await expect((await openEditor(page)).source).toHaveValue('save-failure-draft-that-must-survive-mobile-back')
})

test('Android system back retains a draft conflicted by native sync and reopening never overwrites the newer page', async ({ page }) => {
  await openSyncWorkspace(page, { platform: 'android' })
  const { source } = await openEditor(page)
  const frozenAt = new Date()
  await page.clock.install({ time: new Date(frozenAt.valueOf() - 60_000) })
  await page.clock.pauseAt(frozenAt)
  await source.fill('mobile-draft-edited-during-native-sync')
  await page.evaluate(() => {
    const store = (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$pinia._s.get('workspace')
    window.__tieSyncTest.finish({ pushed: 0, pulled: 1, conflicts: [], changed: true,
      changedPages: [{ ...store.activePage, markdown: '# 测试页面\n\nnewer server content', updatedAt: '2026-12-05T01:00:00Z' }] })
  })
  await expect(page.getByRole('button', { name: '查看差异', exact: true })).toBeVisible()
  expect(await page.evaluate(() => (window as any).__tieHandleAndroidBack())).toBe(false)
  await expect(page.locator('.mobile-home')).toBeVisible()
  expect((await retainedDrafts(page))[0].baseline.markdown).toBe('# 测试页面\n')
  await page.evaluate(() => {
    const store = (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$pinia._s.get('workspace')
    store.syncConflicts.clear()
  })
  const { editor, source: reopened } = await openEditor(page)
  await expect(reopened).toHaveValue('mobile-draft-edited-during-native-sync')
  await expect(editor.getByRole('button', { name: '查看差异', exact: true })).toBeVisible()
  await reopened.fill('mobile-draft-edited-again-after-restoration')
  await expect(editor.getByRole('button', { name: '查看差异', exact: true })).toBeVisible()
  await page.clock.runFor(1000)
  expect(await page.evaluate(() => window.__tieSyncTest.saveCalls)).toBe(0)
  expect(await page.evaluate(() => (window as any).__tieHandleAndroidBack())).toBe(false)
  await expect(page.locator('.mobile-home')).toBeVisible()
  expect((await retainedDrafts(page))[0].page.markdown).toContain('mobile-draft-edited-again-after-restoration')
})

test('flushes a newly edited source block before leaving a restored mobile draft', async ({ page }) => {
  await openSyncWorkspace(page, { platform: 'android' })
  await page.evaluate(() => window.__tieSyncTest.finish())
  await expect(page.locator('.mobile-sync-status')).toContainText('已同步')
  await page.evaluate(() => {
    const native = (window as any).__TAURI_INTERNALS__
    const invoke = native.invoke
    native.invoke = (command: string, args: unknown) => command === 'save_page'
      ? Promise.reject('fixture native disk write failed') : invoke(command, args)
  })
  const { source } = await openEditor(page)
  await source.fill('restored paragraph before block edit\n\nuntouched neighboring paragraph')
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  await expect(page.locator('.mobile-home')).toBeVisible()
  await page.getByRole('button', { name: '关闭视图提示', exact: true }).click()
  const { editor } = await openEditor(page)
  await editor.getByRole('button', { name: '</> 源码', exact: true }).click()
  await editor.locator('.tiptap p').filter({ hasText: 'restored paragraph before block edit' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: '编辑此块源码', exact: true }).click()
  const blockSource = page.getByRole('region', { name: '当前块 Markdown 源码', exact: true }).getByRole('textbox', { name: '当前块 Markdown 源码', exact: true })
  await blockSource.fill('new block draft typed after restoring')
  expect((await retainedDrafts(page))[0].page.markdown).not.toContain('new block draft typed after restoring')
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  await expect(page.locator('.mobile-home')).toBeVisible()
  expect((await retainedDrafts(page))[0].page.markdown).toContain('new block draft typed after restoring')
  await page.getByRole('button', { name: '关闭视图提示', exact: true }).click()
  const reopened = await openEditor(page)
  await expect(reopened.source).toHaveValue(/new block draft typed after restoring/)
  await expect(reopened.source).toHaveValue(/untouched neighboring paragraph/)
})

test('restores an ordinary mobile draft after a fresh page start without submitting it automatically', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    if (localStorage.getItem('tie-demo-workspace-v1')) return
    const sourceId = 'source-demo-local'
    const updatedAt = '2026-12-05T00:00:00Z'
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'local-demo', name: '我的知识库', sources: [{ id: sourceId, name: '浏览器演示工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages: [{ id: 'pg_mobile_draft', title: '测试页面', markdown: '# 测试页面\n', icon: '', tags: [], parentId: null, sortKey: 0,
        storageSourceId: sourceId, storageSourceIds: [sourceId], createdAt: updatedAt, updatedAt, deletedAt: null }],
    }))
  })
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true } }))
  await page.goto('/')
  const onboarding = page.getByRole('dialog', { name: '绑定服务器', exact: true })
  await expect(onboarding).toBeVisible()
  await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
  const back = page.getByRole('button', { name: '返回列表', exact: true })
  if (await back.isVisible()) await back.click()
  const { source } = await openEditor(page)
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'tie-demo-workspace-v1') throw new Error('fixture workspace unavailable')
      setItem.call(this, key, value)
    }
  })
  await source.fill('draft surviving a full mobile page restart')
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  await expect(page.locator('.mobile-home')).toBeVisible()
  await expect.poll(async () => (await retainedDrafts(page)).length).toBe(1)

  await page.reload()
  const resumedOnboarding = page.getByRole('dialog', { name: '绑定服务器', exact: true })
  if (await resumedOnboarding.isVisible()) await resumedOnboarding.getByRole('button', { name: '关闭', exact: true }).click()
  const { editor, source: reopened } = await openEditor(page)
  await expect(reopened).toHaveValue('draft surviving a full mobile page restart')
  await expect(editor.getByRole('button', { name: '重试', exact: true })).toBeVisible()
  await page.waitForTimeout(900)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('tie-demo-workspace-v1')!).pages[0].markdown)).toBe('# 测试页面\n')
  await editor.getByRole('button', { name: '重试', exact: true }).click()
  await expect.poll(async () => (await retainedDrafts(page)).length).toBe(0)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('tie-demo-workspace-v1')!).pages[0].markdown)).toContain('draft surviving a full mobile page restart')
})
