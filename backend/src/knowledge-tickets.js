import { randomUUID } from 'node:crypto'
import { memberRole } from './access.js'

// Ephemeral references must not become valid again after someone leaves and rejoins.
export const pending = new Map()
export function forget(id) {
  clearTimeout(pending.get(id)?.timer)
  pending.delete(id)
}
export function remember(record) {
  if (pending.size >= 1000) forget(pending.keys().next().value)
  const id = randomUUID()
  const timer = setTimeout(() => forget(id), Math.max(1, record.expires - Date.now()))
  timer.unref()
  pending.set(id, { ...record, timer })
  return id
}
export function dropRemovedReaders(workspaces) {
  if (!pending.size) return
  const current = new Map(workspaces.map(row => [row.id, row]))
  for (const [id, row] of pending) {
    if (!memberRole(current.get(row.workspace), row.user)) forget(id)
  }
}
