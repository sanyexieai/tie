function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function safeHref(href, pageHref) {
  if (href.startsWith('tie://page/')) return pageHref(href.slice('tie://page/'.length))
  try {
    const protocol = new URL(href, 'https://tie.invalid/').protocol
    if (protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' || protocol === 'tel:') return href
  } catch { /* 不认识的地址只保留文字 */ }
  return null
}

function inlineFormat(text, pageHref) {
  let out = escapeHtml(text)
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>')
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, href) => {
    const target = safeHref(href, pageHref)
    return target ? `<a href="${target}">${label}</a>` : label
  })
  return out
}

export function markdownToHtml(markdown, pageHref = () => null) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n')
  const html = []
  let inCode = false
  let codeLines = []
  let listType = null
  const closeList = () => {
    if (listType) {
      html.push(`</${listType}>`)
      listType = null
    }
  }
  for (const line of lines) {
    if (line.startsWith('```')) {
      if (inCode) {
        html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
        codeLines = []
        inCode = false
      } else {
        closeList()
        inCode = true
      }
      continue
    }
    if (inCode) {
      codeLines.push(line)
      continue
    }
    const image = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(line.trim())
    if (image) {
      closeList()
      const src = safeHref(image[2], () => null)
      html.push(src && (src.startsWith('http:') || src.startsWith('https:'))
        ? `<img alt="${escapeHtml(image[1])}" src="${escapeHtml(src)}">`
        : `<p>${escapeHtml(image[1])}</p>`)
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      closeList()
      html.push(`<h${heading[1].length}>${inlineFormat(heading[2], pageHref)}</h${heading[1].length}>`)
      continue
    }
    const ul = /^[-*]\s+(.+)$/.exec(line)
    if (ul) {
      if (listType !== 'ul') {
        closeList()
        html.push('<ul>')
        listType = 'ul'
      }
      html.push(`<li>${inlineFormat(ul[1], pageHref)}</li>`)
      continue
    }
    const ol = /^\d+\.\s+(.+)$/.exec(line)
    if (ol) {
      if (listType !== 'ol') {
        closeList()
        html.push('<ol>')
        listType = 'ol'
      }
      html.push(`<li>${inlineFormat(ol[1], pageHref)}</li>`)
      continue
    }
    if (!line.trim()) {
      closeList()
      continue
    }
    closeList()
    html.push(line.startsWith('> ')
      ? `<blockquote><p>${inlineFormat(line.slice(2), pageHref)}</p></blockquote>`
      : `<p>${inlineFormat(line, pageHref)}</p>`)
  }
  if (inCode) html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
  closeList()
  return html.join('\n')
}
