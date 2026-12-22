import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import StarterKit from '@tiptap/starter-kit'
import { MarkdownManager } from '@tiptap/markdown'
import Link from '@tiptap/extension-link'
import { WikiLink } from '@/extensions/wiki-link'
import { parseLinkMarkdown } from '@/extensions/link-markdown'
import type { Page, StorageSource } from '@/types'
import { backendService } from '@/services/backend'
import { classifyLocalLink, migratePageWorkspaceHrefs, parsePathUrl, resolvedSourceId, sourceById } from '@/services/link-runtime'
import { FILE_UPLOAD_CHUNK_BYTES } from '@/services/file-upload-jobs'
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

  it('stores a path-named drop as the file name instead of the local path', async () => {
    const attachment = await uploadPageFile(page, [demo], new File(['report bytes'], 'C:\\Users\\Test\\项目报告.pdf', { type: 'application/pdf' }))
    expect(attachment.title).toBe('项目报告.pdf')
    expect(attachment.href).not.toContain('Users')
    const resources = await blobStoreFor(demo).list(demo)
    expect(resources[0]).toMatchObject({ title: '项目报告.pdf', mode: 'copy' })
  })

  it('stores an ordinary file as a portable copy with the original title and bytes', async () => {
    const attachment = await uploadPageFile(page, [demo], new File(['report bytes'], '项目报告.pdf', { type: 'application/pdf' }))
    expect(attachment).toMatchObject({ title: '项目报告.pdf', image: false })
    const path = parsePathUrl(attachment.href)!
    expect(path.sourceId).toBeUndefined()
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

  it('keeps an upload to the page\'s primary backend workspace implicit', async () => {
    vi.spyOn(backendService, 'loadProfile').mockReturnValue({ endpoint: 'https://fixture.test', accessToken: 'fixture', refreshToken: null,
      accessExpiresAt: null, user: null })
    const upload = vi.spyOn(backendService, 'uploadWorkspaceFileBlob').mockResolvedValue(undefined)
    vi.spyOn(backendService, 'upsertWorkspaceFile').mockImplementation(async (_profile, _workspaceId, resource) => resource)
    const attachment = await uploadPageFile({ ...page, storageSourceId: cloud.id, storageSourceIds: [cloud.id] }, [cloud], new File(['backend bytes'], 'report.fpk'))
    expect(parsePathUrl(attachment.href)?.sourceId).toBeUndefined()
    expect(upload).toHaveBeenCalledOnce()
    expect(upload.mock.calls[0]?.[1]).toBe('ws_upload')
    expect(new TextDecoder().decode(upload.mock.calls[0]?.[4])).toBe('backend bytes')
  })

  it('keeps a local upload portable after saving and resolves its bytes from another device\'s backend source', async () => {
    const content = new File(['portable file bytes'], '跨端附件.fpk')
    const uploaded = await uploadPageFile(page, [demo], content)
    const localSaved = migratePageWorkspaceHrefs({ ...page, markdown: pageFileMarkdown(uploaded) })
    const remotePage = migratePageWorkspaceHrefs({ ...localSaved, storageSourceId: cloud.id, storageSourceIds: [cloud.id] })
    expect(localSaved.markdown).toBe(pageFileMarkdown(uploaded))
    expect(remotePage.markdown).toBe(localSaved.markdown)
    expect(remotePage.markdown).not.toContain(demo.id)
    const resource = (await blobStoreFor(demo).list(demo))[0]!
    vi.spyOn(backendService, 'loadProfile').mockReturnValue({ endpoint: 'https://fixture.test', accessToken: 'fixture', refreshToken: null,
      accessExpiresAt: null, user: null })
    const read = vi.spyOn(backendService, 'readWorkspaceFileBlob').mockResolvedValue(new Uint8Array(await content.arrayBuffer()))
    const link = classifyLocalLink(uploaded.href)!
    const source = sourceById([cloud], resolvedSourceId(link, { pageSourceId: remotePage.storageSourceId, sources: [cloud] }))!
    expect(source).toBe(cloud)
    const bytes = await blobStoreFor(source).readRelative!(source, link.relativePath!)
    expect(new TextDecoder().decode(bytes)).toBe('portable file bytes')
    expect(read).toHaveBeenCalledWith(expect.anything(), 'ws_upload', resource.id)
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

  it('stores a file larger than the old 20 MB limit', async () => {
    const size = MAX_INGEST_BYTES + 1
    const bytes = new Uint8Array(size)
    bytes[0] = 7
    bytes[size - 1] = 9
    const attachment = await uploadPageFile(page, [demo], new File([bytes], 'large.bin'))
    const stored = await blobStoreFor(demo).readRelative!(demo, parsePathUrl(attachment.href)!.relativePath)
    expect(stored.byteLength).toBe(size)
    expect(stored[0]).toBe(7)
    expect(stored[size - 1]).toBe(9)
  })

  it('uploads a collaboration file larger than one chunk in pieces', async () => {
    vi.spyOn(backendService, 'loadProfile').mockReturnValue({ endpoint: 'https://fixture.test', accessToken: 'fixture', refreshToken: null,
      accessExpiresAt: null, user: null })
    const upload = vi.spyOn(backendService, 'uploadWorkspaceFileBlob').mockResolvedValue(undefined)
    vi.spyOn(backendService, 'upsertWorkspaceFile').mockImplementation(async (_profile, _workspaceId, resource) => resource)
    const size = FILE_UPLOAD_CHUNK_BYTES + 5
    const bytes = new Uint8Array(size)
    bytes[0] = 1
    bytes[size - 1] = 2
    const cloudPage = { ...page, storageSourceId: cloud.id, storageSourceIds: [cloud.id] }
    await uploadPageFile(cloudPage, [cloud], new File([bytes], 'large.bin'))
    expect(upload).toHaveBeenCalledTimes(2)
    expect(upload.mock.calls[0]?.[4]).toHaveLength(FILE_UPLOAD_CHUNK_BYTES)
    expect(upload.mock.calls[1]?.[4]).toHaveLength(5)
    expect(upload.mock.calls[0]?.[5]).toEqual({ offset: 0, total: size })
    expect(upload.mock.calls[1]?.[5]).toEqual({ offset: FILE_UPLOAD_CHUNK_BYTES, total: size })
    expect(upload.mock.calls[0]?.[4]?.[0]).toBe(1)
    expect(upload.mock.calls[1]?.[4]?.[4]).toBe(2)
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
