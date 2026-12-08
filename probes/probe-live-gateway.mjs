// 真机冒烟：用真实网络参数以「加入方」身份进网，验证节点表由内核推导（跑完即退网）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, gatewayTokenOf } from '../index.mjs'

const from = 'F:\\data\\var\\dsh\\remote-peers\\gateway.json'
const real = JSON.parse(readFileSync(from, 'utf8'))
const corePath = 'F:\\data\\var\\dsh\\remote-peers\\easytier\\2.6.4\\easytier-core.exe'
if (!existsSync(corePath)) { console.log('内核不在，跳过真机冒烟'); process.exit(0) }

const stateDir = join(tmpdir(), `rp-live-${process.pid}`)
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
for (const file of ['state.json', 'gateway.json', 'peers.json']) {
  const path = join('F:\\data\\var\\dsh\\remote-peers', file)
  if (existsSync(path)) copyFileSync(path, join(stateDir, file))
}
writeFileSync(join(stateDir, 'modes.json'), JSON.stringify({ active: 'gateway' }))
// 内核复用已下载的那份，别为冒烟再拉 33MB。
symlinkSync('F:\\data\\var\\dsh\\remote-peers\\easytier', join(stateDir, 'easytier'), 'junction')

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
apply(ctx, { listenHost: '127.0.0.1', listenPort: 36421, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36422 })
const call = async (method, payload) => {
  const result = await handler(method, payload ?? {}, undefined)
  if (result?.error) throw new Error(`${method}: ${result.error.message}`)
  return result?.value
}

// 内核路径写在 stateDir 之外的产物里，这里直接塞进 gateway.json 之前用 settings 落盘。
await call('gateway/join', {
  code: `DSHG1-${Buffer.from(JSON.stringify({
    v: 1,
    net: real.network.name,
    secret: real.network.secret,
    relay: real.relay,
    me: { id: 'probe', name: 'wuxiao', vip: real.vip },
  }), 'utf8').toString('base64url')}`,
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let status = await call('gateway/status')
let peers = []
for (let attempt = 0; attempt < 25; attempt += 1) {
  await sleep(1000)
  status = await call('gateway/status')
  peers = (await call('peers/list')).peers
  if (peers.some((peer) => peer.via === 'gateway')) break
}
const derived = gatewayTokenOf(real.network.secret)
console.log('本机虚拟地址:', status.vip, '| 内核:', status.phase, '| 监听:', (await call('status')).port)
console.log('内核看到的节点:', (status.online ?? []).map((row) => `${row.host} ${row.vip}`).join(' | ') || '（空）')
console.log('对端记录:', peers.map((peer) => `${peer.name} ${peer.host}:${peer.port} ${peer.via ?? 'lan'} 口令长度 ${String(peer.token).length}`).join(' | ') || '（空）')
const forged = peers.filter((peer) => peer.via === 'gateway')
if (forged.length === 0) throw new Error('内核看得见节点，但节点表没推导出来')
if (forged.some((peer) => peer.token !== derived)) throw new Error('节点口令不是 secret 派生的值')
if (forged.some((peer) => peer.port !== 37500 + Number(peer.gateway.vip.split('/')[0].split('.').pop()))) throw new Error('转发口没按虚拟地址约定')
const get = await fetch(`http://127.0.0.1:${(await call('status')).port}/remote-peers/hello`, {
  headers: { 'x-dsh-lan-token': derived },
}).catch(() => undefined)
console.log('用派生口令访问本机监听口:', get?.status ?? '连接失败')
await call('gateway/disable')
console.log('已退网')
process.exit(get?.ok === true ? 0 : 1)
