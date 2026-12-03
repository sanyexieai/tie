import { expect, test, type Page } from '@playwright/test'

const pageId = 'pg_file_upload'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8eEAAAAASUVORK5CYII='
const firstFile = { name: '报告 [终版](1).txt', mimeType: 'text/plain', buffer: Buffer.from('附件正文：保留中文和特殊符号 [x](y)\n') }
const secondFile = { name: '数据 & 记录.csv', mimeType: 'text/csv', buffer: Buffer.from('名称,数量\n测试,3\n') }

test.beforeEach(async ({ page }) => {
  await page.route('**/health', (route) => route.fulfill({ json: { ok: true, service: 'tie-backend', mcp: { enabled: false, running: false, url: null } } }))
  await page.addInitScript((pageId) => {
    if (sessionStorage.getItem('tie-file-upload-fixture')) return
    localStorage.clear()
    sessionStorage.setItem('tie-file-upload-fixture', '1')
    const sourceId = 'source-demo-local'
    const stamp = '2026-12-03T00:00:00.000Z'
    localStorage.setItem('tie-demo-workspace-v1', JSON.stringify({
      workspace: { id: 'file-upload-test', name: '附件测试库', sources: [{ id: sourceId, name: '浏览器工作区', path: 'localStorage', kind: 'local', available: true }] },
      pages: [{ id: pageId, title: '文件上传测试', markdown: '# 文件上传测试\n\n原有正文。', parentId: null, sortKey: 0, icon: '', tags: [],
        storageSourceId: sourceId, storageSourceIds: [sourceId], createdAt: stamp, updatedAt: stamp, deletedAt: null }],
    }))
    localStorage.setItem('tie-workspace-preferences-v1:file-upload-test', JSON.stringify({
      favoritePageIds: [], recentPageIds: [pageId], collapsedPageIds: [], sourceMode: false, liveMarkdownEnabled: false,
    }))
  }, pageId)
  await page.goto('/')
  const onboarding = page.getByRole('dialog', { name: '绑定服务器', exact: true })
  await expect(onboarding).toBeVisible()
  await onboarding.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue('文件上传测试')
})

async function expectDownload(page: Page, name: string, bytes: Buffer) {
  const pending = page.waitForEvent('download')
  await page.locator('.tiptap').getByRole('link', { name, exact: true }).click()
  const download = await pending
  expect(download.suggestedFilename()).toBe(name)
  const chunks: Buffer[] = []
  for await (const chunk of await download.createReadStream()) chunks.push(Buffer.from(chunk))
  expect(Buffer.concat(chunks)).toEqual(bytes)
}

test('uploads multiple files as copies, downloads original bytes and keeps them after reloading', async ({ page }) => {
  await page.locator('.tiptap').press('Control+End')
  const pending = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '上传文件', exact: true }).click()
  await (await pending).setFiles([firstFile, secondFile])
  const rich = page.locator('.tiptap')
  for (const file of [firstFile, secondFile]) {
    await expect(rich.getByRole('link', { name: file.name, exact: true })).toHaveAttribute('href', /^tie:\/\/path\//)
  }
  await expectDownload(page, firstFile.name, firstFile.buffer)
  await page.keyboard.press('Control+s')
  await expect.poll(async () => page.evaluate((pageId) => {
    const stored = JSON.parse(localStorage.getItem('tie-demo-workspace-v1')!)
    return stored.pages.find((item: { id: string }) => item.id === pageId).markdown as string
  }, pageId)).toContain('tie://path/')
  await page.reload()
  await page.getByRole('dialog', { name: '绑定服务器', exact: true }).getByRole('button', { name: '关闭', exact: true }).click()
  await expect(rich.getByRole('link', { name: firstFile.name, exact: true })).toBeVisible()
  await expect(rich).toContainText('原有正文。')
  await expectDownload(page, secondFile.name, secondFile.buffer)
  await rich.press('Control+End')
  await rich.press('Enter')
  await page.keyboard.insertText('/上传文件')
  const slashPicker = page.waitForEvent('filechooser')
  await page.getByRole('listbox', { name: '插入块', exact: true }).getByRole('button', { name: /上传文件/ }).click()
  await (await slashPicker).setFiles({ name: 'slash.txt', mimeType: 'text/plain', buffer: Buffer.from('slash upload') })
  await expect(rich.getByRole('link', { name: 'slash.txt', exact: true })).toBeVisible()
})

