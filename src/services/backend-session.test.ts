import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { backendService, type BackendProfile } from '@/services/backend'

const native = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))

const stored = {
  endpoint: 'https://backend.example.test', accessToken: 'fixture-access', refreshToken: 'fixture-refresh',
  accessExpiresAt: '2999-01-01T00:00:00Z', userId: 'fixture-user', email: 'fixture@example.test', name: 'Fixture',
}
const profile: BackendProfile = {
  endpoint: stored.endpoint, accessToken: stored.accessToken, refreshToken: stored.refreshToken, accessExpiresAt: stored.accessExpiresAt,
  user: { id: stored.userId, email: stored.email, name: stored.name, createdAt: '' },
}

describe('native backend login sessions', () => {
  const storage = new Map<string, string>()

  beforeEach(() => {
    vi.resetAllMocks()
    storage.clear()
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('restores a mobile or desktop login through native storage without browser token persistence', async () => {
    native.invoke.mockResolvedValue(stored)
    expect(backendService.loadProfile().accessToken).toBeNull()
    expect(await backendService.readSession()).toEqual(profile)
    expect(native.invoke).toHaveBeenCalledWith('load_backend_session')
    backendService.saveProfile(profile)
    expect(storage.get('tie-backend-profile-v1')).toBeUndefined()
  })

  it('saves login credentials and clears them on logout using the same native commands', async () => {
    await backendService.publishSession(profile)
    expect(native.invoke).toHaveBeenCalledWith('save_backend_session', stored)
    expect(storage.get('tie-backend-profile-v1')).toBeUndefined()
    await backendService.publishSession(backendService.clearProfile(stored.endpoint))
    expect(native.invoke).toHaveBeenLastCalledWith('clear_backend_session')
  })

  it('does not replace a profile with a session from a different owner or endpoint', async () => {
    for (const changed of [{ userId: 'second' }, { endpoint: 'https://elsewhere.test' }]) {
      const current = structuredClone(profile)
      native.invoke.mockResolvedValue({ ...stored, ...changed, accessToken: 'other' })
      await expect(backendService.refresh(current, true)).rejects.toMatchObject({ status: 409 })
      expect(current).toEqual(profile)
    }
  })

  it('rejects a refresh that finishes after logout even for the original identity', async () => {
    let release!: (value: unknown) => void
    native.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const current = structuredClone(profile)
    const refresh = backendService.refresh(current, true)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    backendService.clearProfile(stored.endpoint)
    release({ ...stored, accessToken: 'old' })
    await expect(refresh).rejects.toMatchObject({ status: 409 })
    expect(current).toEqual(profile)
  })

  it('uses the persisted native refresh and replaces both rotated tokens in the active profile', async () => {
    native.invoke.mockResolvedValue({ ...stored, accessToken: 'rotated-access', refreshToken: 'rotated-refresh' })
    const current = structuredClone(profile)
    await backendService.refresh(current, true)
    expect(native.invoke).toHaveBeenCalledWith('refresh_backend_session', { force: true })
    expect(current).toMatchObject({ accessToken: 'rotated-access', refreshToken: 'rotated-refresh' })
    expect(storage.get('tie-backend-profile-v1')).toBeUndefined()
  })
})
