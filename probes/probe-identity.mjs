// 冒烟：网关身份 —— 监听口按虚拟地址约定迁移，口令改成 secret 派生。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, gatewayTokenOf } from '../index.mjs'
import { check, equal, finish } from './_check.mjs'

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
check('虚拟地址 .166 迁到约定端口 37166', ok)

const wrong = await fetch('http://127.0.0.1:37166/remote-peers/hello', { headers: { 'x-dsh-lan-token': 'x'.repeat(43) } })
equal('错误口令被拒', wrong.status, 401)

const status = (await handler('status', {}, undefined)).value
const gatewayStatus = (await handler('gateway/status', {}, undefined)).value
equal('网关虚拟地址', String(gatewayStatus.vip), '10.126.126.166')
equal('监听端口随虚拟地址派生', Number(status.port), 37166)
equal('status 对外给的是派生口令', status.token, derived)
finish()