test('drops multiple files and an image into the page with visible drop feedback', async ({ page }) => {
  const rich = page.locator('.tiptap')
  const box = await rich.boundingBox()
  if (!box) throw new Error('The rich editor is not visible')
  const dataTransfer = await page.evaluateHandle(({ text, png }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([text], '拖入的文件.txt', { type: 'text/plain' }))
    transfer.items.add(new File([Uint8Array.from(atob(png), (value) => value.charCodeAt(0))], '拖入的图片.png', { type: 'image/png' }))
    transfer.items.add(new File(['第二个附件'], '第二个附件.md', { type: 'text/markdown' }))
    return transfer
  }, { text: firstFile.buffer.toString(), png })
  await page.locator('.editor-scroll').dispatchEvent('dragenter', { dataTransfer })
  await expect(page.getByText('松开即可上传文件', { exact: true })).toBeVisible()
  await rich.dispatchEvent('drop', { dataTransfer, clientX: box.x + 20, clientY: box.y + 10 })
  await expect(page.getByText('松开即可上传文件', { exact: true })).toBeHidden()
  await expect(rich.getByRole('link', { name: '拖入的文件.txt', exact: true })).toBeVisible()
  await expect(rich.getByRole('link', { name: '第二个附件.md', exact: true })).toBeVisible()
  const image = rich.locator('img.tiptap-image')
  await expect(image).toHaveCount(1)
  await expect.poll(async () => image.evaluate((element) => (element as HTMLImageElement).complete && (element as HTMLImageElement).naturalWidth > 0)).toBe(true)
  await expectDownload(page, '拖入的文件.txt', firstFile.buffer)
  await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeEnabled()
})

test('inserts escaped attachment Markdown in source mode and restores a clickable link', async ({ page }) => {
  await page.getByRole('button', { name: '</> 源码', exact: true }).click()
  const source = page.getByRole('textbox', { name: 'Markdown 源码', exact: true })
  await source.fill('上传前文。\n\n上传后文。')
  await source.evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(7, 7))
  await page.getByLabel('选择上传文件', { exact: true }).setInputFiles(firstFile)
  await expect(source).toHaveValue(/tie:\/\/path\//)
  await page.getByRole('button', { name: '</> 源码', exact: true }).click()
  const rich = page.locator('.tiptap')
  await expect(rich).toContainText('上传前文。')
  await expect(rich).toContainText('上传后文。')
  await expect(rich.getByRole('link', { name: firstFile.name, exact: true })).toBeVisible()
  await expectDownload(page, firstFile.name, firstFile.buffer)
})

test('lets a plain text drop use the editor without treating it as a file upload', async ({ page }) => {
  const rich = page.locator('.tiptap')
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.setData('text/plain', '普通拖拽文字')
    return data
  })
  const box = await rich.boundingBox()
  if (!box) throw new Error('The rich editor is not visible')
  await page.locator('.editor-scroll').dispatchEvent('dragenter', { dataTransfer: transfer })
  await expect(page.getByText('松开即可上传文件', { exact: true })).toBeHidden()
  await rich.dispatchEvent('drop', { dataTransfer: transfer, clientX: box.x + 20, clientY: box.y + 10 })
  await expect(rich).toContainText('普通拖拽文字')
  expect((await rich.textContent())!.replace('普通拖拽文字', '')).toBe('原有正文。')
  await expect(rich.locator('a')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeEnabled()
})

