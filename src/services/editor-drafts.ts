import { watch } from 'vue'
import type { Page } from '@/types'
import { protectedPageKey, protectedPagesRevision } from '@/services/protected-pages'

export interface EditorDraftScope {
  account: string
  workspaceId: string
  sourceId: string
  pageId: string
}

export interface EditorDraft {
  baseline: Page
  page: Page
  error: string
}

const PREFIX = 'tie-editor-draft-v1:'
// Protected plaintext belongs to the existing unlock session, never persistent storage.
const privateDrafts = new Map<string, { value: EditorDraft; key: CryptoKey }>()

watch(protectedPagesRevision, () => {
  for (const [scope, draft] of privateDrafts) {
    if (protectedPageKey(draft.value.page) !== draft.key) privateDrafts.delete(scope)
  }
}, { flush: 'sync' })

function storageKey(scope: EditorDraftScope) {
  return PREFIX + JSON.stringify([scope.account, scope.workspaceId, scope.sourceId, scope.pageId])
}

export function saveEditorDraft(scope: EditorDraftScope, draft: EditorDraft, privateKey?: CryptoKey) {
  const id = storageKey(scope)
  const value = JSON.parse(JSON.stringify(draft)) as EditorDraft
  if (privateKey) {
    localStorage.removeItem(id)
    privateDrafts.set(id, { value, key: privateKey })
  } else {
    localStorage.setItem(id, JSON.stringify(value))
    privateDrafts.delete(id)
  }
}

export function readEditorDraft(scope: EditorDraftScope, privateKey?: CryptoKey): EditorDraft | null {
  const id = storageKey(scope)
  if (privateKey) {
    const draft = privateDrafts.get(id)
    return draft?.key === privateKey ? structuredClone(draft.value) : null
  }
  try {
    const raw = localStorage.getItem(id)
    if (!raw) return null
    const value = JSON.parse(raw) as EditorDraft
    if (!value || typeof value.error !== 'string' || !validPage(value.baseline, scope) || !validPage(value.page, scope)) return null
    return value
  } catch { return null }
}

export function clearEditorDraft(scope: EditorDraftScope) {
  const id = storageKey(scope)
  privateDrafts.delete(id)
  localStorage.removeItem(id)
}

export function clearPrivateEditorDraftsForAccount(account: string) {
  const prefix = PREFIX + JSON.stringify([account]).slice(0, -1) + ','
  for (const key of privateDrafts.keys()) if (key.startsWith(prefix)) privateDrafts.delete(key)
}

function validPage(page: Page, scope: EditorDraftScope) {
  return page && page.id === scope.pageId && page.storageSourceId === scope.sourceId
    && ['title', 'icon', 'markdown', 'createdAt', 'updatedAt'].every((field) => typeof page[field as keyof Page] === 'string')
    && (page.parentId === null || typeof page.parentId === 'string')
    && (page.deletedAt === null || typeof page.deletedAt === 'string')
    && typeof page.sortKey === 'number' && Number.isFinite(page.sortKey)
    && Array.isArray(page.tags) && page.tags.every((tag) => typeof tag === 'string')
    && (page.storageSourceIds === undefined || (Array.isArray(page.storageSourceIds) && page.storageSourceIds.every((id) => typeof id === 'string')))
}
