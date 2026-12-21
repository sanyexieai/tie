import { invoke } from '@tauri-apps/api/core'
import type { Page, PageRevision, StorageSource } from '@/types'
import { pageBoundToSource } from '@/services/page-sources'
import { isRetryableStorageError, queueFailureMessage } from '@/services/storage/retry'
import { gitErrorMessage, gitSyncCanFallback, syncWorkspaceWithGit } from '@/services/storage/git-sync'
import { emptySyncResult, mergeSyncPages } from '@/services/storage/sync-merge'
import { syncQueue } from '@/services/storage/sync-queue'
import type { SavePageOptions, StorageAdapter, StorageCapabilities, SyncSourceContext } from '@/services/storage/types'
import { isFileSourceId } from '@/services/storage/types'
import { fileBlobStore } from '@/services/storage/blobs'
import { isPrivateSourceId, isTemporaryStorageSourceId } from '@/services/storage-identity'

const capabilities: StorageCapabilities = {
  load: true,
  save: true,
  delete: true,
  transfer: true,
  revisions: true,
  import: true,
  remote: false,
  manageConnection: true,
}

async function isTauri() {
  return '__TAURI_INTERNALS__' in window
}

export const fileStorageAdapter: StorageAdapter = {
  kind: 'local',
  capabilities,
  blobs: fileBlobStore,
  matches(sourceId) {
    return isFileSourceId(sourceId)
  },
  listSources() {
    return []
  },
  async loadPages(sourceId) {
    if (!(await isTauri())) return { pages: [] }
    const snapshot = await invoke<{ pages: Page[] }>('load_workspace')
    return { pages: snapshot.pages.filter((page) => pageBoundToSource(page, sourceId)) }
  },
  async savePage(page, options?: SavePageOptions) {
    if (!(await isTauri())) throw new Error('文件存储仅支持桌面端')
    try {
      const saved = await invoke<Page>('save_page', {
        page,
        expectedUpdatedAt: options?.force ? null : (options?.expectedUpdatedAt ?? null),
        writeSourceId: options?.writeSourceId ?? null,
      })
      syncQueue.removeForPage(page.id, page.storageSourceId)
      return saved
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('其他设备更新') || message.includes('磁盘上被修改')) {
        throw new Error('页面文件已被其他程序修改，请重新载入后再保存')
      }
      if (!isPrivateSourceId(page.storageSourceId) && !isTemporaryStorageSourceId(page.storageSourceId) && options?.queueOnFailure !== false && isRetryableStorageError(error, 'file')) {
        syncQueue.enqueueSave(page, options?.expectedUpdatedAt)
        throw new Error(queueFailureMessage(error, '保存', 'file'))
      }
      throw error
    }
  },
  async permanentlyDeletePages(_sourceId, pages) {
    if (!(await isTauri())) throw new Error('文件存储仅支持桌面端')
    try {
      await invoke('permanently_delete_pages', { pages })
      pages.forEach((page) => syncQueue.removeForPage(page.id, page.storageSourceId))
    } catch (error) {
      if (!isPrivateSourceId(_sourceId) && !isTemporaryStorageSourceId(_sourceId) && isRetryableStorageError(error, 'file')) {
        syncQueue.enqueueDelete(_sourceId, pages)
        throw new Error(queueFailureMessage(error, '删除', 'file'))
      }
      throw error
    }
  },
  async transferPage(page, targetSourceId) {
    if (!(await isTauri())) throw new Error('文件存储仅支持桌面端')
    return invoke<Page>('transfer_page_storage', { page, targetSourceId })
  },
  async listPageRevisions(page) {
    if (!(await isTauri())) return []
    return invoke<PageRevision[]>('list_page_revisions', { pageId: page.id, storageSourceId: page.storageSourceId })
  },
  async readPageRevision(page, revisionId) {
    if (!(await isTauri())) throw new Error('文件存储仅支持桌面端')
    return invoke<Page>('read_page_revision', { page, revisionId })
  },
  async syncSource(sourceId, context?: SyncSourceContext) {
    try {
      if (!isPrivateSourceId(sourceId) && !isTemporaryStorageSourceId(sourceId) && await isTauri()) {
        try {
          await syncWorkspaceWithGit(sourceId)
        } catch (error) {
          const message = gitErrorMessage(error)
          if (!gitSyncCanFallback(message)) return emptySyncResult(sourceId, message)
        }
      }
      const loaded = await this.loadPages(sourceId)
      if (loaded.error) return emptySyncResult(sourceId, loaded.error)
      if (isTemporaryStorageSourceId(sourceId)) return { ...emptySyncResult(sourceId), pages: loaded.pages }
      const remoteIds = new Set(loaded.pages.map((page) => page.id))
      return mergeSyncPages(sourceId, context?.localPages ?? [], loaded.pages, remoteIds)
    } catch (error) {
      return emptySyncResult(sourceId, error instanceof Error ? error.message : '同步失败')
    }
  },
  async readLatestPage(page) {
    if (!(await isTauri())) return null
    const loaded = await this.loadPages(page.storageSourceId)
    return loaded.pages.find((item) => item.id === page.id) ?? null
  },
  async readPageProtection(page) {
    if (!(await isTauri())) throw new Error('文件存储仅支持客户端')
    if (isTemporaryStorageSourceId(page.storageSourceId)) throw new Error('请先将临时文件导入正式工作区后转换')
    return invoke('read_page_protection_bundle', { sourceId: page.storageSourceId, pageId: page.id })
  },
  async replacePageProtection(bundle, expectedUpdatedAt) {
    if (!(await isTauri())) throw new Error('文件存储仅支持客户端')
    const saved = await invoke<Page>('replace_page_protection_bundle', { sourceId: bundle.sourceId ?? bundle.page.storageSourceId, bundle, expectedUpdatedAt })
    syncQueue.removeForPage(saved.id, saved.storageSourceId)
    return saved
  },
  async renameSource(sourceId, name) {
    if (!(await isTauri())) throw new Error('文件存储仅支持桌面端')
    await invoke<StorageSource>('rename_storage_source', { sourceId, name })
  },
  async removeSource(sourceId) {
    if (!(await isTauri())) throw new Error('文件存储仅支持桌面端')
    await invoke('remove_storage_source', { sourceId })
  },
}
