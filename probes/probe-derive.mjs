// 冒烟：端口与口令的约定 —— 同网两端算出同一个数，不再互相公告。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, forwardPortOf, gatewayPortOf, gatewayTokenOf, vipIndex } from '../index.mjs'

const stateDir = join(tmpdir(), 'rp-derive-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
writeFileSync(join(stateDir, 'modes.json'), JSON.stringify({ active: 'lan' }))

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
apply(ctx, { listenHost: '127.0.0.1', listenPort: 36411, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36412 })

const token = readFileSync(join(stateDir, 'token'), 'utf8').trim()
const base = 'http://127.0.0.1:36411'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
for (let attempt = 0; attempt < 40; attempt += 1) {
  try {
    if ((await fetch(`${base}/remote-peers/hello`, { headers: { 'x-dsh-lan-token': token } })).ok) break
  } catch { /* 还没监听 */ }
  await sleep(200)
}

// 1) 端口约定：虚拟地址末段唯一决定端口
const pairs = [['10.126.126.1', 37001, 37501], ['10.126.126.166', 37166, 37666], ['10.126.126.20', 37020, 37520]]
for (const [vip, wantListen, wantForward] of pairs) {
  const listen = gatewayPortOf(vip)
  const forward = forwardPortOf(vip)
  console.log(`${vip}: 索引 ${vipIndex(vip)} | 插件端口 ${listen} | 转发口 ${forward}`)
  if (listen !== wantListen || forward !== wantForward) throw new Error(`${vip} 的端口约定不符`)
}
if (gatewayPortOf('10.126.126.1') === gatewayPortOf('10.126.126.166')) throw new Error('不同虚拟地址算出了同一端口')

// 2) 口令派生：同 secret 必然同值，且与实例私钥无关
const a = gatewayTokenOf('secret-A')
const b = gatewayTokenOf('secret-A')
const c = gatewayTokenOf('secret-B')
console.log('派生口令:', a, '| 长度', a.length)
if (a !== b) throw new Error('同 secret 两次派生不一致')
if (a === c) throw new Error('不同 secret 派生出了同一把口令')
if (a.length !== 43) throw new Error(`派生口令长度应为 43，实际 ${a.length}`)
if (a === token) throw new Error('派生口令不该等于实例私钥')

// 3) 公告端点已经删掉：这套机制不再需要任何消息
for (const path of ['/remote-peers/announce', '/remote-peers/roster']) {
  const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'x-dsh-lan-token': token }, body: '{}' })
  console.log(`${path}: ${response.status}`)
  if (response.status !== 404) throw new Error(`${path} 仍然存在`)
}

// 4) 局域网方式的口令没被带偏：仍认实例私钥
const hello = await fetch(`${base}/remote-peers/hello`, { headers: { 'x-dsh-lan-token': token } })
console.log('局域网 hello:', hello.status)
if (!hello.ok) throw new Error('局域网方式的口令校验被改坏了')

const status = (await handler('status', {}, undefined)).value
console.log('实例:', status.instanceId.slice(0, 8), '| 监听:', status.listen?.port ?? status.port ?? '-')
console.log('约定式端口/口令: 通过')
process.exit(0)
