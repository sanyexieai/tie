import { markdownToHtml } from '/share/markdown.js'

const token = location.pathname.match(/\/s\/([A-Za-z0-9_-]{16,128})\/?$/)?.[1] ?? ''
const app = document.querySelector('#app')

function show(message) {
  app.replaceChildren()
  const p = document.createElement('p')
  p.className = 'empty'
  p.textContent = message
  app.append(p)
}

function bodyMarkdown(markdown, title) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n')
  if (lines[0] === `# ${title}`) return lines.slice(1).join('\n').replace(/^\n/, '')
  return markdown ?? ''
}

function render(doc, page, ids) {
  document.title = page.title || 'Tie 分享'
  app.replaceChildren()
  const layout = document.createElement('div')
  layout.className = doc.pages.length > 1 ? 'layout' : 'layout single'
  if (doc.pages.length > 1) {
    const nav = document.createElement('nav')
    const label = document.createElement('strong')
    label.textContent = doc.title || '分享'
    nav.append(label)
    for (const item of doc.pages) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = item.title || '无标题'
      button.style.paddingLeft = `${0.5 + depth(doc.pages, item.id) * 0.8}rem`
      if (item.id === page.id) button.className = 'on'
      button.addEventListener('click', () => { location.hash = item.id })
      nav.append(button)
    }
    layout.append(nav)
  }
  const article = document.createElement('article')
  const heading = document.createElement('h1')
  heading.textContent = page.title || '无标题'
  article.append(heading)
  const body = document.createElement('div')
  body.className = 'body'
  if (page.encrypted) {
    const locked = document.createElement('p')
    locked.className = 'note'
    locked.textContent = '这是加密页面，网页上不能直接阅读。'
    body.append(locked)
  } else {
    body.innerHTML = markdownToHtml(bodyMarkdown(page.markdown, page.title), (id) => ids.has(id) ? `#${id}` : null)
    body.addEventListener('click', (event) => {
      const link = event.target.closest('a')
      if (!link) return
      const href = link.getAttribute('href') ?? ''
      if (!href.startsWith('#')) return
      const id = decodeURIComponent(href.slice(1))
      if (!ids.has(id)) return
      event.preventDefault()
      location.hash = id
    })
  }
  const note = document.createElement('p')
  note.className = 'note'
  note.textContent = '这是只读网页。要一起编辑，请在 Tie 里登录同一台服务器，并用这个链接加入。'
  article.append(body, note)
  layout.append(article)
  app.append(layout)
}

function depth(pages, id) {
  let count = 0
  let current = pages.find((item) => item.id === id)
  const seen = new Set()
  while (current?.parentId && !seen.has(current.id) && count < 8) {
    seen.add(current.id)
    count += 1
    current = pages.find((item) => item.id === current.parentId)
  }
  return count
}

async function openPage(doc, ids) {
  const requested = decodeURIComponent(location.hash.replace(/^#/, ''))
  const pageId = ids.has(requested) ? requested : doc.rootPageId
  const response = await fetch(`/api/v1/public/shares/${token}/pages/${encodeURIComponent(pageId)}`, { cache: 'no-store' })
  if (!response.ok) { show('这一页已经不能查看'); return }
  render(doc, await response.json(), ids)
}

async function load() {
  if (!token) { show('链接无效'); return }
  const response = await fetch(`/api/v1/public/shares/${token}`, { cache: 'no-store' })
  if (!response.ok) { show('分享不存在或已收回'); return }
  const doc = await response.json()
  const ids = new Set((doc.pages ?? []).map((page) => page.id))
  window.addEventListener('hashchange', () => { void openPage(doc, ids) })
  await openPage(doc, ids)
}

load().catch(() => show('暂时打不开这个分享'))
