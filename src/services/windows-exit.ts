import { nextTick, ref, shallowReactive, watch } from 'vue'

// Editors own the actual save operation, including encryption, conflicts and
// device-only content checks. Only an ordered boolean crosses the native bridge.
export interface ExitEditor {
  pending: () => boolean
  save: () => Promise<boolean>
}

const editors = shallowReactive(new Set<ExitEditor>())
const writes = ref(0)

export function registerExitEditor(editor: ExitEditor) {
  editors.add(editor)
  return () => { editors.delete(editor) }
}

export async function trackExitWrite<T>(write: () => Promise<T>): Promise<T> {
  writes.value++
  try { return await write() }
  finally { writes.value-- }
}

interface ExitHooks {
  initialized?: () => boolean
  busy: () => boolean
  report: (revision: number, saved: boolean) => Promise<void>
  freeze: (active: boolean) => void
  destroy: () => Promise<void>
  notify: (reason: string) => void
}

const SAVE_TIMEOUT = 10_000
const IDLE_DELAY = 1_000

export function createExitGuard(hooks: ExitHooks) {
  const closing = ref(false)
  const composing = ref(false)
  const editing = ref(false)
  let disposed = false
  let revision = Date.now() * 1000
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let inputTimer: ReturnType<typeof setTimeout> | undefined
  const busy = () => composing.value || writes.value > 0 || hooks.busy()
  const clean = () => !busy() && !Array.from(editors).some(editor => editor.pending())
  const report = (saved: boolean) => hooks.report(++revision, saved).catch(() => {
    // Do not leak errors or file names from the editor into native diagnostics.
    console.warn('无法更新 Tie 启动恢复状态')
  })
  const initialized = () => hooks.initialized?.() ?? true
  const stop = watch([clean, initialized, closing, editing], ([saved, ready, closing, editing]) => {
    clearTimeout(idleTimer)
    if (!saved || !ready || closing || editing) void report(false)
    else idleTimer = setTimeout(() => { void report(true) }, IDLE_DELAY)
  }, { immediate: true, flush: 'sync' })

  async function flush(cancelled: () => boolean) {
    if (busy()) return false
    for (const editor of Array.from(editors)) {
      if (cancelled() || disposed) return false
      if (editor.pending() && !await editor.save()) return false
    }
    await nextTick()
    if (cancelled() || disposed || !clean()) return false
    // Wait for the marker before teardown. A failed report does not discard
    // a successful save, and a late report cannot overtake a later revocation.
    if (initialized()) await report(true)
    return clean()
  }

  async function requestClose() {
    if (disposed || closing.value) return
    if (composing.value) {
      hooks.notify('请先完成输入法选字，再关闭窗口。')
      return
    }
    closing.value = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let destroyed = false
    let cancelled = false
    try {
      hooks.freeze(true)
      await nextTick()
      const saved = await Promise.race([
        flush(() => cancelled),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), SAVE_TIMEOUT) }),
      ])
      if (!saved || disposed || !clean()) {
        void report(false)
        if (!disposed) hooks.notify('仍有编辑、保存或上传未完成，窗口已保留。请处理后再关闭。')
        return
      }
      await hooks.destroy()
      destroyed = true
    } catch {
      void report(false)
      hooks.notify('未能安全关闭 Tie，已保留当前窗口。请检查保存状态后重试。')
    } finally {
      cancelled = true
      clearTimeout(timer)
      if (!destroyed) {
        hooks.freeze(false)
        closing.value = false
      }
    }
  }

  return {
    requestClose,
    beforeInput() {
      // Revoke the idle marker before a rich editor commits its transaction.
      // Coalesce typing so the native bridge is not called for every key.
      editing.value = true
      clearTimeout(inputTimer)
      inputTimer = setTimeout(() => { editing.value = false }, 200)
    },
    composing: (active: boolean) => { composing.value = active },
    dispose() {
      disposed = true
      stop()
      clearTimeout(idleTimer)
      clearTimeout(inputTimer)
      if (!closing.value) void report(false)
    },
  }
}

export async function installWindowsExit(hooks: Pick<ExitHooks, 'busy' | 'notify' | 'initialized'>) {
  if (!/Windows NT/i.test(navigator.userAgent)) return
  const [{ getCurrentWindow }, { invoke }] = await Promise.all([
    import('@tauri-apps/api/window'), import('@tauri-apps/api/core'),
  ])
  const win = getCurrentWindow()
  const guard = createExitGuard({
    ...hooks,
    report: (revision, saved) => invoke('report_restart_state', { revision, saved }),
    freeze: active => { document.body.inert = active },
    destroy: () => win.destroy(),
  })
  const start = () => guard.composing(true)
  const end = () => guard.composing(false)
  try {
    const unlisten = await win.onCloseRequested(event => {
      event.preventDefault()
      return guard.requestClose()
    })
    document.addEventListener('compositionstart', start, true)
    document.addEventListener('compositionend', end, true)
    document.addEventListener('beforeinput', guard.beforeInput, true)
    return () => {
      unlisten()
      document.removeEventListener('compositionstart', start, true)
      document.removeEventListener('compositionend', end, true)
      document.removeEventListener('beforeinput', guard.beforeInput, true)
      guard.dispose()
    }
  } catch (error) {
    guard.dispose()
    throw error
  }
}
