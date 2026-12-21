import { containsCredential, unsafeMetadata } from './knowledge-safety'
import { computed, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { useWorkspaceStore } from '@/stores/workspace'
import { useBackendStore } from '@/stores/backend'
import { pickAccountWorkspace } from './browser-backend'
import { backendRequest, type BackendProfile } from './backend'
import { isPrivateSourceId, isTemporaryStorageSourceId } from './storage-identity'
import type { StorageSource } from '@/types'

export interface KnowledgeEntity {
  id: string
  name: string
  kind: string
  visibility: 'private' | 'workspace'
  editable: boolean
  revision: string
}
export interface PageBinding { pageId: string; entityIds: string[]; revision: string }
export interface KnowledgeCatalog { entities: KnowledgeEntity[]; bindings: PageBinding[]; emptyRevision: string }
interface NativeSnapshot { catalog: KnowledgeCatalog; revision: string }
export interface Directory {
  nativeRevision?: string
  sourceId: string
  workspaceId?: string
  scope: string
  catalog: KnowledgeCatalog
}

export const relationKinds = new Map([
  ['team', '团队'], ['account', '账号'], ['device', '设备'], ['project', '项目'],
  ['platform', '平台'], ['environment', '环境'], ['type', '类型'],
])

export function knowledgeScope(profile: BackendProfile) {
  return JSON.stringify([profile.endpoint.trim().replace(/\/+$/, ''), profile.accessToken ? profile.user?.id : null])
}

export function readDeviceCatalog(scope: string): KnowledgeCatalog {
  const raw = localStorage.getItem(scope)
  if (!raw) return { entities: [], bindings: [], emptyRevision: 'new' }
  const value = JSON.parse(raw) as KnowledgeCatalog
  if (!Array.isArray(value.entities) || !Array.isArray(value.bindings)) throw new Error('本地关联记录格式无效')
  return value
}

// No local page, original path or personal alias is included in a remote request.
export function editDeviceCatalog(directory: Directory, action: 'create' | 'rename' | 'link' | 'organize', id: string,
  body: Record<string, unknown>, revision?: string) {
  if (directory.workspaceId) throw new Error('不能在本地替换服务器关系')
  const data: KnowledgeCatalog = directory.nativeRevision
    ? JSON.parse(JSON.stringify(directory.catalog))
    : readDeviceCatalog(directory.scope)
  const name = String(body.name ?? '').trim()
  if (name.length > 80 || containsCredential(name)) throw new Error('请使用不含凭据的简短名称')
  const changed = () => { throw new Error('关联已变化，请重新加载后修改') }
  if (action === 'create') {
    if (!name || !relationKinds.has(String(body.kind))) throw new Error('请填写名称和维度')
    data.entities.push({ id: crypto.randomUUID(), name, kind: String(body.kind), editable: true,
      visibility: 'private', revision: crypto.randomUUID() })
  } else if (action === 'rename') {
    const existing = data.entities.find(item => item.id === id)
    if (!existing || existing.revision !== revision || !name) return changed()
    existing.name = name
    existing.revision = crypto.randomUUID()
  } else if (action === 'organize') {
    const { from, to, keep, pages } = body
    const source = data.entities.find(row => row.id === from && row.kind === 'project')
    const target = data.entities.find(row => row.id === to && row.kind === 'project')
    if (!source || !target || source.id === target.id || source.visibility !== target.visibility ||
        source.revision !== body.fromRevision || target.revision !== body.toRevision || typeof keep !== 'boolean'
        || !Array.isArray(pages) || !pages.length || pages.length > 200) return changed()
    const selected = new Set<string>()
    for (const row of pages) {
      const current = data.bindings.find(b => b.pageId === row.pageId)
      if (!current || selected.has(row.pageId) || current.revision !== row.revision || !current.entityIds.includes(source.id)) return changed()
      selected.add(row.pageId)
      const ids = new Set(current.entityIds)
      ids.add(target.id)
      if (!keep) ids.delete(source.id)
      current.entityIds = [...ids]
      current.revision = crypto.randomUUID()
    }
  } else {
    const previous = data.bindings.find(item => item.pageId === id)
    if ((previous?.revision ?? data.emptyRevision) !== revision) return changed()
    const ids = new Set(previous?.entityIds ?? [])
    for (const item of (body.add ?? []) as string[]) {
      if (!data.entities.some(e => e.id === item)) return changed()
      ids.add(item)
    }
    for (const item of (body.remove ?? []) as string[]) ids.delete(item)
    data.bindings = data.bindings.filter(item => item.pageId !== id)
    if (ids.size) data.bindings.push({ pageId: id, entityIds: [...ids], revision: crypto.randomUUID() })
  }
  if (!directory.nativeRevision) localStorage.setItem(directory.scope, JSON.stringify(data))
  return data
}

export function useKnowledgeCatalog() {
  const store = useWorkspaceStore()
  const backend = useBackendStore()
  const scope = computed(() => knowledgeScope(backend.profile))
  const directories = ref<Directory[]>([])
  const busy = ref(false)
  const notice = ref('')
  let generation = 0

  watch([scope, () => backend.workspaces.map(w => [w.id, w.role, w.ownerId].join(':')).join(',')], () => {
    generation++
    directories.value = []
    busy.value = false
    notice.value = ''
  }, { flush: 'sync' })

  async function load(sources: StorageSource[]) {
    const turn = ++generation
    const profile = { ...backend.profile }
    const account = scope.value
    directories.value = []
    busy.value = true
    notice.value = ''
    try {
      const available = sources.filter(s => s.available !== false && !store.isSharedSourceId(s.id) && !isTemporaryStorageSourceId(s.id))
      const personal = pickAccountWorkspace(backend.workspaces)
      let bindings: Record<string, string> = {}
      if (backend.connected && personal && available.some(s => !isPrivateSourceId(s.id) && (s.kind === 'local' || s.kind === 'smb'))
          && '__TAURI_INTERNALS__' in window) {
        bindings = await invoke<Record<string, string>>('backend_directory_bindings', {
          url: profile.endpoint, userId: profile.user?.id, workspaceId: personal.id,
        }).catch(() => ({})) ?? {}
      }
      if (turn !== generation) return
      const requests = new Map<string, Promise<KnowledgeCatalog>>()
      // A device can add a private alias to a server document without sending the alias to the server.
      // Include the server workspace as well as the source ID, so a rebinding never revives a prior mapping.
      const local: Directory[] = []
      const localErrors: unknown[] = []
      const result = await Promise.allSettled(available.map(async source => {
        const id = source.id
        if (isPrivateSourceId(id) && '__TAURI_INTERNALS__' in window) {
          const snapshot = await invoke<NativeSnapshot>('read_private_relations', { sourceId: id })
          if (!snapshot?.revision || !Array.isArray(snapshot.catalog?.bindings)) {
            throw new Error('当前客户端无法读取本机关联')
          }
          return { sourceId: id, scope: account, nativeRevision: snapshot.revision, catalog: snapshot.catalog }
        }
        const workspaceId = id.startsWith('backend:') ? id.slice('backend:'.length)
          : bindings[id] === 'bound' ? personal?.id : undefined
        if (workspaceId) {
          if (!backend.connected || !backend.workspaces.some(w => w.id === workspaceId)) throw new Error('工作区未验证')
          const key = 'tie-facets-v1:' + JSON.stringify([account, id, workspaceId])
          try { local.push({ sourceId: id, scope: key, catalog: readDeviceCatalog(key) }) }
          catch (error) { localErrors.push(error) }
          if (!requests.has(workspaceId)) requests.set(workspaceId, backendRequest<KnowledgeCatalog>(
            profile, '/api/v1/workspaces/' + encodeURIComponent(workspaceId) + '/knowledge/catalog'))
          const catalog = await requests.get(workspaceId)!
          if (!Array.isArray(catalog?.bindings)) throw new Error('当前服务不支持关联')
          return { sourceId: id, scope: account, workspaceId, catalog }
        }
        if (bindings[id] === 'legacy' || bindings[id] === 'paused' ||
          (backend.connected && personal && '__TAURI_INTERNALS__' in window && !isPrivateSourceId(id) &&
           ['local', 'smb'].includes(source.kind) && !bindings[id])) throw new Error('目录绑定尚未核验')
        const key = 'tie-facets-v1:' + JSON.stringify([account, id])
        return { sourceId: id, scope: key, catalog: readDeviceCatalog(key) }
      }))
      if (turn !== generation) return
      directories.value = [...result.flatMap(r => r.status === 'fulfilled' ? [r.value] : []), ...local]
      if (result.some(r => r.status === 'rejected')) notice.value = '部分工作区未授权或不支持服务器关联，可使用本地关联或普通标签。'
      if (localErrors.length) notice.value = '本地关联记录无法读取，未覆盖原记录。'
    } catch (error) {
      if (turn === generation) notice.value = String(error)
    } finally { if (turn === generation) busy.value = false }
  }

  async function edit(dir: Directory, action: 'create' | 'rename' | 'link' | 'organize', id: string, body: Record<string, unknown>, revision?: string) {
    const turn = generation
    if (busy.value || !directories.value.includes(dir)) return false
    notice.value = ''
    busy.value = true
    try {
      if (dir.nativeRevision) {
        if (dir.scope !== scope.value || !isPrivateSourceId(dir.sourceId)) throw new Error('本机分区已变化')
        const catalog = editDeviceCatalog(dir, action, id, body, revision)
        const result = await invoke<NativeSnapshot>('save_private_relations', {
          sourceId: dir.sourceId, expected: dir.nativeRevision, catalog,
        })
        if (turn !== generation) return false
        if (!result?.revision || !Array.isArray(result.catalog?.bindings)) throw new Error('未收到本机关联保存回执')
        dir.catalog = result.catalog
        dir.nativeRevision = result.revision
      } else if (!dir.workspaceId) {
        dir.catalog = editDeviceCatalog(dir, action, id, body, revision)
      } else {
        if (typeof body.name === 'string' && unsafeMetadata(body.name)) {
          throw new Error('服务器关联名称不能含路径、设备地址或凭据，请使用别名')
        }
        if (dir.scope !== scope.value) throw new Error('账号已变化')
        const profile = { ...backend.profile }
        const base = '/api/v1/workspaces/' + encodeURIComponent(dir.workspaceId)
        const suffix = action === 'organize' ? '/knowledge/project-bindings' : action === 'link' ? '/pages/' + encodeURIComponent(id) + '/bindings'
          : '/knowledge/entities' + (action === 'rename' ? '/' + encodeURIComponent(id) : '')
        await backendRequest(profile, base + suffix, {
          method: action === 'create' || action === 'organize' ? 'POST' : 'PATCH', body: JSON.stringify(body),
          headers: revision ? { 'If-Match': JSON.stringify(revision) } : {},
        })
        if (turn !== generation) return false
        const data = await backendRequest<KnowledgeCatalog>(profile, base + '/knowledge/catalog')
        if (turn !== generation) return false
        dir.catalog = data
      }
      return true
    } catch (error) {
      if (turn === generation) notice.value = error instanceof Error ? error.message : '更新关联失败'
      return false
    } finally { if (turn === generation) busy.value = false }
  }
  return { directories, busy, notice, load, edit, scope }
}
