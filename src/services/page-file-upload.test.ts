import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import StarterKit from '@tiptap/starter-kit'
import { MarkdownManager } from '@tiptap/markdown'
import Link from '@tiptap/extension-link'
import { WikiLink } from '@/extensions/wiki-link'
import { parseLinkMarkdown } from '@/extensions/link-markdown'
import type { Page, StorageSource } from '@/types'
import { backendService } from '@/services/backend'
import { parsePathUrl } from '@/services/link-runtime'
import { pageFileMarkdown, uploadPageFile } from '@/services/page-file-upload'
import { blobStoreFor, resetBrowserBlobStoreForTests } from '@/services/storage/blobs'
import { MAX_INGEST_BYTES } from '@/services/storage/blobs-path'

const demo: StorageSource = { id: 'source-demo-local', kind: 'local', name: '本地', path: '' }
const cloud: StorageSource = { id: 'backend:ws_upload', kind: 'backend', name: '服务器', path: '' }
const page: Page = {
  id: 'pg_upload', title: '文件上传', icon: '', parentId: null, sortKey: 0, markdown: '', tags: [],
  createdAt: '', updatedAt: '', deletedAt: null, storageSourceId: demo.id, storageSourceIds: [demo.id],
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const pngBytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0))

describe('page file uploads', () => {
  beforeEach(() => vi.stubGlobal('window', {}))
  afterEach(() => {
    resetBrowserBlobStoreForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('stores an ordinary file as a portable copy with the original title and bytes', async () => {
    const attachment = await uploadPageFile(page, [demo], new File(['report bytes'], '项目报告.pdf', { type: 'application/pdf' }))
    expect(attachment).toMatchObject({ title: '项目报告.pdf', image: false })
    const path = parsePathUrl(attachment.href)!
    expect(path.sourceId).toBe(demo.id)
    expect(path.relativePath).toMatch(/^\.tie\/files\/file_[a-f0-9]+\/original\.pdf$/)
    expect(new TextDecoder().decode(await blobStoreFor(demo).readRelative!(demo, path.relativePath))).toBe('report bytes')
    const resources = await blobStoreFor(demo).list(demo)
    expect(resources).toHaveLength(1)
    expect(resources[0]).toMatchObject({ title: '项目报告.pdf', mode: 'copy', size: 12 })
  })

  it('uploads directly to a bound collaboration source instead of a local mirror', async () => {
    vi.spyOn(backendService, 'loadProfile').mockReturnValue({ endpoint: 'https://fixture.test', accessToken: 'fixture', refreshToken: null,
      accessExpiresAt: null, user: null })
    const upload = vi.spyOn(backendService, 'uploadWorkspaceFileBlob').mockResolvedValue(undefined)
    vi.spyOn(backendService, 'upsertWorkspaceFile').mockImplementation(async (_profile, _workspaceId, resource) => resource)
    const attachment = await uploadPageFile({ ...page, storageSourceIds: [demo.id, cloud.id] }, [demo, cloud], new File(['cloud bytes'], 'notes.txt'))
    expect(parsePathUrl(attachment.href)?.sourceId).toBe(cloud.id)
    expect(upload).toHaveBeenCalledOnce()
    expect(upload.mock.calls[0]?.[1]).toBe('ws_upload')
    expect(new TextDecoder().decode(upload.mock.calls[0]?.[4])).toBe('cloud bytes')
    expect(await blobStoreFor(demo).list(demo)).toEqual([])
  })

  it('keeps image upload on the existing page asset path', async () => {
    const attachment = await uploadPageFile(page, [demo], new File([pngBytes], '截图.png', { type: 'image/png' }))
    expect(attachment).toMatchObject({ title: '截图.png', image: true })
    expect(attachment.href).toMatch(/^tie:\/\/asset\/pg_upload\/[a-f0-9]+\.png$/)
    const name = attachment.href.split('/').pop()!
    expect(await blobStoreFor(demo).readRelative!(demo, `.tie/assets/${page.id}/${name}`)).toEqual(pngBytes)
  })

  it('embeds protected images and rejects ordinary files without writing public resources', async () => {
    const attachment = await uploadPageFile(null, [], new File([pngBytes], 'private.png', { type: 'image/png' }), true)
    expect(attachment).toMatchObject({ href: `data:image/png;base64,${png}`, image: true })
    await expect(uploadPageFile(page, [demo], new File(['private bytes'], 'private.txt'), true)).rejects.toThrow('加密页面暂不支持普通文件附件')
    expect(await blobStoreFor(demo).list(demo)).toEqual([])
  })

  it('does not store in unrelated, temporary, or unavailable sources', async () => {
    const file = new File(['bytes'], 'notes.txt')
    await expect(uploadPageFile(null, [demo], file)).rejects.toThrow('请先打开一个页面')
    await expect(uploadPageFile({ ...page, storageSourceId: 'missing', storageSourceIds: [] }, [demo], file)).rejects.toThrow('不支持文件上传')
    await expect(uploadPageFile(page, [{ ...demo, temporary: true }], file)).rejects.toThrow('不支持文件上传')
    await expect(uploadPageFile({ ...page, storageSourceIds: [demo.id, cloud.id] }, [demo, { ...cloud, available: false }], file)).rejects.toThrow('不支持文件上传')
    expect(await blobStoreFor(demo).list(demo)).toEqual([])
  })

  it('rejects oversized files before importing a copy', async () => {
    await expect(uploadPageFile(page, [demo], new File([new Uint8Array(MAX_INGEST_BYTES + 1)], 'large.bin'))).rejects.toThrow('文件超过 20 MB')
    expect(await blobStoreFor(demo).list(demo)).toEqual([])
  })

  it('preserves special filename characters as plain Markdown link text', () => {
    const title = '报告 [终稿] *星* _线_ `码` <版本> ~~删~~ &copy; \\路径.pdf'
    const codec = new MarkdownManager({ extensions: [StarterKit] })
    const content = codec.parse(pageFileMarkdown({ title, href: 'tie://path/source-demo-local/.tie/files/file_ab/original.pdf', image: false }))
    expect(content.content?.[0]?.content).toEqual([{ type: 'text', text: title,
      marks: [{ type: 'link', attrs: { href: 'tie://path/source-demo-local/.tie/files/file_ab/original.pdf', title: null } }] }])
    expect(pageFileMarkdown({ title: '第一行\n第二行.png', href: 'tie://asset/pg_upload/a.png', image: true })).toBe('![第一行 第二行.png](tie://asset/pg_upload/a.png)')
  })

  it('preserves brackets followed by parentheses through the editor Markdown pipeline', () => {
    const title = '报告 [终版](1).txt'
    const href = 'tie://path/source-demo-local/.tie/files/file_ab/original.txt'
    const codec = new MarkdownManager({ extensions: [StarterKit.configure({ link: false }), Link.extend({ parseMarkdown: parseLinkMarkdown }), WikiLink] })
    const content = codec.parse(pageFileMarkdown({ title, href, image: false }))
    expect(content.content?.[0]?.content).toEqual([{ type: 'text', text: title,
      marks: [{ type: 'link', attrs: { href, title: null } }] }])
  })
})
