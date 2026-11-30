import { invoke } from '@tauri-apps/api/core'
import { isTauriDesktop } from '@/services/platform'
import type { StorageSource } from '@/types'
import { patchViewMembers, type ViewDefinition, type ViewMembersPatch } from '@/services/views'
import { backendService } from '@/services/backend'
import { useBackendStore } from '@/stores/backend'
import { backendSyncScope } from '@/services/backend-sync'

const STORAGE_KEY = 'tie-views-v1'
const remoteViews = new Map<string, ViewDefinition[]>()

function remoteSource(sourceId: string) {
  return sourceId.startsWith('backend:') ? sourceId.slice('backend:'.length) : null
}

function rememberRemote(sourceId: string, saved?: ViewDefinition, removedId?: string) {
  const backend = useBackendStore()
  const id = remoteSource(sourceId)!
  const key = backendSyncScope(backend.profile, id)
  const next = (remoteViews.get(key) ?? []).filter((view) => view.id !== (saved?.id ?? removedId))
  if (saved) next.push(saved)
  remoteViews.set(key, next)
}

function browserKey(workspaceId: string) {
  return `${STORAGE_KEY}:${workspaceId || 'local'}`
}

function readBrowser(workspaceId: string): ViewDefinition[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(browserKey(workspaceId)) ?? '[]') as ViewDefinition[]
    return Array.isArray(parsed) ? parsed.filter((view) => view && typeof view.id === 'string' && typeof view.title === 'string') : []
  } catch {
    return []
  }
}

function writeBrowser(workspaceId: string, views: ViewDefinition[]) {
  try { localStorage.setItem(browserKey(workspaceId), JSON.stringify(views)) } catch { /* 浏览器拒绝写入时只保留内存 */ }
}

function fileSource(source: StorageSource) {
  return (source.kind === 'local' || source.kind === 'smb') && Boolean(source.path) && !source.temporary
}

function byTitle(views: ViewDefinition[]) {
  return views.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
}

export async function loadViews(sources: readonly StorageSource[], workspaceId: string): Promise<ViewDefinition[]> {
  const browserViews = readBrowser(workspaceId).map((view) => ({ ...view, sourceId: view.sourceId ?? '' }))
  const diskIds = new Set<string>()
  const views: ViewDefinition[] = []
  for (const source of isTauriDesktop() ? sources : []) {
    if (!fileSource(source)) continue
    try {
      const listed = await invoke<ViewDefinition[]>('list_workspace_views', { sourceId: source.id })
      for (const view of listed) {
        if (diskIds.has(view.id)) continue
        diskIds.add(view.id)
        views.push({ ...view, sourceId: source.id })
      }
    } catch (error) {
      console.warn('读取视图失败', source.id, error)
    }
  }
  const backend = useBackendStore()
  if (backend.connected) {
    const workspaceIds = new Set(backend.workspaces.map((workspace) => workspace.id))
    for (const source of sources) {
      const id = remoteSource(source.id)
      if (!id || !workspaceIds.has(id)) continue
      const key = backendSyncScope(backend.profile, id)
      let listed = remoteViews.get(key) ?? []
      try {
        listed = await backendService.listViews(backend.profile, id)
        remoteViews.set(key, listed)
      } catch (error) { console.warn('读取服务器视图失败', source.id, error) }
      for (const view of listed) {
        if (diskIds.has(view.id)) continue
        diskIds.add(view.id)
        views.push({ ...view, sourceId: source.id })
      }
    }
  }
  for (const view of browserViews) {
    if (diskIds.has(view.id) || view.sourceId) continue
    views.push(view)
  }
  return byTitle(views)
}

export async function saveView(view: ViewDefinition, workspaceId: string): Promise<ViewDefinition> {
  const sourceId = view.sourceId ?? ''
  const { sourceId: _sourceId, ...definition } = view
  const remoteId = remoteSource(sourceId)
  if (remoteId) {
    const saved = await backendService.saveView(useBackendStore().profile, remoteId, definition)
    rememberRemote(sourceId, saved)
    return { ...saved, sourceId }
  }
  if (isTauriDesktop() && sourceId) {
    const saved = await invoke<ViewDefinition>('save_workspace_view', {
      sourceId,
      view: definition,
    })
    return { ...saved, sourceId }
  }
  const next = { ...view, id: view.id || `view_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`, sourceId: '' }
  const views = readBrowser(workspaceId).filter((item) => item.id !== next.id)
  views.push(next)
  writeBrowser(workspaceId, views)
  return next
}

export async function updateViewMembers(view: ViewDefinition, patch: ViewMembersPatch, workspaceId: string): Promise<ViewDefinition> {
  const sourceId = view.sourceId ?? ''
  const remoteId = remoteSource(sourceId)
  if (remoteId) {
    const saved = await backendService.updateViewMembers(useBackendStore().profile, remoteId, view.id, patch)
    rememberRemote(sourceId, saved)
    return { ...saved, sourceId }
  }
  if (isTauriDesktop() && sourceId) {
    const saved = await invoke<ViewDefinition>('update_workspace_view_members', { sourceId, viewId: view.id, patch })
    return { ...saved, sourceId }
  }
  const current = readBrowser(workspaceId).find((item) => item.id === view.id) ?? view
  return saveView(patchViewMembers(current, patch), workspaceId)
}

export async function deleteView(view: ViewDefinition, workspaceId: string) {
  const remoteId = remoteSource(view.sourceId ?? '')
  if (remoteId) {
    await backendService.deleteView(useBackendStore().profile, remoteId, view.id)
    rememberRemote(view.sourceId!, undefined, view.id)
    return
  }
  if (isTauriDesktop() && view.sourceId) {
    await invoke('delete_workspace_view', { sourceId: view.sourceId, viewId: view.id })
  }
  writeBrowser(workspaceId, readBrowser(workspaceId).filter((item) => item.id !== view.id))
}