test('rejects an oversized file and still inserts the remaining valid file', async ({ page }) => {
  const dialog = page.waitForEvent('dialog')
  await page.getByLabel('选择上传文件', { exact: true }).setInputFiles([
    { name: '超过限制.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(20 * 1024 * 1024 + 1) },
    secondFile,
  ])
  const error = await dialog
  expect(error.message()).toContain('超过限制.bin')
  expect(error.message()).toContain('20 MB')
  await error.accept()
  await expect(page.locator('.tiptap').getByRole('link', { name: secondFile.name, exact: true })).toBeVisible()
  await expect(page.locator('.tiptap').getByRole('link', { name: '超过限制.bin', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeEnabled()
  await expectDownload(page, secondFile.name, secondFile.buffer)
})

test('keeps protected-page images encrypted and rejects ordinary files before storing a plaintext copy', async ({ page }) => {
  const row = page.getByRole('treeitem', { name: /文件上传测试/ })
  await row.hover()
  await row.getByRole('button', { name: '页面操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '转为加密页面', exact: true }).click()
  const protection = page.getByRole('dialog', { name: '转为加密页面', exact: true })
  await protection.getByLabel('加密密码', { exact: true }).fill('fixture-file-upload-encryption-password')
  await protection.getByLabel('确认加密密码', { exact: true }).fill('fixture-file-upload-encryption-password')
  await protection.getByRole('button', { name: '转为加密页面', exact: true }).click()
  await expect(protection).toBeHidden()
  await expect(page.getByRole('button', { name: '锁定页面', exact: true })).toBeVisible()
  const dialog = page.waitForEvent('dialog')
  await page.getByLabel('选择上传文件', { exact: true }).setInputFiles([
    firstFile,
    { name: '受保护的图片.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') },
  ])
  const error = await dialog
  expect(error.message()).toContain('加密页面暂不支持普通文件附件')
  await error.accept()
  const rich = page.locator('.tiptap')
  await expect(rich.locator('img.tiptap-image')).toHaveAttribute('src', /^data:image\/png;base64,/)
  await expect(rich.getByRole('link', { name: firstFile.name, exact: true })).toHaveCount(0)
  await page.keyboard.press('Control+s')
  await expect.poll(() => page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('tie-demo-workspace-v1')!)
    return stored.pages[0].markdown as string
  })).toContain('-----BEGIN TIE ENCRYPTED MARKDOWN-----')
  const persisted = await page.evaluate(() => ({
    files: localStorage.getItem('tie-demo-files-index-v1'),
    workspace: localStorage.getItem('tie-demo-workspace-v1')!,
  }))
  expect(persisted.files).toBeNull()
  expect(persisted.workspace).not.toContain(png)
  expect(persisted.workspace).not.toContain('受保护的图片.png')
})

test('keeps live-source edits and file order when typing continues during an asynchronous upload', async ({ page }) => {
  await page.evaluate(() => {
    File.prototype.arrayBuffer = async function () {
      await new Promise((resolve) => setTimeout(resolve, 1200))
      return Blob.prototype.arrayBuffer.call(this)
    }
  })
  await page.getByRole('button', { name: '即时源码', exact: true }).click()
  const rich = page.locator('.tiptap')
  await rich.click()
  await rich.press('Control+End')
  await page.getByLabel('选择上传文件', { exact: true }).setInputFiles([
    { name: 'one.txt', mimeType: 'text/plain', buffer: Buffer.from('one') },
    { name: 'two.txt', mimeType: 'text/plain', buffer: Buffer.from('two') },
  ])
  await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeDisabled()
  await page.keyboard.press('Control+/')
  await expect(page.getByRole('textbox', { name: 'Markdown 源码', exact: true })).toHaveCount(0)
  await rich.click()
  const source = page.getByRole('textbox', { name: '当前块 Markdown 源码', exact: true })
  await expect(source).toBeVisible()
  await source.fill('原有正文。上传期间继续输入的内容。')
  await expect(rich.locator('a[href^="tie://path/"]')).toHaveText(['one.txt', 'two.txt'])
  await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeEnabled()
  await expect(rich).toContainText('原有正文。上传期间继续输入的内容。')
  await expect(page.getByRole('alert')).toHaveCount(0)
})
