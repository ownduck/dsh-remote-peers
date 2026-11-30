// 冒烟：网关身份 —— 监听口按虚拟地址约定迁移，口令改成 secret 派生。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, gatewayTokenOf } from '../index.mjs'

const stateDir = join(tmpdir(), 'rp-identity-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
writeFileSync(join(stateDir, 'modes.json'), JSON.stringify({ active: 'gateway' }))
writeFileSync(join(stateDir, 'gateway.json'), JSON.stringify({
  enabled: true,
  role: 'host',
  network: { name: 'rp-probe-net', secret: 'probe-secret-0123456789' },
  relay: [],
  vip: '10.126.126.166',
  listenPort: 36415,
  rpcPort: 25899,
  corePath: '',
  forwards: {},
}))

let handler
const ctx = {
  typertGateway: { wireStream: async function* () {} },
  logger: Object.assign(() => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }), {}),
  get: () => undefined,
  connection: {
    createPeer: () => ({ dispose: async () => {} }),
    createSharedFetchHandler: () => async () => new Response('{"ok":true}'),
    rpc: { handle: (_scope, fn) => { handler = fn } },
  },
  effect: (fn) => fn(),
}
apply(ctx, { listenHost: '127.0.0.1', listenPort: 36415, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36416 })

const derived = gatewayTokenOf('probe-secret-0123456789')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let ok = false
for (let attempt = 0; attempt < 40; attempt += 1) {
  try {
    const response = await fetch('http://127.0.0.1:37166/remote-peers/hello', { headers: { 'x-dsh-lan-token': derived } })
    if (response.ok) { ok = true; break }
  } catch { /* 还没迁到约定端口 */ }
  await sleep(200)
}
console.log('虚拟地址 .166 → 监听 37166:', ok)
if (!ok) throw new Error('监听口没有迁到约定端口')

const wrong = await fetch('http://127.0.0.1:37166/remote-peers/hello', { headers: { 'x-dsh-lan-token': 'x'.repeat(43) } })
console.log('错误口令被拒:', wrong.status)
if (wrong.status !== 401) throw new Error('口令没有改为派生值')

const status = (await handler('status', {}, undefined)).value
const gatewayStatus = (await handler('gateway/status', {}, undefined)).value
console.log('状态端口:', status.port, '| 网关虚拟地址:', gatewayStatus.vip ?? '-')
if (String(gatewayStatus.vip) !== '10.126.126.166') throw new Error('网关状态丢了虚拟地址')
if (status.token !== derived) throw new Error('status 没有对外给出派生口令')
console.log('网关身份: 通过')
process.exit(0)
