import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { captureDroppedFiles, describeUploadItems, externalFileDrag, isFileDrop, resolveDroppedFiles } from './dropped-files'
import { MAX_INGEST_BYTES } from './storage/blobs-path'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

function transfer(data: Record<string, string> = {}, files: File[] = [], extraTypes: string[] = []): DataTransfer {
  return {
    files: files as unknown as FileList,
    types: [...new Set([...Object.keys(data), ...extraTypes])],
    getData: (type: string) => data[type] ?? '',
  } as DataTransfer
}

describe('dropped files', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset()
    vi.stubGlobal('window', {})
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('captures actual File objects synchronously and keeps their bytes without native IPC', async () => {
    const file = new File(['real bytes'], '原始文件.fpk')
    const files = [file]
    const source = transfer({ 'text/uri-list': 'file:///tmp/duplicate.fpk' }, files)
    const snapshot = captureDroppedFiles(source)!
    files.length = 0
    const result = await resolveDroppedFiles(snapshot)
    expect(result).toEqual([file])
    expect(await result[0]!.text()).toBe('real bytes')
    expect(snapshot.nativePaths).toEqual([])
    expect(invoke).not.toHaveBeenCalled()
  })

  it('identifies an external file drag from types without reading the payload', () => {
    let reads = 0
    const source = transfer({}, [], ['Files'])
    source.getData = () => { reads += 1; return '' }
    expect(externalFileDrag(source)).toBe(true)
    expect(externalFileDrag(transfer({ 'text/plain': '普通文字' }))).toBe(false)
    expect(reads).toBe(0)
  })

  it('recognizes a protected Files dragover without consuming an unreadable drop', async () => {
    const source = transfer({}, [], ['Files'])
    expect(isFileDrop(source)).toBe(true)
    expect(captureDroppedFiles(source)).toBeNull()
    await expect(resolveDroppedFiles({ files: [], nativePaths: [] })).rejects.toThrow('没有可读取的数据')
  })

  it.each(['text/uri-list', 'x-special/gnome-copied-files'])('recognizes protected %s hints without claiming a readable drop', (type) => {
    const source = transfer({}, [], [type])
    expect(isFileDrop(source)).toBe(true)
    expect(captureDroppedFiles(source)).toBeNull()
    source.getData = () => { throw new Error('Protected data store') }
    expect(isFileDrop(source)).toBe(true)
    expect(captureDroppedFiles(source)).toBeNull()
  })

  it('captures decoded URI-list paths, CRLF, comments and duplicates before the event is cleared', () => {
    const data = { 'text/uri-list': '# original files\r\nfile:///home/sanye/%E4%B8%8B%E8%BD%BD/fnnas.packhub.fpk\r\nfile:///tmp/report%20%231.pdf\r\nfile:///tmp/report%20%231.pdf\r\n' }
    const snapshot = captureDroppedFiles(transfer(data))!
    data['text/uri-list'] = ''
    expect(snapshot).toEqual({ files: [], nativePaths: ['/home/sanye/下载/fnnas.packhub.fpk', '/tmp/report #1.pdf'] })
  })

  it.each(['copy', 'cut'])('recognizes Nautilus %s file selections', (action) => {
    expect(captureDroppedFiles(transfer({ 'x-special/gnome-copied-files': `${action}\nfile:///tmp/a.txt\nfile:///tmp/b.pdf` }))?.nativePaths)
      .toEqual(['/tmp/a.txt', '/tmp/b.pdf'])
  })

  it('accepts file-only text/plain, Windows drive and UNC URI paths', () => {
    expect(captureDroppedFiles(transfer({ 'text/plain': 'file:///C:/Users/Test/report%20final.pdf\nfile://nas/share/a.zip' }))?.nativePaths)
      .toEqual(['C:\\Users\\Test\\report final.pdf', '\\\\nas\\share\\a.zip'])
  })

  it('reads raw Windows, UNC and POSIX paths when the drag has no file URI', () => {
    expect(captureDroppedFiles(transfer({ 'text/plain': '"C:\\Users\\Test\\report final.pdf"\0\\\\nas\\share\\a.zip' }))?.nativePaths)
      .toEqual(['C:\\Users\\Test\\report final.pdf', '\\\\nas\\share\\a.zip'])
    expect(captureDroppedFiles(transfer({ 'text/plain': '/home/sanye/下载/my file.fpk' }))?.nativePaths)
      .toEqual(['/home/sanye/下载/my file.fpk'])
  })

  it('keeps a usable URI list when an earlier file-manager payload is only a raw path', () => {
    expect(captureDroppedFiles(transfer({
      'x-special/gnome-copied-files': 'copy\n/home/sanye/下载/a.fpk',
      'text/uri-list': 'file:///tmp/a.fpk\r\n',
    }))?.nativePaths).toEqual(['/tmp/a.fpk'])
  })

  it('reads a file-manager HTML link when the plain text is only the file name', () => {
    expect(captureDroppedFiles(transfer({
      'text/plain': '报告.pdf',
      'text/html': '<a href="file:///C:/Users/Test/%E6%8A%A5%E5%91%8A.pdf">报告.pdf</a>',
    }))?.nativePaths).toEqual(['C:\\Users\\Test\\报告.pdf'])
  })

  it.each([
    { 'text/plain': 'plain words' },
    { 'text/plain': 'See this file:\nfile:///tmp/a.txt' },
    { 'text/plain': '/tmp/a.txt is the path' },
    { 'text/html': '<p>see <a href="file:///tmp/a.txt">a.txt</a> and <a href="https://example.test">docs</a></p>' },
    { 'text/plain': 'pg_internal_page' },
    { 'text/uri-list': 'https://example.test/file.pdf' },
    { 'text/uri-list': '', 'text/plain': 'https://example.test/file.pdf' },
    { 'x-special/gnome-copied-files': '', 'text/plain': 'ordinary text' },
    { 'text/uri-list': 'file:///tmp/a.txt\nhttps://example.test/a' },
    { 'text/plain': 'file:///tmp/a.txt', 'text/html': '<p data-pm-slice="1 1 []">file:///tmp/a.txt</p>' },
  ])('preserves ordinary text, web URLs and ProseMirror internal drags (%j)', (data) => {
    const source = transfer(data)
    expect(captureDroppedFiles(source)).toBeNull()
    expect(isFileDrop(source)).toBe(false)
  })

  it('does not reject real OS file URI drops just because an HTML representation is present', () => {
    expect(captureDroppedFiles(transfer({ 'text/uri-list': 'file:///tmp/a.fpk', 'text/html': '<a href="file:///tmp/a.fpk">a.fpk</a>' }))?.nativePaths)
      .toEqual(['/tmp/a.fpk'])
  })

  it('reads native bytes and produces the original filename rather than URI text', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
    vi.mocked(invoke).mockResolvedValueOnce({ exists: true, isDirectory: false, size: 4 }).mockResolvedValueOnce([0, 1, 2, 255])
    const snapshot = captureDroppedFiles(transfer({ 'text/plain': 'file:///home/sanye/%E4%B8%8B%E8%BD%BD/fnnas.packhub.fpk' }))!
    const files = await resolveDroppedFiles(snapshot)
    expect(files).toHaveLength(1)
    expect(files[0]!.name).toBe('fnnas.packhub.fpk')
    expect(new Uint8Array(await files[0]!.arrayBuffer())).toEqual(new Uint8Array([0, 1, 2, 255]))
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ['native_path_stat', { path: '/home/sanye/下载/fnnas.packhub.fpk' }],
      ['read_native_file_bytes', { path: '/home/sanye/下载/fnnas.packhub.fpk' }],
    ])
  })

  it('rejects browser URI-only drops clearly without IPC or fetching file URLs', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await expect(resolveDroppedFiles(captureDroppedFiles(transfer({ 'text/uri-list': 'file:///tmp/a.fpk' }))!))
      .rejects.toThrow('浏览器无法从本机路径读取文件')
    expect(invoke).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    [{ exists: false, isDirectory: false, size: 0 }, '文件不存在'],
    [{ exists: true, isDirectory: true, size: 0 }, '暂不支持拖入目录'],
  ])('rejects missing and directory native paths before reading bytes', async (stat, error) => {
    vi.stubGlobal('window', { __TAURI__: {} })
    vi.mocked(invoke).mockResolvedValueOnce(stat)
    await expect(resolveDroppedFiles({ files: [], nativePaths: ['/tmp/a.fpk'] })).rejects.toThrow(error)
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('surfaces an actual native byte-read failure without substituting a URI or partial file list', async () => {
    vi.stubGlobal('window', { __TAURI__: {} })
    vi.mocked(invoke)
      .mockResolvedValueOnce({ exists: true, isDirectory: false, size: 1 }).mockResolvedValueOnce([1])
      .mockResolvedValueOnce({ exists: true, isDirectory: false, size: 1 }).mockRejectedValueOnce('Permission denied')
    await expect(resolveDroppedFiles({ files: [], nativePaths: ['/tmp/a.fpk', '/tmp/b.fpk'] }))
      .rejects.toThrow('无法读取拖入的文件“b.fpk”：Permission denied')
  })

  it('preserves mixed browser File objects for the existing per-file upload validation', async () => {
    const files = [new File([new Uint8Array(MAX_INGEST_BYTES + 1)], 'large.zip'), new File(['valid'], 'small.txt')]
    expect(await resolveDroppedFiles({ files, nativePaths: [] })).toBe(files)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('reads native bytes even when they exceed the old 20 MB limit', async () => {
    vi.stubGlobal('window', { __TAURI__: {} })
    const bytes = new Uint8Array(MAX_INGEST_BYTES + 1)
    vi.mocked(invoke).mockResolvedValueOnce({ exists: true, isDirectory: false, size: bytes.byteLength })
      .mockResolvedValueOnce(bytes)
    const files = await resolveDroppedFiles({ files: [], nativePaths: ['/tmp/changed.zip'] })
    expect(files[0]?.size).toBe(bytes.byteLength)
  })

  it('describes a large native file without reading its bytes', async () => {
    vi.stubGlobal('window', { __TAURI__: {} })
    vi.mocked(invoke).mockResolvedValueOnce({ exists: true, isDirectory: false, size: MAX_INGEST_BYTES + 1 })
    await expect(describeUploadItems({ files: [], nativePaths: ['/tmp/large.zip'] })).resolves.toEqual([
      { name: 'large.zip', size: MAX_INGEST_BYTES + 1, nativePath: '/tmp/large.zip' },
    ])
    expect(invoke).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledWith('native_path_stat', { path: '/tmp/large.zip' })
  })
})
