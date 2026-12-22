import { expect, test as base, type BrowserContext, type Page } from '@playwright/test'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pageId = 'pg_file_drop_cloud'
const pageTitle = '原生拖入文件验收'
type NativeRead = { path: string; offset?: number; length?: number }
type Backend = { url: string; data: string; workspaceId: string; profile: Record<string, unknown> }

const test = base.extend<{ backend: Backend }>({
  backend: async ({}, use) => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tie-file-drop-cloud-'))
    process.env.TIE_DATA_DIR = data
    process.env.NODE_ENV = 'test'
    const { createApp } = await import(pathToFileURL(fileURLToPath(new URL('../backend/src/app.js', import.meta.url))).href)
    const { closeLive } = await import(pathToFileURL(fileURLToPath(new URL('../backend/src/live.js', import.meta.url))).href)
    const server = createApp({ jwtSecret: 'file-drop-browser-test-secret-over-32-characters' }).listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('File upload fixture did not bind a port')
      const url = `http://127.0.0.1:${address.port}`
      const registered = await fetch(`${url}/api/v1/auth/register`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'File Drop Owner', email: 'file-drop@example.test', password: 'file-drop-browser-test-password' }),
      })
      expect(registered.status).toBe(200)
      const session = await registered.json()
      const headers = { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }
      const workspaces = await (await fetch(`${url}/api/v1/workspaces`, { headers })).json()
      const workspaceId = workspaces[0].id
      const stamp = '2026-12-07T00:00:00.000Z'
      const saved = await fetch(`${url}/api/v1/workspaces/${workspaceId}/pages/${pageId}`, {
        method: 'PUT', headers,
        body: JSON.stringify({ id: pageId, title: pageTitle, markdown: `# ${pageTitle}\n\n保留原正文。`,
          icon: '', tags: [], parentId: null, sortKey: 0, createdAt: stamp, updatedAt: stamp, deletedAt: null }),
      })
      expect(saved.status).toBe(200)
      await use({ url, data, workspaceId, profile: { endpoint: url, user: session.user, accessToken: session.accessToken,
        refreshToken: session.refreshToken, accessExpiresAt: session.accessExpiresAt } })
    } finally {
      closeLive()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      fs.rmSync(data, { recursive: true, force: true })
    }
  },
})

async function openCloudPage(context: BrowserContext, page: Page, backend: Backend) {
  await context.addInitScript((profile) => {
    if (sessionStorage.getItem('file-drop-cloud-test')) return
    localStorage.clear()
    localStorage.setItem('tie-backend-profile-v1', JSON.stringify(profile))
    sessionStorage.setItem('file-drop-cloud-test', 'yes')
  }, backend.profile)
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: '页面标题', exact: true })).toHaveValue(pageTitle)
  await expect(page.locator('.tiptap')).toContainText('保留原正文。')
}

