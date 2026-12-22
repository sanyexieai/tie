// Optional compatibility layer for an HTTP server whose installed CLI predates
// playbooks. Preserve the primary CLI's responses and never replay a write.
export async function appendPlaybooks(message, result, run) {
  if (!result) return
  const method = message.method
  const name = method === 'tools/call' && message.params?.name
  const request = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params })
  let saved
  try {
    if (method === 'tools/list' && Array.isArray(result.tools) && !result.tools.some(t => t.name === 'tie_playbook')) {
      const list = await run(request('tools/list'))
      const tool = list.result?.tools?.find(t => t.name === 'tie_playbook')
      if (tool) result.tools.push(tool)
      return
    }
    if (name !== 'tie_write' && name !== 'tie_view_resolve') return
    const content = result.content?.find(c => c.type === 'text')
    if (!content) return
    const value = JSON.parse(content.text)
    if (value.playbooks || value.playbookWarning) return
    if (name === 'tie_write') {
      if (!value.page?.id || !value.page.tags?.length) return
      saved = { content, value }
      // Strip the original request, document body, password and unrelated fields.
      const { id, title, tags, parentId, updatedAt, deletedAt } = value.page
      const report = await run({ id, title, tags, parentId, updatedAt, deletedAt }, 'playbook-receipt')
      if (report.error) throw new Error('Playbook receipt unavailable')
      if (report.playbooks) value.playbooks = report.playbooks
      if (report.playbookWarning) value.playbookWarning = report.playbookWarning
    } else {
      const id = value.view?.id
      if (!id) return
      const response = await run(request('tools/call', { name, arguments: { id } }))
      if (response.result?.isError) return
      const report = JSON.parse(response.result.content[0].text)
      if (report.playbooks) value.playbooks = report.playbooks
    }
    if (value.playbooks || value.playbookWarning) content.text = JSON.stringify(value)
  } catch {
    if (saved) {
      saved.value.playbookWarning = '原记录已保存，复用检查未完成。请用 tie_playbook 查询，不要重写原记录。'
      saved.content.text = JSON.stringify(saved.value)
    }
  }
}
