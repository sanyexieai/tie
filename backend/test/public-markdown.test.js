import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { markdownToHtml } from '../public/share/markdown.js'

describe('public share markdown', () => {
  it('escapes raw html and keeps only web or in-share links', () => {
    const html = markdownToHtml('# 标题\n\n正文 <script>alert(1)</script>\n\n[站内](tie://page/pg_web_child)\n\n[危险](javascript:alert(1))\n\n[网站](https://example.com)', (id) => id === 'pg_web_child' ? `#${id}` : null)
    assert.match(html, /<h1>标题<\/h1>/)
    assert.match(html, /&lt;script&gt;/)
    assert.doesNotMatch(html, /<script>/)
    assert.match(html, /<a href="#pg_web_child">站内<\/a>/)
    assert.doesNotMatch(html, /javascript:/)
    assert.match(html, /<a href="https:\/\/example.com">网站<\/a>/)
  })
})