test('uploads URI-only native drops as real file bytes and downloads them in an independent browser', async ({ page, browser, backend }) => {
  await openCloudPage(page.context(), page, backend)
  const nativeRoot = path.join(backend.data, 'native', '下载')
  fs.mkdirSync(nativeRoot, { recursive: true })
  const uploads = [
    { name: '安装包 [终版](1) & #.fpk', type: 'text/uri-list', bytes: Buffer.from([0, 255, 80, 75, 3, 4, 128, 10, ...Buffer.from('文件字节：不是本地路径')]) },
    { name: '第二份资料.csv', type: 'text/plain', bytes: Buffer.from('名称,数量\n测试,3\n') },
  ]
  const nativePaths = uploads.map((file) => path.join(nativeRoot, file.name))
  uploads.forEach((file, index) => fs.writeFileSync(nativePaths[index]!, file.bytes))
  const reads: NativeRead[] = []
  await page.exposeFunction('__readDroppedNativeFixture', (command: string, args: NativeRead) => {
    if (command === 'get_change_origin') return {
      clientId: 'tie-desktop', clientName: 'Tie 桌面', clientVersion: 'test', deviceId: 'dev_drop_fixture',
      deviceName: 'File drop fixture', platform: 'linux', actor: 'File Drop Owner',
    }
    expect(nativePaths).toContain(args.path)
    if (command === 'native_path_stat') {
      const stat = fs.statSync(args.path)
      return { exists: true, isDirectory: stat.isDirectory(), size: stat.size }
    }
    if (command === 'read_native_file_range') {
      const { offset = -1, length = -1 } = args
      const bytes = fs.readFileSync(args.path)
      expect(Number.isSafeInteger(offset) && offset >= 0).toBe(true)
      expect(Number.isSafeInteger(length) && length > 0 && length <= 8 * 1024 * 1024).toBe(true)
      expect(offset + length).toBeLessThanOrEqual(bytes.length)
      reads.push(args)
      return [...bytes.subarray(offset, offset + length)]
    }
    throw new Error(`Unexpected native upload command: ${command}`)
  })
  // Only the IPC boundary is simulated. It reads real files, while upload,
  // metadata, persistence and subsequent download use the actual backend.
  await page.evaluate(() => {
    const fixture = window as unknown as {
      __readDroppedNativeFixture: (command: string, args: NativeRead) => Promise<unknown>
      __TAURI_INTERNALS__: { invoke: (command: string, args: NativeRead) => Promise<unknown> }
    }
    fixture.__TAURI_INTERNALS__ = { invoke: (command, args) => fixture.__readDroppedNativeFixture(command, args) }
  })
  const headers = { authorization: `Bearer ${backend.profile.accessToken}` }
  const storedIds: string[] = []
  for (const [index, file] of uploads.entries()) {
    const fileUri = pathToFileURL(nativePaths[index]!).href
    const transfer = await page.evaluateHandle(({ type, uri }) => {
      const data = new DataTransfer()
      data.setData(type, type === 'text/uri-list' ? `# Files from the native file manager\r\n${uri}\r\n` : uri)
      if (data.files.length !== 0) throw new Error('This regression must use a URI-only drop')
      return data
    }, { type: file.type, uri: fileUri })
    const rich = page.locator('.tiptap')
    await rich.press('Control+End')
    const box = await rich.boundingBox()
    if (!box) throw new Error('The document editor is not visible')
    const uploaded = page.waitForResponse((response) => response.request().method() === 'PUT'
      && response.url().startsWith(`${backend.url}/api/v1/workspaces/${backend.workspaceId}/files/`)
      && response.url().includes('/blob/'))
    await rich.dispatchEvent('drop', { dataTransfer: transfer, clientX: box.x + 20, clientY: box.y + box.height - 4 })
    const response = await uploaded
    expect(response.status()).toBe(201)
    const uploadedPath = new URL(response.url()).pathname.split('/')
    const persistedBlob = path.join(backend.data, 'workspaces', backend.workspaceId, '.tie', 'files',
      uploadedPath.at(-3)!, uploadedPath.at(-1)!)
    expect(fs.readFileSync(persistedBlob)).toEqual(file.bytes)
    const link = rich.getByRole('link', { name: file.name, exact: true })
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('href', /^tie:\/\/path\/\.tie\/files\/file_[a-f0-9]+\/original\./)
    expect(await rich.textContent()).not.toContain('file:///')
    const files = await (await fetch(`${backend.url}/api/v1/workspaces/${backend.workspaceId}/files`, { headers })).json()
    const stored = files.files.find((item: { title: string }) => item.title === file.name)
    expect(stored).toMatchObject({ mode: 'copy', exists: true, size: file.bytes.length })
    expect(stored.storedPath).toMatch(/^\.tie\/files\/file_[a-f0-9]+\/original\./)
    expect(stored.sourcePath).not.toBe(nativePaths[index])
    storedIds.push(stored.id)
    const downloaded = await fetch(`${backend.url}/api/v1/workspaces/${backend.workspaceId}/files/${stored.id}/blob`, { headers })
    expect(downloaded.status).toBe(200)
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(file.bytes)
  }
  expect(reads).toEqual(uploads.map((file, index) => ({
    path: nativePaths[index], offset: 0, length: file.bytes.length,
  })))
  await page.keyboard.press('Control+s')
  await expect.poll(async () => {
    const saved = await (await fetch(`${backend.url}/api/v1/workspaces/${backend.workspaceId}/pages/${pageId}`, { headers })).json()
    return storedIds.every((id) => saved.markdown.includes(id)) && !saved.markdown.includes('file:///')
  }).toBe(true)
  fs.rmSync(path.dirname(nativeRoot), { recursive: true, force: true })
  const secondContext = await browser.newContext({ baseURL: 'http://127.0.0.1:4173' })
  try {
    const second = await secondContext.newPage()
    await openCloudPage(secondContext, second, backend)
    for (const file of uploads) {
      const pending = second.waitForEvent('download')
      await second.locator('.tiptap').getByRole('link', { name: file.name, exact: true }).click()
      const downloaded = await pending
      expect(downloaded.suggestedFilename()).toBe(file.name)
      const chunks: Buffer[] = []
      for await (const chunk of await downloaded.createReadStream()) chunks.push(Buffer.from(chunk))
      expect(Buffer.concat(chunks)).toEqual(file.bytes)
    }
  } finally { await secondContext.close() }
})

test('rejects an unreadable native URI in a browser without inserting the path or creating a server file', async ({ page, backend }) => {
  await openCloudPage(page.context(), page, backend)
  const errors: string[] = []
  page.on('dialog', async (dialog) => { errors.push(dialog.message()); await dialog.accept() })
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.setData('text/uri-list', 'file:///home/fixture/%E4%B8%8B%E8%BD%BD/unreadable.fpk\r\n')
    return data
  })
  const rich = page.locator('.tiptap')
  const box = await rich.boundingBox()
  if (!box) throw new Error('The document editor is not visible')
  await rich.dispatchEvent('drop', { dataTransfer: transfer, clientX: box.x + 20, clientY: box.y + 10 })
  await expect.poll(() => errors.length).toBe(1)
  expect(errors[0]).toContain('浏览器无法从本机路径读取文件')
  expect(await rich.textContent()).toBe('保留原正文。')
  await expect(rich.getByRole('link')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '上传文件', exact: true })).toBeEnabled()
  const headers = { authorization: `Bearer ${backend.profile.accessToken}` }
  const files = await (await fetch(`${backend.url}/api/v1/workspaces/${backend.workspaceId}/files`, { headers })).json()
  expect(files.files).toEqual([])
})
