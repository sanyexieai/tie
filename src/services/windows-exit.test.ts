import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { createExitGuard, registerExitEditor, trackExitWrite } from './windows-exit'

const cleanup: Array<() => void> = []
function fixture() {
  const dirty = ref(false)
  const busy = ref(false)
  const initialized = ref(true)
  const editor = {
    pending: () => dirty.value,
    save: vi.fn(async () => { dirty.value = false; return true }),
  }
  const hooks = {
    initialized: () => initialized.value,
    busy: () => busy.value,
    report: vi.fn(async (_revision: number, _saved: boolean) => {}),
    freeze: vi.fn(),
    destroy: vi.fn(async () => {}),
    notify: vi.fn(),
  }
  cleanup.push(registerExitEditor(editor))
  const guard = createExitGuard(hooks)
  cleanup.push(guard.dispose)
  return { ...hooks, ...guard, dirty, busy, initialized, save: editor.save }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
  vi.useRealTimers()
})

describe('Windows editor exit protection', () => {
  it('protects startup and revokes the marker before the editor commits input', async () => {
    const f = fixture()
    f.initialized.value = false
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.report.mock.calls.some(([, saved]) => saved)).toBe(false)
    f.initialized.value = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(true)
    f.beforeInput()
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
    const count = f.report.mock.calls.length
    f.beforeInput()
    expect(f.report.mock.calls).toHaveLength(count)
    f.dirty.value = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
  })

  it('rechecks writes started while the native acknowledgement is pending', async () => {
    const f = fixture()
    let complete!: () => void
    f.report.mockImplementation(async (_, saved) => {
      if (saved) await new Promise<void>(resolve => { complete = resolve })
    })
    const close = f.requestClose()
    await vi.advanceTimersByTimeAsync(50)
    expect(f.destroy).not.toHaveBeenCalled()
    f.busy.value = true
    complete()
    await close
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
    expect(f.freeze).toHaveBeenLastCalledWith(false)
    expect(f.destroy).not.toHaveBeenCalled()
  })

  it('bounds a stalled bridge call and revokes the late acknowledgement', async () => {
    const f = fixture()
    let complete!: () => void
    f.report.mockImplementation(async (_, saved) => {
      if (saved) await new Promise<void>(resolve => { complete = resolve })
    })
    const close = f.requestClose()
    await vi.advanceTimersByTimeAsync(10_000)
    await close
    complete()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
    expect(f.freeze).toHaveBeenLastCalledWith(false)
    expect(f.destroy).not.toHaveBeenCalled()
  })

  it('only reports an ordered boolean and revokes readiness synchronously on changes', async () => {
    const { dirty, busy, report } = fixture()
    expect(report).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    dirty.value = true
    expect(report.mock.calls.map(([, saved]) => saved)).toEqual([true, false])
    dirty.value = false
    await vi.advanceTimersByTimeAsync(400)
    busy.value = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(report.mock.calls.map(([, saved]) => saved)).toEqual([true, false, false])
    busy.value = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(report.mock.calls.at(-1)?.[1]).toBe(true)
    const revisions = report.mock.calls.map(([revision]) => revision)
    expect(revisions.every((n, i) => !i || n > revisions[i - 1])).toBe(true)
    expect(report.mock.calls.every(call => call.length === 2)).toBe(true)
  })

  it('flushes the real editor once even on repeated close requests', async () => {
    const f = fixture()
    f.dirty.value = true
    await Promise.all([f.requestClose(), f.requestClose()])
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.freeze).toHaveBeenCalledWith(true)
    expect(f.destroy).toHaveBeenCalledTimes(1)
    expect(f.notify).not.toHaveBeenCalled()
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(true)
  })

  it.each(['conflict', 'exception', 'changed'] as const)('preserves the window on %s', async (reason) => {
    const f = fixture()
    f.dirty.value = true
    f.save.mockImplementationOnce(async () => {
      if (reason === 'exception') throw new Error('private editing content')
      return reason === 'changed'
    })
    await f.requestClose()
    expect(f.destroy).not.toHaveBeenCalled()
    expect(f.freeze).toHaveBeenLastCalledWith(false)
    expect(f.notify).toHaveBeenCalledOnce()
    expect(JSON.stringify(f.notify.mock.calls)).not.toContain('private editing content')
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
    await f.requestClose()
    expect(f.destroy).toHaveBeenCalledOnce()
  })

  it('does not allow forced recovery while saving, uploading or composing IME input', async () => {
    const f = fixture()
    await vi.advanceTimersByTimeAsync(1000)
    f.composing(true)
    await f.requestClose()
    expect(f.freeze).not.toHaveBeenCalled()
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
    f.composing(false)
    f.busy.value = true
    await f.requestClose()
    f.busy.value = false
    let finish!: () => void
    const upload = trackExitWrite(() => new Promise<void>(resolve => { finish = resolve }))
    await f.requestClose()
    expect(f.destroy).not.toHaveBeenCalled()
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
    finish()
    await upload
    await f.requestClose()
    expect(f.destroy).toHaveBeenCalledOnce()
  })

  it('does not leave a failed upload counted forever', async () => {
    const f = fixture()
    await expect(trackExitWrite(async () => { throw new Error('failed') })).rejects.toThrow()
    await f.requestClose()
    expect(f.destroy).toHaveBeenCalledOnce()
  })

  it('a timed-out save cannot close the window when it finally completes', async () => {
    const f = fixture()
    f.dirty.value = true
    let finish!: () => void
    f.save.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => { f.dirty.value = false; resolve(true) }
    }))
    const close = f.requestClose()
    await vi.advanceTimersByTimeAsync(10_000)
    await close
    expect(f.freeze).toHaveBeenLastCalledWith(false)
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
    finish()
    await vi.runAllTimersAsync()
    expect(f.destroy).not.toHaveBeenCalled()
  })

  it('returns control after a native close failure', async () => {
    const f = fixture()
    f.destroy.mockRejectedValueOnce(new Error('native failure'))
    await f.requestClose()
    expect(f.freeze).toHaveBeenLastCalledWith(false)
    expect(f.notify).toHaveBeenCalledOnce()
    expect(f.report.mock.calls.at(-1)?.[1]).toBe(false)
  })
})
