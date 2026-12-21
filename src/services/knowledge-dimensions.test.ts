import { expect, it } from 'vitest'
import { dimensionTag, displayTag, matchesDimensions, parseDimension } from './knowledge-dimensions'

it('organizes one page by several independent dimensions and retains ordinary labels', () => {
  const tags = ['team:开发', 'account:alice', 'device:PC-1', 'project:Tie', '区域:华南', '正文']
  expect(matchesDimensions(tags, ['project:tie', 'device:pc-1', 'team:开发', 'account:alice'])).toBe(true)
  expect(matchesDimensions(tags, ['project:tie', 'account:bob'])).toBe(false)
  expect(displayTag('device:PC-1')).toBe('设备 · PC-1')
  expect(displayTag('区域:华南')).toBe('区域 · 华南')
  expect(displayTag('正文')).toBe('# 正文')
  expect(parseDimension('op:release')).toBeNull()
  expect(dimensionTag('project', 'bad tag')).toBeNull()
  expect(dimensionTag('team', ' 研发 ')).toBe('team:研发')
})
