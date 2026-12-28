// Shared Cursor installer and hook transport. No credentials in hook commands.
const fs = require('node:fs')
const path = require('node:path')
const https = require('node:https')
const http = require('node:http')

function post(url, headers, body, connectMs) {
  return new Promise((resolve, reject) => {
    const tls = url.protocol === 'https:'
    const req = (tls ? https : http).request(url, {
      method: 'POST', agent: false,
      headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': body.length }
    }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { data += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw Error('HTTP ' + res.statusCode)
          resolve(JSON.parse(data))
        } catch (err) { reject(err) }
      })
    })
    let sent = false
    const timer = setTimeout(() => req.destroy(Error('connect timeout')), connectMs)
    req.on('socket', socket => socket.once(tls ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer)
      if (req.destroyed) return
      sent = true
      req.setTimeout(22000, () => req.destroy(Error('response timeout')))
      req.end(body)
    }))
    req.on('error', err => {
      clearTimeout(timer)
      reject(Object.assign(err, { retryable: !sent }))
    })
  })
}

async function send(event, connection, request = post) {
  const url = endpoint(connection.url)
  const body = Buffer.from(JSON.stringify(event))
  try {
    return await request(url, connection.headers, body, 4000)
  } catch (err) {
    // Never replay an event that may already have reached the server.
    if (!err.retryable) throw err
    return request(url, connection.headers, body, 5000)
  }
}


function endpoint(value) {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw Error('Expected HTTPS or loopback HTTP')
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '') + '/hooks/cursor'
  return url
}

function read(file, fallback) {
  if (!fs.existsSync(file)) return fallback
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
  return raw ? JSON.parse(raw) : fallback
}

function connectionFor(servers, name) {
  const entry = servers[name]
  if (entry?.env?.MEMORY_CONNECTION) return JSON.parse(entry.env.MEMORY_CONNECTION)
  return entry
}

function write(file, data, backup = true) {
  const tmp = file + '.tmp-' + process.pid
  fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 })
  if (backup && fs.existsSync(file)) {
    const copy = file + '.bak-' + Date.now() + '-' + process.pid
    fs.writeFileSync(copy, fs.readFileSync(file), { flag: 'wx', mode: 0o600 })
  }
  fs.renameSync(tmp, file)
}

const events = ['sessionStart', 'beforeSubmitPrompt', 'postToolUse',
  'postToolUseFailure', 'afterAgentResponse', 'stop']

function install(dir, options) {
  const file = path.join(dir, 'mcp.json')
  const config = read(file, {})
  const servers = config.mcpServers ??= {}
  const hooksFile = path.join(dir, 'hooks.json')
  const settings = read(hooksFile, {})
  settings.version ??= 1
  const hooks = settings.hooks ??= {}
  const helper = path.join(dir, 'memory-fabric-hook.cjs')
  const name = servers['agent-memory'] || !servers['memory-fabric'] ? 'agent-memory' : 'memory-fabric'
  const previous = connectionFor(servers, name)
  const upgrade = options.mode === 'upgrade'
  const remove = options.mode === 'uninstall'
  if (upgrade && !previous?.url) throw Error('No existing Memory Fabric connection')
  let command
  if (remove) {
    delete servers['agent-memory']
  } else {
    if (!upgrade) {
      const url = endpoint(options.url)
      url.pathname = url.pathname.replace(/\/hooks\/cursor$/, '/mcp')
      const headers = {}
      if (options.key) {
        if (!options.key.startsWith('sk-mem-')) throw Error('Invalid memory key')
        headers['X-Memory-User-Key'] = options.key
      }
      if (options.agent) headers['X-Memory-Agent-Id'] = options.agent
      if (options.token) headers.Authorization = 'Bearer ' + options.token
      if (!options.key && !options.token) throw Error('Missing credentials')
      servers['agent-memory'] = { url: url.href, headers }
    }
    const selected = upgrade ? name : 'agent-memory'
    endpoint(connectionFor(servers, selected).url)
    const quote = value => {
      if (process.platform !== 'win32') return "'" + value.replaceAll("'", "'\\''") + "'"
      if (/["%\r\n]/.test(value)) throw Error('Unsupported Windows path')
      return '"' + value.replaceAll('\\', '/') + '"'
    }
    const node = process.platform === 'win32' ? 'node' : quote(process.execPath)
    command = node + ' --use-system-ca ' + quote(helper) + ' run ' + selected
  }
  const targets = [previous?.url, servers['agent-memory']?.url].filter(Boolean)
    .map(value => endpoint(value).href)
  for (const event of events) {
    hooks[event] = (hooks[event] || []).filter(({command = ''}) =>
      !command.includes('memory-fabric-hook.cjs') &&
      !(/^curl(?:\.exe)?\s/.test(command) && targets.some(url => command.includes(url))))
    if (!remove) hooks[event].push({ command, timeout: 38 })
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!remove && path.resolve(__filename) !== helper) write(helper, fs.readFileSync(__filename), false)
  if (!upgrade) write(file, JSON.stringify(config, null, 2) + '\n')
  write(hooksFile, JSON.stringify(settings, null, 2) + '\n')
  console.log(remove ? 'Removed Memory Fabric hooks and agent-memory entry.' :
    'Installed six Memory Fabric hooks. Restart Cursor to apply.')
}

async function main() {
  const [mode, arg] = process.argv.slice(2)
  if (mode === 'run') {
    const config = read(path.join(__dirname, 'mcp.json'), {})
    const connection = connectionFor(config.mcpServers, arg)
    const event = JSON.parse(fs.readFileSync(0, 'utf8'))
    console.log(JSON.stringify(await send(event, connection)))
  } else if (['install', 'upgrade', 'uninstall'].includes(mode)) {
    install(path.resolve(arg), {mode, url: process.env.MF_URL, key: process.env.MF_KEY,
      agent: process.env.MF_AGENT, token: process.env.MF_TOKEN})
  } else throw Error('Unknown action')
}

if (require.main === module) main().catch(err => {
  console.error('Memory Fabric failed:', err.code || err.name,
    err.message?.startsWith('No existing') ? err.message : '')
  process.exitCode = 1
})
module.exports = { send, install }
