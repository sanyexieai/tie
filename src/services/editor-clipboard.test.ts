import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyEditorText } from '@/services/editor-clipboard'

const clipboard = vi.hoisted(() => ({
  writeHtml: vi.fn(),
  writeText: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeHtml: clipboard.writeHtml,
  writeText: clipboard.writeText,
}))

function installDocument() {
  vi.stubGlobal('document', {
    createElement: () => {
      const node = { textContent: '' }
      Object.defineProperty(node, 'outerHTML', {
        get() { return `<span>${node.textContent}</span>` },
      })
      return node
    },
  })
}

describe('editor clipboard', () => {
  afterEach(() => {
    clipboard.writeHtml.mockReset()
    clipboard.writeText.mockReset()
    vi.unstubAllGlobals()
  })

  it('copies plain text on Android instead of the unsupported rich clipboard', async () => {
    installDocument()
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14)' })
    await copyEditorText('选中的文字')
    expect(clipboard.writeText).toHaveBeenCalledWith('选中的文字')
    expect(clipboard.writeHtml).not.toHaveBeenCalled()
  })

  it('falls back to plain text when desktop HTML clipboard is rejected', async () => {
    installDocument()
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      clipboard: { write: vi.fn().mockRejectedValue(new Error('NotAllowedError')) },
    })
    clipboard.writeHtml.mockRejectedValue('Unsupported on this platform')
    await copyEditorText('选中的文字')
    expect(clipboard.writeText).toHaveBeenCalledWith('选中的文字')
  })

  it('uses the browser clipboard when rich write fails', async () => {
    installDocument()
    vi.stubGlobal('window', {})
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0',
      clipboard: { write: vi.fn().mockRejectedValue(new Error('no')), writeText },
    })
    await copyEditorText('选中的文字')
    expect(writeText).toHaveBeenCalledWith('选中的文字')
    expect(clipboard.writeText).not.toHaveBeenCalled()
  })
})
