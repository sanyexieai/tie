import { expect, test } from '@playwright/test'
import { openSyncWorkspace } from './helpers/sync-workspace'

test('restores the native mobile session after a fresh page start without browser-stored tokens', async ({ page }) => {
  await openSyncWorkspace(page, { platform: 'android' })
  await page.reload()
  await expect(page.getByRole('dialog', { name: '绑定服务器', exact: true })).toBeHidden()
  await expect.poll(() => page.evaluate(() => window.__tieSyncTest.calls)).toBe(1)
  await page.evaluate(() => window.__tieSyncTest.finish())
  await expect(page.locator('.mobile-sync-status')).toContainText('本地 + 服务器')
  expect(await page.evaluate(() => localStorage.getItem('tie-backend-profile-v1'))).toBeNull()
})

test('keeps a restored mobile login when the server is temporarily unreachable', async ({ page }) => {
  await openSyncWorkspace(page, { platform: 'android' })
  await page.route('https://sync.example.test/api/v1/me', (route) => route.abort('connectionfailed'))
  await page.reload()
  await expect(page.locator('.mobile-home')).toBeVisible()
  await expect(page.getByRole('dialog', { name: '绑定服务器', exact: true })).toBeHidden()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings.getByRole('button', { name: '服务器', exact: true })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('tie-backend-profile-v1'))).toBeNull()
})
