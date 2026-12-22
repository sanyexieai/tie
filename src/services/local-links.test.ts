import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyLocalLinkClasses,
  buildPathUrl,
  classifyLocalLink,
  convertFileProtocolHref,
  localLinkClass,
  migratePageLocalHrefs,
  normalizeRelativePath,
  openLocalLink,
  parsePathUrl,
  resolveRelativeToWorkspace,
} from '@/services/local-links'
import { buildFileUrl, ingestCopiedBlob } from '@/services/files'
import { backendService } from '@/services/backend'
import { resetBrowserBlobStoreForTests } from '@/services/storage/blobs'

const localSource = 'src_local_2e27348a0aa628a6'
const s3Source = 's3:248d6286-f69f-4dab-8870-583d92f3529c'

describe('local-links', () => {
  it('builds and parses relative path urls', () => {
    expect(buildPathUrl('docs/spec.pdf')).toBe('tie://path/docs/spec.pdf')
    expect(parsePathUrl('tie://path/docs%2Fnotes/a.md')).toEqual({ relativePath: 'docs/notes/a.md' })
    expect(parsePathUrl('tie://file/file_1')).toBeNull()
  })

  it('rejects unsafe relative paths', () => {
    expect(() => normalizeRelativePath('../secret')).toThrow(/\.\./)
    expect(() => normalizeRelativePath('/etc/passwd')).toThrow(/绝对/)
    expect(() => normalizeRelativePath('C:/Windows')).toThrow(/绝对/)
  })

  it('classifies link kinds without changing absolute file urls', () => {
    expect(classifyLocalLink(buildFileUrl('file_abc'))).toEqual({
      kind: 'workspace-file',
      form: 'absolute',
      href: 'tie://file/file_abc',
      fileId: 'file_abc',
    })
    expect(classifyLocalLink('tie://path/assets/readme.md')).toEqual({
      kind: 'relative',
      form: 'relative',
      href: 'tie://path/assets/readme.md',
      relativePath: 'assets/readme.md',
    })
    expect(classifyLocalLink('file:///C:/Users/Admin/Docs/a.pdf')).toMatchObject({
      kind: 'absolute',
      form: 'absolute',
      absolutePath: 'C:\\Users\\Admin\\Docs\\a.pdf',
    })
  })

  it('resolves relative paths against workspace roots', () => {
    expect(resolveRelativeToWorkspace('/home/sanye/ws', 'docs/a.md')).toBe('/home/sanye/ws/docs/a.md')
    expect(resolveRelativeToWorkspace('C:\\Users\\sanye\\ws', 'docs/a.md')).toBe('C:\\Users\\sanye\\ws\\docs\\a.md')
  })

  it('maps kinds to distinct style classes', () => {
    expect(localLinkClass({ kind: 'absolute', form: 'absolute', href: 'file:///tmp/a' })).toContain('file-link-absolute')
    expect(localLinkClass({ kind: 'relative', form: 'relative', href: 'tie://path/a', relativePath: 'a' })).toContain('file-link-relative')
    expect(localLinkClass({ kind: 'workspace-file', form: 'absolute', href: buildFileUrl('x'), fileId: 'x' })).toContain('file-link-absolute')
  })

  it('marks cross-source chips with source name', () => {
    const classes = new Set<string>()
    const dataset: Record<string, string> = {}
    const anchor = {
      classList: {
        add: (...tokens: string[]) => { for (const token of tokens) if (token) classes.add(token) },
        remove: (...tokens: string[]) => { for (const token of tokens) classes.delete(token) },
      },
      dataset,
    } as unknown as HTMLAnchorElement
    applyLocalLinkClasses(anchor, buildFileUrl('file_ab', s3Source), {
      pageSourceId: localSource,
      sources: [
        { id: localSource, name: '本机', kind: 'local', path: '/tmp/ws' },
        { id: s3Source, name: 'MinIO', kind: 's3', path: '' },
      ],
    })
    expect(dataset.linkCross).toBe('1')
    expect(dataset.linkSourceName).toBe('S3·MinIO')
    expect(classes.has('file-link-cross-source')).toBe(true)
  })

  it('rewrites file:/// under a source root to relative tie://path', async () => {
    const href = await convertFileProtocolHref('file:///tmp/ws/docs/a.pdf', {
      pageSourceId: localSource,
      sources: [{ id: localSource, name: '本机', kind: 'local', path: '/tmp/ws', available: true }],
    })
    expect(href).toBe(buildPathUrl('docs/a.pdf', localSource))
  })

  it('migrates page markdown file:/// links in the shared pipeline', async () => {
    const page = {
      markdown: '见 [x](file:///tmp/ws/readme.md) 与 tie://file/file_old',
      storageSourceId: localSource,
    }
    const result = await migratePageLocalHrefs(page, [
      { id: localSource, name: '本机', kind: 'local', path: '/tmp/ws', available: true },
    ])
    expect(result.converted).toBe(1)
    expect(result.page.markdown).toContain(`](${buildPathUrl('readme.md', localSource)})`)
    expect(result.page.markdown).toContain(buildFileUrl('file_old', localSource))
    expect(result.page.markdown).not.toMatch(/file:\/\//i)
  })
})

describe('opening uploaded files in a browser', () => {
  const demo = { id: 'source-demo-local', name: 'Browser', kind: 'local' as const, path: 'localStorage' }
  const anchor = { href: '', download: '', click: vi.fn() }

  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', { createElement: () => anchor })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:uploaded-file')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    anchor.href = ''
    anchor.download = ''
    anchor.click.mockReset()
  })

  afterEach(() => {
    resetBrowserBlobStoreForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['relative', 'registered'])('downloads an imported %s link with its original name and bytes', async (form) => {
    const bytes = Uint8Array.from([37, 80, 68, 70, 0, 255])
    const file = new File([bytes], '上传资料 [最终版].pdf', { type: 'application/pdf' })
    const resource = await ingestCopiedBlob(demo, file)
    const href = form === 'relative'
      ? buildPathUrl(resource.storedPath, demo.id)
      : buildFileUrl(resource.id, demo.id)
    await openLocalLink(href, { sources: [demo], pageSourceId: demo.id })
    expect(anchor.click).toHaveBeenCalledOnce()
    expect(anchor.download).toBe(file.name)
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob
    expect(blob.type).toBe('application/pdf')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes)
  })

  it('downloads a backend workspace copy through the existing HTTP file adapter', async () => {
    const source = { id: 'backend:ws_browser_download', name: 'Server', kind: 'backend' as const, path: '' }
    const bytes = Uint8Array.from([7, 8, 9])
    vi.spyOn(backendService, 'loadProfile').mockReturnValue({ endpoint: 'https://fixture.test', accessToken: 'fixture', refreshToken: null, accessExpiresAt: null, user: null })
    vi.spyOn(backendService, 'getWorkspaceFile').mockResolvedValue({
      id: 'file_abcdef123456abcd', title: '服务器资料.txt', mode: 'copy', kind: 'file', ext: 'txt', mime: 'text/plain', size: 3,
      sourcePath: '', storedPath: '.tie/files/file_abcdef123456abcd/original.txt', openPath: '', exists: true, updatedAt: '',
    })
    const read = vi.spyOn(backendService, 'readWorkspaceFileBlob').mockResolvedValue(bytes)
    await openLocalLink(buildPathUrl('.tie/files/file_abcdef123456abcd/original.txt', source.id), { sources: [source], pageSourceId: source.id })
    expect(read).toHaveBeenCalledWith(expect.anything(), 'ws_browser_download', 'file_abcdef123456abcd')
    expect(anchor.download).toBe('服务器资料.txt')
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes)
  })

  it('downloads a cloud copy when this phone has not loaded that storage source', async () => {
    const bytes = Uint8Array.from([1, 2, 3, 4])
    vi.spyOn(backendService, 'loadProfile').mockReturnValue({ endpoint: 'https://fixture.test', accessToken: 'fixture', refreshToken: null, accessExpiresAt: null, user: null })
    vi.spyOn(backendService, 'getWorkspaceFile').mockResolvedValue({
      id: 'file_abcdef123456abcd', title: '手机打不开.pdf', mode: 'copy', kind: 'file', ext: 'pdf', mime: 'application/pdf', size: 4,
      sourcePath: '', storedPath: '.tie/files/file_abcdef123456abcd/original.pdf', openPath: '', exists: true, updatedAt: '',
    })
    const read = vi.spyOn(backendService, 'readWorkspaceFileBlob').mockResolvedValue(bytes)
    const local = { id: localSource, name: '手机', kind: 'local' as const, path: '/tmp/phone' }
    await openLocalLink(buildPathUrl('.tie/files/file_abcdef123456abcd/original.pdf', 'backend:ws_phone'), {
      sources: [local],
      pageSourceId: local.id,
    })
    expect(read).toHaveBeenCalledWith(expect.anything(), 'ws_phone', 'file_abcdef123456abcd')
    expect(anchor.download).toBe('手机打不开.pdf')
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob
    expect(blob.type).toBe('application/pdf')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes)
  })

  it('continues to reject native paths in a browser', async () => {
    await expect(openLocalLink('file:///tmp/a.pdf')).rejects.toThrow('尚未绑定设备')
    await expect(openLocalLink(buildPathUrl('docs/a.pdf', localSource), {
      sources: [{ id: localSource, name: 'Native', kind: 'local', path: '/tmp/ws' }], pageSourceId: localSource,
    })).rejects.toThrow('不能打开本机路径')
    expect(anchor.click).not.toHaveBeenCalled()
  })
})
