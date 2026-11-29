// 冒烟：只跑 Host 面的 SSH 本机状态探测（只读，不改系统任何东西）。
// 用假 connection 满足 apply 的依赖，状态目录固定到临时目录，避免碰到活状态。
import { mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const stateDir = process.env.RP_SSH_STATE ?? join(tmpdir(), 'rp-ssh-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })

let handler
const ctx = {
  typertGateway: { wireStream: async function* () {} },
  logger: Object.assign((scope) => ({
    info: (...args) => console.log(`[${scope}]`, ...args),
    warn: (...args) => console.warn(`[${scope}]`, ...args),
    debug: () => {},
    error: (...args) => console.error(`[${scope}]`, ...args),
  }), {}),
  get: () => undefined,
  connection: {
    createPeer: () => ({ dispose: async () => {} }),
    createSharedFetchHandler: () => async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    rpc: { handle: (scope, fn) => { handler = fn } },
  },
  effect: (fn) => fn(),
}

apply(ctx, { listenHost: '127.0.0.1', listenPort: 35778, stateDir, allowedCidrs: ['127.0.0.0/8'] })

const result = await handler('ssh/status', {}, undefined)
if (result?.ok !== true) {
  console.error('ssh/status 失败:', result?.error)
  process.exit(1)
}
const value = result.value
console.log(JSON.stringify({
  supported: value.supported,
  platform: value.platform,
  detected: value.detected,
  installed: value.installed,
  running: value.running,
  serviceExists: value.serviceExists,
  source: value.source,
  version: value.version,
  port: value.port,
  listening: value.listening,
  configExists: value.configExists,
  firewallManaged: value.firewallManaged,
  firewallOpenSSH: value.firewallOpenSSH,
  hostKey: (value.hostKey ?? '').length > 0,
  user: value.user,
  elevated: value.elevated,
  addresses: value.addresses,
}, null, 2))

// 同一个状态也要能从对端 HTTP 面读到（面板之外，对端插件就是这么问的）。
// 这条路由挂在局域网 API 端口上，所以先开监听再问。
await handler('lan/enable', {}, undefined)
const token = readFileSync(join(stateDir, 'token'), 'utf8').trim()
const response = await fetch('http://127.0.0.1:35778/remote-peers/ssh/status', { headers: { 'x-dsh-lan-token': token } })
const payload = await response.json()
console.log('HTTP 状态端点:', response.status, '| type:', payload.type, '| installed:', payload.installed, '| running:', payload.running)
await handler('lan/disable', {}, undefined)
rmSync(stateDir, { recursive: true, force: true })
process.exit(0)
