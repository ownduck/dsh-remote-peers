// 端到端：两个插件实例互相建联 → 点「连接」直接进入对端内置 SSH 通道 → 保活命令回包。
// 全程没有任何用户名/密码：认证用的就是两边本来就共享的 LAN 密钥。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const root = join(tmpdir(), 'rp-ssh-link-probe')
rmSync(root, { recursive: true, force: true })
const dirA = join(root, 'a')
const dirB = join(root, 'b')
mkdirSync(dirA, { recursive: true })
mkdirSync(dirB, { recursive: true })
// 连接方式在 apply 时就读取，先落盘再挂载。
writeFileSync(join(dirA, 'modes.json'), `${JSON.stringify({ active: 'lan' })}\n`)
writeFileSync(join(dirB, 'modes.json'), `${JSON.stringify({ active: 'lan' })}\n`)

const makeCtx = (slot) => {
  const box = { handler: null }
  const ctx = {
    typertGateway: { wireStream: async function* () {} },
    logger: Object.assign((scope) => ({
      info: (...args) => console.log(`[${slot}:${scope}]`, ...args),
      warn: (...args) => console.warn(`[${slot}:${scope}]`, ...args),
      debug: () => {},
      error: (...args) => console.error(`[${slot}:${scope}]`, ...args),
    }), {}),
    get: () => undefined,
    connection: {
      createPeer: () => ({ dispose: async () => {} }),
      createSharedFetchHandler: () => async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
      rpc: { handle: (_scope, fn) => { box.handler = fn } },
    },
    effect: (fn) => fn(),
  }
  return { ctx, box }
}

const a = makeCtx('A')
const b = makeCtx('B')
apply(a.ctx, { listenHost: '127.0.0.1', listenPort: 35780, stateDir: dirA, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36224 })
apply(b.ctx, { listenHost: '127.0.0.1', listenPort: 35781, stateDir: dirB, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36225 })

const call = async (who, endpoint, payload = {}) => {
  const result = await who.box.handler(endpoint, payload, undefined)
  if (result?.ok !== true) throw new Error(`${endpoint}: ${result?.error?.message ?? '失败'} | ${result?.error?.code ?? ''}`)
  return result.value
}

const tokenB = readFileSync(join(dirB, 'token'), 'utf8').trim()
const tokenA = readFileSync(join(dirA, 'token'), 'utf8').trim()

// 两边都开局域网监听（节点列表只呈现已启用方式下的节点）。
await call(b, 'lan/enable')
await call(a, 'lan/enable')

// A 把 B 记成节点。
const saved = await call(a, 'peers/upsert', { name: 'node-b', host: '127.0.0.1', port: 35781, token: tokenB })
const peerId = saved.saved

const peerStatus = await call(a, 'ssh/peerStatus', { id: peerId })
console.log('对端状态:', JSON.stringify({
  reachable: peerStatus.reachable,
  embeddedRunning: peerStatus.embeddedRunning,
  embeddedPort: peerStatus.embeddedPort,
  systemRunning: peerStatus.running,
}))

const session = await call(a, 'ssh/connect', { id: peerId })
console.log('连接结果:', JSON.stringify({ mode: session.mode, host: session.host, port: session.port, user: session.username }))
if (session.mode !== 'embedded') throw new Error('没有走内置通道')

const alive = await call(a, 'ssh/exec', { sessionId: session.sessionId })
console.log('保活:', JSON.stringify(alive))
if (alive.ok !== true || !alive.stdout.includes('dsh-alive')) throw new Error('保活命令没有回包')

const second = await call(a, 'ssh/exec', { sessionId: session.sessionId, command: 'Write-Output "B:$((Get-Location).Path)"' })
console.log('对端第二条命令:', JSON.stringify(second))

await call(a, 'ssh/close', { sessionId: session.sessionId })
await call(a, 'lan/disable')
await call(b, 'lan/disable')
console.log('A token 未被用于认证（只用于节点记录）:', tokenA !== tokenB)
rmSync(root, { recursive: true, force: true })
process.exit(0)
