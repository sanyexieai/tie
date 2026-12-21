import { currentBackendProfile } from '@/services/backend-profile'
import type { Page, StorageSource } from '@/types'
import { backendService, backendWorkspaceSource, isBackendSourceId, parseBackendWorkspaceId } from '@/services/backend'
import { isRetryableStorageError, queueFailureMessage } from '@/services/storage/retry'
import { emptySyncResult, mergeSyncPages } from '@/services/storage/sync-merge'
import { queueScope, requireQueueScope, syncQueue } from '@/services/storage/sync-queue'
import { backendWorkspaceBlobStore } from '@/services/storage/blobs-remote'
import type { SavePageOptions, StorageAdapter, StorageCapabilities, SyncResult, SyncSourceContext } from '@/services/storage/types'

const capabilities: StorageCapabilities = {
  load: true,
  save: true,
  delete: true,
  transfer: false,
  revisions: true,
  import: false,
  remote: true,
  manageConnection: false,
}

export const backendStorageAdapter: StorageAdapter = {
  kind: 'backend',
  capabilities,
  blobs: backendWorkspaceBlobStore,
  matches(sourceId) {
    return isBackendSourceId(sourceId)
  },
  listSources() {
    return []
  },
  async loadPages(sourceId) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) return { pages: [], error: '请先连接自定义后台' }
    try {
      const workspaceId = parseBackendWorkspaceId(sourceId)
      const pages = await backendService.listPages(profile, workspaceId)
      return { pages: pages.map((page) => ({ ...page, storageSourceId: sourceId })) }
    } catch (error) {
      return { pages: [], error: error instanceof Error ? error.message : '后台页面加载失败' }
    }
  },
  async savePage(page, options?: SavePageOptions) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) throw new Error('请先连接自定义后台')
    const scope = queueScope(profile)
    const writeId = options?.writeSourceId ?? page.storageSourceId
    try {
      const saved = await backendService.savePage(
        profile,
        parseBackendWorkspaceId(writeId),
        page,
        options?.force ? undefined : options?.expectedUpdatedAt,
      )
      requireQueueScope(scope)
      syncQueue.removeForPage(page.id, writeId)
      return { ...saved, storageSourceId: page.storageSourceId, storageSourceIds: page.storageSourceIds }
    } catch (error) {
      requireQueueScope(scope)
      if (options?.queueOnFailure !== false && isRetryableStorageError(error, 'backend')) {
        syncQueue.enqueueSave({ ...page, storageSourceId: writeId, storageSourceIds: [writeId] }, options?.expectedUpdatedAt)
        throw new Error(queueFailureMessage(error, '保存', 'backend'))
      }
      throw error
    }
  },
  async permanentlyDeletePages(sourceId, pages) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) throw new Error('请先连接自定义后台')
    const scope = queueScope(profile)
    const pageIds = pages.map((page) => page.id)
    try {
      const expectations = Object.fromEntries(pages.map((page) => [page.id, page.updatedAt]))
      await backendService.deletePages(profile, parseBackendWorkspaceId(sourceId), pageIds, expectations)
      requireQueueScope(scope)
      pageIds.forEach((pageId) => syncQueue.removeForPage(pageId, sourceId))
    } catch (error) {
      requireQueueScope(scope)
      if (isRetryableStorageError(error, 'backend')) {
        syncQueue.enqueueDelete(sourceId, pages.map((page) => ({ ...page, storageSourceId: sourceId, storageSourceIds: [sourceId] })))
        throw new Error(queueFailureMessage(error, '删除', 'backend'))
      }
      throw error
    }
  },
  async listPageRevisions(page) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) throw new Error('请先连接自定义后台')
    return backendService.listPageRevisions(profile, parseBackendWorkspaceId(page.storageSourceId), page.id)
  },
  async readPageRevision(page, revisionId) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) throw new Error('请先连接自定义后台')
    const revision = await backendService.readPageRevision(profile, parseBackendWorkspaceId(page.storageSourceId), page.id, revisionId)
    return { ...revision, storageSourceId: page.storageSourceId }
  },
  async readLatestPage(page) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) throw new Error('请先连接自定义后台')
    const remote = await backendService.getPage(profile, parseBackendWorkspaceId(page.storageSourceId), page.id)
    return { ...remote, storageSourceId: page.storageSourceId }
  },
  async readPageProtection(page) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) throw new Error('请先连接自定义后台')
    const bundle = await backendService.readPageProtection(profile, parseBackendWorkspaceId(page.storageSourceId), page.id)
    return bundle
  },
  async replacePageProtection(bundle, expectedUpdatedAt) {
    const profile = currentBackendProfile()
    if (!profile.accessToken) throw new Error('请先连接自定义后台')
    const sourceId = bundle.sourceId ?? bundle.page.storageSourceId
    const saved = await backendService.replacePageProtection(profile, parseBackendWorkspaceId(sourceId), bundle, expectedUpdatedAt)
    return { ...saved, storageSourceId: sourceId }
  },
  async syncSource(sourceId, context?: SyncSourceContext) {
    try {
      const loaded = await this.loadPages(sourceId)
      if (loaded.error) return emptySyncResult(sourceId, loaded.error)
      const remoteIds = new Set(loaded.pages.map((page) => page.id))
      return mergeSyncPages(sourceId, context?.localPages ?? [], loaded.pages, remoteIds)
    } catch (error) {
      return emptySyncResult(sourceId, error instanceof Error ? error.message : '后台同步失败')
    }
  },
}

export async function loadAllBackendPages(_localPages: Page[] = []): Promise<SyncResult[]> {
  // 后台页面只经 tie sync 拉回本地目录，不再作为另一套页面树并进界面。
  return []
}

export async function listBackendSources(): Promise<StorageSource[]> {
  const profile = currentBackendProfile()
  if (!profile.accessToken) return []
  const workspaces = await backendService.listWorkspaces(profile)
  return workspaces.map((workspace) => backendWorkspaceSource(workspace, profile.endpoint))
}
