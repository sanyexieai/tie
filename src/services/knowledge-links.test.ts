import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BackendProfile } from './backend'
import { connectPublication, linkedCopy, setLinkState, synchronizePublication, type LinkRun } from './knowledge-links'
import { mergeBase, mergeText } from './knowledge-merge'
const profile: BackendProfile = { endpoint:'https://tie.example.test', accessToken:'test', refreshToken:null,
  accessExpiresAt:null, user:{ id:'a', email:'', name:'Alice', createdAt:'' } }
const receipt = { status:'saved' as const, opId:crypto.randomUUID(), pageId:'pg_remote' }
const stored = new Map<string,string>()
beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', {
    getItem:(id:string) => stored.get(id) ?? null, setItem:(id:string,v:string) => stored.set(id,v), removeItem:(id:string) => stored.delete(id),
  })
})
afterEach(() => vi.unstubAllGlobals())

function fixture() {
  const page = { id:'pg_source', storageSourceId:'src_local_private_alice', updatedAt:'1', title:'private-title', markdown:'first\nsecond\nthird' }
  let revision = 1
  let remote = { userId:'a',workspaceId:'ws_team',version:1,pageId:receipt.pageId,title:page.title,markdown:page.markdown,
    revision:'1'.repeat(64),audience:'a'.repeat(64) }
  const write = vi.fn((title:string,markdown:string) => {remote = { ...remote, title, markdown, revision: String(++revision).repeat(64) }})
  const request = vi.fn(async (_profile:BackendProfile, url:string, options:RequestInit = {}) => {
    expect(url).toBe('/api/v1/workspaces/ws_team/knowledge/links/' + receipt.opId)
    if (options.method === 'PUT') {
      expect(options.headers).toEqual({ 'If-Match': JSON.stringify(remote.revision) })
      const body = JSON.parse(String(options.body))
      expect(Object.keys(body).sort()).toEqual(['markdown','title'])
      write(body.title,body.markdown)
    }
    return {...remote}
  })
  const run:LinkRun = { profile,page,check:()=>{},apply:async value=>{Object.assign(page,value)},request:request as unknown as LinkRun['request'] }
  return {page,run,request,write,get remote(){return remote}, start:()=>connectPublication(run,'ws_team',receipt)}
}

it('merges disjoint line changes in either direction and refuses overlapping replacements and competing inserts',async()=>{
  const local={title:'T',markdown:'A\nB\nC\nD'}
  const base=await mergeBase(local)
  for (const [left,right,want] of [
    ['A\nD','x\nA\nB\nC\nD','x\nA\nD'],
    ['A\nB\nC\nD\nE','A\nQ\nC\nD','A\nQ\nC\nD\nE'],
    ['B\nC\nD','A\nB\nC','B\nC'],
    ['A\nx\nB\nC\nD','A\ny\nB\nC\nD',null],
    ['A\nX\nD','A\nB\nY\nD',null],
    ['A\nB\nY\nD','A\nB\nY\nD','A\nB\nY\nD'],
  ] as const) {
    const a={...local,markdown:left},b={...local,markdown:right}
    for(const value of [await mergeText(base,a,b),await mergeText(base,b,a)])expect(value?.markdown??null).toBe(want)
  }
  expect(await mergeText(base,{...local,title:'x'},{...local,title:'y'})).toBeNull()
})
it('requires identical initial copies, stores no body, and refuses another scope',async()=>{
  const f=fixture()
  f.remote.markdown='redacted'
  await expect(f.start()).rejects.toThrow(/副本/)
  f.remote.markdown=f.page.markdown
  await f.start()
  expect(JSON.stringify([...stored])).not.toMatch(/private-title|first|second|third/)
  expect(linkedCopy({...profile,endpoint:'https://other'},f.page)).toBeNull()
  expect(linkedCopy({...profile,user:{...profile.user!,id:'other'}},f.page)).toBeNull()
  f.page.markdown='C:\\Users\\fixture'
  f.request.mockClear()
  await expect(synchronizePublication(f.run)).rejects.toThrow(/路径/)
  expect(f.request).not.toHaveBeenCalled()
})
it('persists independent changes, blocks stale resolutions and allows a deliberate merge',async()=>{
  const f=fixture()
  await f.start()
  f.page.markdown='FIRST\nsecond\nthird'
  f.write('published','first\nsecond\nTHIRD')
  expect((await synchronizePublication(f.run)).action).toBe('merge')
  expect(f.page.title).toBe('published')
  expect(f.page.markdown).toBe('FIRST\nsecond\nTHIRD')
  expect(f.remote.markdown).toBe(f.page.markdown)
  f.page.markdown='left'
  f.write('published','right')
  const result=await synchronizePublication(f.run)
  expect(result.state).toBe('conflict')
  expect(f.remote.markdown).toBe('right')
  const value={title:'resolved',markdown:'both'}
  f.write('published','other')
  await expect(synchronizePublication(f.run,{value,review:result.review!})).rejects.toThrow(/对照/)
  const review=(await synchronizePublication(f.run)).review!
  await synchronizePublication(f.run,{value,review})
  expect(f.page.markdown).toBe('both')
  expect(f.remote.markdown).toBe('both')
  expect((await synchronizePublication(f.run)).action).toBe('same')
})
it('stops when paused, unlinked, receiving a stale reply or the reader set changes',async()=>{
  const f=fixture()
  await f.start()
  f.page.title='updated'
  f.remote.audience='b'.repeat(64)
  await expect(synchronizePublication(f.run)).rejects.toThrow(/读者/)
  f.remote.audience='a'.repeat(64)
  f.request.mockImplementationOnce(async()=>{
    setLinkState(profile,f.page,'pause')
    return {...f.remote}
  })
  await expect(synchronizePublication(f.run)).rejects.toThrow(/设置/)
  expect((await synchronizePublication(f.run)).state).toBe('paused')
  expect(f.write).not.toHaveBeenCalled()
  setLinkState(profile,f.page,'remove')
  expect((await synchronizePublication(f.run)).state).toBe('idle')
})
