const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {execFileSync} = require('node:child_process')
const {send} = require('./memory-fabric-hook.cjs')
const windows = process.platform === 'win32'

test('delivers a stop event to a local MemoryMcp endpoint', async t => {
  const server = require('node:http').createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.end(JSON.stringify({path:req.url, method:req.method, event:JSON.parse(body)}))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const event = {hook_event_name:'stop', conversation_id:'test'}
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp'
  assert.deepEqual(await send(event, {url}), {path:'/hooks/cursor', method:'POST', event})
})

test('retries connection failures once and never replays an uncertain POST', async () => {
  const connection = {url:'http://localhost:8097/mcp'}
  let calls = 0
  await send({}, connection, async url => {
    assert.equal(url.pathname, '/hooks/cursor')
    if (!calls++) throw Object.assign(Error('timeout'), {retryable:true})
  })
  assert.equal(calls, 2)
  calls = 0
  await assert.rejects(send({}, connection, async () => { calls++; throw Error('sent') }))
  assert.equal(calls, 1)
  await assert.rejects(send({}, {url:'http://example.com/mcp'}))
})

test('fresh install and repeat upgrade preserve unrelated entries and migrate curl', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'Cursor test '))
  t.after(() => fs.rmSync(home, {recursive:true, force:true}))
  const dir = path.join(home, '.cursor')
  fs.mkdirSync(dir)
  const mcp = path.join(dir, 'mcp.json')
  const hooks = path.join(dir, 'hooks.json')
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
  const run = (...args) => windows
    ? execFileSync('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File',
        path.join(__dirname,'install-cursor.ps1'),'-CursorDir',dir,...args])
    : execFileSync('bash', [path.join(__dirname,'install-cursor.sh'),...args], {env:{...process.env,HOME:home}})
  const other = {command:'echo keep'}
  fs.writeFileSync(mcp, JSON.stringify({mcpServers:{other}}))
  fs.writeFileSync(hooks, JSON.stringify({version:1,hooks:{stop:[other]}}))
  const base = 'http://localhost:8097'
  run(...(windows ? ['-Url',base,'-Key','sk-mem-test'] : ['--url',base,'--key','sk-mem-test']))
  const original = fs.readFileSync(mcp,'utf8')
  assert.equal(read(mcp).mcpServers['agent-memory'].headers['X-Memory-User-Key'],'sk-mem-test')
  const legacy = read(hooks)
  legacy.hooks.stop = [other,{command:'curl -s -m 15 '+base+'/hooks/cursor'}]
  fs.writeFileSync(hooks,JSON.stringify(legacy))
  const upgrade = () => run(windows ? '-Upgrade' : '--upgrade')
  upgrade()
  upgrade()
  assert.equal(fs.readFileSync(mcp,'utf8'),original)
  const result = read(hooks).hooks
  assert.equal(Object.keys(result).length,6)
  assert.deepEqual(result.stop[0],other)
  for (const items of Object.values(result)) {
    assert.equal(items.filter(h => h.command.includes('memory-fabric-hook.cjs')).length,1)
  }
  assert.equal(result.stop.length,2)
  assert.doesNotMatch(JSON.stringify(result), /sk-mem-test|curl -s/)
  run(windows ? '-Uninstall' : '--uninstall')
  assert.deepEqual(read(mcp).mcpServers,{other})
  assert.deepEqual(read(hooks).hooks.stop,[other])
  const bridge = {env:{MEMORY_CONNECTION:JSON.stringify({url:base+'/',headers:{}})}}
  fs.writeFileSync(mcp,JSON.stringify({mcpServers:{'memory-fabric':bridge}}))
  upgrade()
  assert.deepEqual(read(mcp).mcpServers,{'memory-fabric':bridge})
  assert.match(read(hooks).hooks.stop[1].command,/run memory-fabric$/)
})
