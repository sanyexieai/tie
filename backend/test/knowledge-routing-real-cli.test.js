import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'

const cli = process.env.TIE_TEST_CLI
test('device notes stay off the wire across writes, lookups and account changes', { skip: !cli, timeout: 90000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tie-knowledge-'))
  const root = path.join(dir, 'workspace')
  fs.mkdirSync(path.join(root, 'pages'), { recursive: true })
  fs.mkdirSync(path.join(root, '.tie'))
  const requests = []
  let fail = false
  const mock = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/health') return res.end(JSON.stringify({ ok: true, mcp: { enabled: true, running: true } }))
    let data = ''
    for await (const part of req) data += part
    requests.push(data)
    if (fail) { res.writeHead(503); res.end('{}'); return }
    const msg = JSON.parse(data)
    const result = msg.params.name === 'tie_write' ? { page: { id: 'cloud' } } : { results: [{ id: 'shared' }] }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: false, content: [{ type: 'text', text: JSON.stringify(result) }] } }))
  })
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve))
  const endpoint = 'http://127.0.0.1:' + mock.address().port
  fs.writeFileSync(path.join(root, '.tie', 'sync.json'), JSON.stringify({ engine:'backend', url:endpoint, workspaceId:'fixture', ownerId:'alice' }))
  const login = userId => fs.writeFileSync(path.join(dir,'backend-session.json'), JSON.stringify({
    userId, endpoint, accessToken:'fixture', accessExpiresAt:'2999-01-01T00:00:00Z', name:userId, email:''
  }))
  const children = []
  t.after(async () => {
    mock.closeAllConnections()
    await new Promise(resolve=>mock.close(resolve))
    for (const child of children) {
      if (child.exitCode == null) {
        const done = new Promise(resolve => child.once('close',resolve))
        child.stdin.end()
        await done
      }
      assert.equal(child.exitCode,0)
    }
    fs.rmSync(dir,{recursive:true,force:true})
  })
  function session(extra = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TIE_')))
    const child = spawn(path.resolve(cli), ['--workspace', root, 'mcp'], {
      env:{...env, NO_PROXY:'127.0.0.1', TIE_APP_DATA:dir, ...extra}, windowsHide:true
    })
    children.push(child)
    child.stderr.pipe(process.stderr,{end:false})
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
    let seq = 0
    return async (name,args={},error=false) => {
      child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:++seq,method:name==='list'?'tools/list':'tools/call',params:{name,arguments:args}})+'\n')
      const {value} = await lines.next()
      assert.ok(value,'MCP process terminated')
      const {result} = JSON.parse(value)
      if(name==='list') return result.tools
      assert.equal(result.isError,error, result.content[0].text)
      return error ? result.content[0].text : JSON.parse(result.content[0].text)
    }
  }
  login('alice')
  const call = session()
  const secretPath = String.raw`C:\code\private-fixture`
  assert.ok((await call('list')).some(t=>t.name==='tie_context'))
  const local = await call('tie_write',{ title:'设备目录',markdown:secretPath,project_id:'tie' })
  assert.equal(local.knowledgeScope,'local')
  assert.equal((await call('tie_get',{scope:'local',id_or_title:local.page.id})).markdown.trim().endsWith(secretPath),true)
  await call('tie_write',{scope:'auto',title:secretPath,markdown:'普通内容',parentId:'remote'},true)
  await call('tie_write',{scope:'local', title:'登录',markdown:'api_key=fixture-secret'},true)
  await call('tie_write',{scope:'auto',pageId:'existing',markdown:secretPath},true)
  await call('tie_search',{scope:'all',query:secretPath},true)
  const privateParent=path.join(dir,'knowledge-local')
  const privateRoot=path.join(privateParent,fs.readdirSync(privateParent)[0])
  const relations=path.join(dir,'knowledge-relations')
  fs.mkdirSync(relations,{recursive:true})
  const alias=(id,name)=>({id,name,kind:'device',visibility:'private',editable:true,revision:'seed'})
  const snapshot={entities:[alias('office','pc-unique-alias'),alias('other','pc-different'),alias('machine',secretPath)],
    bindings:[{pageId:local.page.id,entityIds:['office'],revision:'link'}],emptyRevision:'new'}
  fs.writeFileSync(path.join(relations,'src_local_private_'+path.basename(privateRoot)+'.json'),JSON.stringify(snapshot))
  const aliases=await call('tie_local_catalog',{scope:'local'})
  assert.deepEqual(aliases.entities.map(e=>e.name),['pc-unique-alias','pc-different'])
  const selected=await call('tie_context',{scope:'local',task:'设备目录',localGroups:[['office']]})
  assert.equal(selected.results.length,1)
  assert.equal(selected.results[0].id,local.page.id)
  assert.equal(selected.workspace,undefined)
  const unselected=await call('tie_search',{scope:'local',query:'设备目录',localGroups:[['other']]})
  assert.deepEqual(unselected.results,[])
  for(const scope of ['cloud','all',undefined]){
    await call('tie_context',{scope,task:'设备目录',localGroups:[['office']]},true)
    await call('tie_local_catalog',{scope},true)
  }
  await call('tie_search',{scope:'local',localGroups:[['missing']]},true)
  const binding=spawnSync(path.resolve(cli),['--workspace',privateRoot,'sync','--backend-url',endpoint,'--backend-workspace','fixture'],{
    env:{...process.env,TIE_APP_DATA:dir},encoding:'utf8',windowsHide:true,timeout:8000,
  })
  assert.equal(binding.error,undefined)
  assert.notEqual(binding.status,0)
  assert.match(binding.stderr,/仅保存在当前设备/)
  assert.equal(fs.existsSync(path.join(privateRoot,'.tie','sync.json')),false)
  assert.equal(requests.length,0)
  const result = await call('tie_write',{scope:'split',title:'构建',project_id:'tie',markdown:'先检查版本',localMarkdown:secretPath})
  assert.equal(result.local.knowledgeScope,'local')
  assert.equal(result.cloud.page.id,'cloud')
  const sent = JSON.parse(requests[0]).params.arguments
  assert.deepEqual(sent,{title:'构建',tags:['project:tie'],markdown:'先检查版本'})
  const normal = await call('tie_context',{task:'构建',project_id:'tie'})
  assert.deepEqual(normal.results.map(r=>r.knowledgeScope),['cloud'])
  const ctx = await call('tie_context',{scope:'all',task:'构建',project_id:'tie'})
  assert.deepEqual(ctx.results.map(r=>r.knowledgeScope),['local','cloud'])
  assert.equal((await call('tie_search',{scope:'local',project_id:'another'})).results.length,0)
  assert.equal((await call('tie_knowledge_review')).modified,false)
  const dims={project:'tie',team:'research',account:'alice',device:'office-pc',region:'east'}
  const tagged=await call('tie_write',{title:'设备说明',markdown:'通用配置',dimensions:dims})
  assert.equal(tagged.knowledgeScope,'local')
  const match=await call('tie_search',{scope:'local',dimensions:dims})
  assert.deepEqual(match.results.map(p=>p.id),[tagged.page.id])
  assert.deepEqual((await call('tie_search',{scope:'local',dimensions:{...dims,team:'other'}})).results,[])
  const published=await call('tie_write',{scope:'cloud',title:'设备说明',markdown:'用户选择同步的设备说明',dimensions:dims})
  assert.equal(published.knowledgeScope,'cloud')
  assert.ok(JSON.parse(requests.at(-1)).params.arguments.tags.includes('device:office-pc'))
  fail=true
  const partial=JSON.parse(await call('tie_write',{scope:'split',title:'发布',project_id:'tie',markdown:'验证签名',localMarkdown:secretPath},true))
  assert.equal(partial.cloud.state,'unconfirmed')
  assert.ok(partial.local.page.id)
  assert.ok(requests.every(r=>!r.includes('private-fixture') && !r.includes('localMarkdown')))
  assert.deepEqual(fs.readdirSync(path.join(root,'pages')),[])
  const beforeSwitch=session()
  await beforeSwitch('list')
  login('bob')
  await beforeSwitch('tie_search',{scope:'local'},true)
  await call('tie_search',{scope:'local'},true)
  const count=requests.length
  await call('tie_tree',{},true)
  await call('tie_get',{id_or_title:'old'},true)
  assert.equal(requests.length,count)
  const localOnly=session({TIE_MCP_LOCAL_ONLY:'1'})
  await localOnly('tie_tree',{},true)
  const bob=session()
  assert.equal((await bob('tie_search',{scope:'local'})).results.length,0)
  assert.deepEqual((await bob('tie_local_catalog',{scope:'local'})).entities,[])
  const server=session({TIE_MCP_VIA:'http'})
  await server('tie_local_catalog',{scope:'local'},true)
  assert.ok(!(await server('list')).some(t=>t.name==='tie_local_catalog'))
  await server('tie_get',{scope:'local',id_or_title:local.page.id},true)
  await server('tie_write',{title:'private',markdown:secretPath},true)
  assert.ok(!(await server('list')).some(t=>t.name==='tie_knowledge_review'))
  await server('tie_write',{scope:'cloud',title:'设备说明',markdown:'用户选择同步',dimensions:dims})
  const remote=await server('tie_context',{scope:'cloud',task:'设备说明',dimensions:{project:'tie',device:'office-pc'}})
  assert.equal(remote.results.length,1)
  assert.equal(remote.results[0].knowledgeScope,'cloud')
  await server('tie_write',{scope:'cloud',title:'隐私',markdown:'token=secret-fixture'},true)
  const token=session({TIE_MCP_TOKEN:'test'})
  await token('tie_search',{scope:'local'},true)
})
