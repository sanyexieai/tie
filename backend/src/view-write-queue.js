const pending = new Map()

export async function serializeViewWrite(workspaceId, viewId, operation) {
  const key = `${workspaceId}:${viewId || 'new'}`
  const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(operation)
  pending.set(key, next)
  try { return await next }
  finally { if (pending.get(key) === next) pending.delete(key) }
}
