import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import type { Page } from '@/types'
import { clearEditorDraft, clearPrivateEditorDraftsForAccount, readEditorDraft, saveEditorDraft, type EditorDraftScope } from './editor-drafts'
import { cacheProtectedPage, clearProtectedPages, lockProtectedPage } from './protected-pages'
import { ENCRYPTED_MARKDOWN_PREFIX, importEncryptionPassword } from './encrypted-markdown'

const scope: EditorDraftScope = { account: 'https://server.test\nuser-1', workspaceId: 'workspace-1', sourceId: 'local:1', pageId: 'page-1' }
const baseline: Page = { id: 'page-1', storageSourceId: 'local:1', storageSourceIds: ['local:1'], title: 'Original', markdown: '# Original\n', tags: [], icon: '', parentId: null, sortKey: 0, createdAt: '', updatedAt: '2026-12-05T00:00:00Z', deletedAt: null }
const draft = { baseline, page: { ...baseline, markdown: '# Unsaved draft\n' }, error: 'fixture save failed' }
let values: Map<string, string>

beforeEach(() => {
  values = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size },
  })
})
afterEach(() => { clearProtectedPages(); vi.unstubAllGlobals() })

describe('editor drafts', () => {
  it('retains the original baseline and editable draft in persistent storage, including reactive page fields', () => {
    saveEditorDraft(scope, reactive(draft))
    expect(values.size).toBe(1)
    expect(JSON.parse([...values.values()][0]!)).toEqual(draft)
    const restored = readEditorDraft(scope)!
    restored.page.tags.push('changed after restore')
    expect(readEditorDraft(scope)).toEqual(draft)
    clearEditorDraft(scope)
    expect(readEditorDraft(scope)).toBeNull()
  })

  it('isolates account, workspace, source, and page identities and keeps ordinary drafts for signing back in', () => {
    saveEditorDraft(scope, draft)
    for (const field of ['account', 'workspaceId', 'sourceId', 'pageId'] as const) {
      expect(readEditorDraft({ ...scope, [field]: 'another' })).toBeNull()
    }
    const another = { ...scope, account: 'another' }
    saveEditorDraft(another, draft)
    clearPrivateEditorDraftsForAccount(scope.account)
    expect(readEditorDraft(scope)).toEqual(draft)
    expect(readEditorDraft(another)).toEqual(draft)
  })

  it('never persists a protected draft and drops it when its page is locked', async () => {
    const key = await importEncryptionPassword('fixture-password')
    const encrypted = { ...baseline, markdown: ENCRYPTED_MARKDOWN_PREFIX }
    cacheProtectedPage(encrypted, baseline, key)
    saveEditorDraft(scope, draft, key)
    expect(values.size).toBe(0)
    expect(readEditorDraft(scope)).toBeNull()
    expect(readEditorDraft(scope, key)).toEqual(draft)
    lockProtectedPage(encrypted)
    expect(readEditorDraft(scope, key)).toBeNull()
  })

  it('clears protected drafts on account logout and global lock', async () => {
    const key = await importEncryptionPassword('fixture-password')
    const encrypted = { ...baseline, markdown: ENCRYPTED_MARKDOWN_PREFIX }
    cacheProtectedPage(encrypted, baseline, key)
    saveEditorDraft(scope, draft, key)
    clearPrivateEditorDraftsForAccount(scope.account)
    expect(readEditorDraft(scope, key)).toBeNull()
    saveEditorDraft(scope, draft, key)
    clearProtectedPages()
    expect(readEditorDraft(scope, key)).toBeNull()
  })

  it('rejects corrupted or cross-page persisted records at the read boundary', () => {
    saveEditorDraft(scope, draft)
    const id = [...values.keys()][0]!
    values.set(id, '{broken')
    expect(readEditorDraft(scope)).toBeNull()
    values.set(id, JSON.stringify({ ...draft, page: { ...draft.page, id: 'other-page' } }))
    expect(readEditorDraft(scope)).toBeNull()
    values.set(id, JSON.stringify({ ...draft, baseline: { ...baseline, tags: 'not-an-array' } }))
    expect(readEditorDraft(scope)).toBeNull()
  })

  it('reports storage failure instead of claiming a draft was retained', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota exceeded') })
    expect(() => saveEditorDraft(scope, draft)).toThrow('quota exceeded')
    expect(readEditorDraft(scope)).toBeNull()
  })
})
