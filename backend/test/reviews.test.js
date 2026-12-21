import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { mergeReviewEntries, readReviews, reviewsFile, saveMergedReviews } from '../src/reviews.js'

test('review lock contention can delay acquisition but never repeats a committed write', t => {
  const before = process.env.TIE_DATA_DIR
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tie-review-contention-'))
  process.env.TIE_DATA_DIR = directory
  t.after(() => {
    if (before == null) delete process.env.TIE_DATA_DIR
    else process.env.TIE_DATA_DIR = before
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const workspace = 'ws_lock', id = 'pg_lock'
  const target = reviewsFile(workspace, id)
  const lock = target.replace(/\.json$/, '.lock')
  const open = fs.openSync
  const errors = process.platform === 'win32' ? ['EEXIST', 'EACCES', 'EPERM'] : ['EEXIST']
  let acquired = 0
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file === lock && flags === 'wx') {
      if (errors.length) throw Object.assign(new Error('lock busy'), { code: errors.shift() })
      acquired++
    }
    return open(file, flags, ...args)
  })
  const entry = { id: 'chg_one', kind: 'change', pageId: id }
  saveMergedReviews(workspace, id, [entry])
  assert.equal(acquired, 1)
  assert.deepEqual(readReviews(workspace, id).entries, [entry])
  assert.equal(fs.existsSync(lock), false)
  errors.push(...Array(12).fill('EACCES'))
  assert.throws(() => saveMergedReviews(workspace, id, [{ ...entry, id: 'chg_two' }]), { code: 'EACCES' })
  assert.equal(acquired, 1)
  assert.deepEqual(readReviews(workspace, id).entries, [entry])
})

test('review merge keeps both clients and lets a decision win', () => {
  const merged = mergeReviewEntries(
    [{ id: 'rv_a', kind: 'version', status: 'open', actor: '另一端', at: '2026-01-01T00:00:00.000Z', markdown: '甲' }],
    [
      { id: 'rv_a', kind: 'version', status: 'final', actor: '甲机', at: '2026-01-01T00:00:00.000Z', markdown: '甲' },
      { id: 'rv_b', kind: 'version', status: 'dropped', actor: '乙机', at: '2026-01-02T00:00:00.000Z', markdown: '乙' },
      { id: 'op_1', kind: 'opinion', status: 'open', actor: '甲机', at: '2026-01-03T00:00:00.000Z', body: '这里改一下' },
    ],
  )
  assert.equal(merged.find((item) => item.id === 'rv_a').status, 'final')
  assert.equal(merged.find((item) => item.id === 'rv_a').actor, '甲机')
  assert.equal(merged.find((item) => item.id === 'rv_b').markdown, '乙')
  assert.equal(merged.find((item) => item.id === 'op_1').body, '这里改一下')
})
