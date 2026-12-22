import type { Editor } from '@tiptap/core'

function tauriRuntime() {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
}

function mobileTauri() {
  return tauriRuntime() && typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
}

function toError(error: unknown, fallback: string) {
  if (error instanceof Error && error.message.trim()) return error
  if (typeof error === 'string' && error.trim()) return new Error(error.trim())
  return new Error(fallback)
}

function copyWithExecCommand(text: string) {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.left = '-9999px'
  document.body.appendChild(area)
  area.select()
  const copied = document.execCommand('copy')
  area.remove()
  return copied
}

async function writeRichWeb(html: string, text: string) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('Rich clipboard unavailable')
  await navigator.clipboard.write([new ClipboardItem({
    'text/html': new Blob([html], { type: 'text/html' }),
    'text/plain': new Blob([text], { type: 'text/plain' }),
  })])
}

async function writePlain(text: string) {
  try {
    if (tauriRuntime()) {
      const { writeText } = await import('@tauri-apps/plugin-clipboard-manager')
      await writeText(text)
      return
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch (error) {
    if (copyWithExecCommand(text)) return
    throw toError(error, '无法写入剪贴板')
  }
  if (!copyWithExecCommand(text)) throw new Error('无法写入剪贴板')
}

async function writeClipboardContent(html: string, text: string) {
  // Android/iOS clipboard plugin rejects HTML. Plain text still completes the copy.
  if (!mobileTauri()) {
    try {
      await writeRichWeb(html, text)
      return
    } catch {
      if (tauriRuntime()) {
        try {
          const { writeHtml } = await import('@tauri-apps/plugin-clipboard-manager')
          await writeHtml(html, text)
          return
        } catch {
          // writeHtml is unsupported on mobile; fall through to plain text.
        }
      }
    }
  }
  await writePlain(text)
}

export async function copyEditorSelection(editor: Editor) {
  const { dom, text } = editor.view.serializeForClipboard(editor.state.selection.content())
  await writeClipboardContent(dom.innerHTML, text)
}

export async function copyEditorText(text: string) {
  const element = document.createElement('span')
  element.textContent = text
  await writeClipboardContent(element.outerHTML, text)
}

export async function pasteEditorClipboard(editor: Editor, canApply: () => boolean) {
  const data = new DataTransfer()
  try {
    if (!navigator.clipboard?.read) throw new Error('Clipboard read unavailable')
    for (const item of await navigator.clipboard.read()) {
      for (const type of item.types) {
        const blob = await item.getType(type)
        if (type === 'text/html' || type === 'text/plain') data.setData(type, await blob.text())
        else if (type.startsWith('image/')) data.items.add(new File([blob], 'clipboard-image', { type }))
      }
    }
  } catch (error) {
    if ('__TAURI_INTERNALS__' in window) {
      const { readText } = await import('@tauri-apps/plugin-clipboard-manager')
      data.setData('text/plain', await readText())
    } else if (navigator.clipboard?.readText) {
      data.setData('text/plain', await navigator.clipboard.readText())
    } else throw error
  }
  if (!canApply()) return
  // Dispatch the same paste pipeline as Ctrl+V, including protected images and local-file rewriting.
  editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
}
