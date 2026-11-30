// 冒烟：加入方向建网方公告自己 —— 建网方节点表随即出现该节点，重喊不重复。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const stateDir = join(tmpdir(), 'rp-announce-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
// 监听只在启用某种方式后才打开；这里用局域网档，只为把 HTTP 端点亮。
writeFileSync(join(stateDir, 'modes.json'), JSON.stringify({ active: 'lan' }))

let handler
const ctx = {
  typertGateway: { wireStream: async function* () {} },
  logger: Object.assign((scope) => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }), {}),
  get: () => undefined,
  connection: {
    createPeer: () => ({ dispose: async () => {} }),
    createSharedFetchHandler: () => async () => new Response('{"ok":true}'),
    rpc: { handle: (_scope, fn) => { handler = fn } },
  },
  effect: (fn) => fn(),
}
apply(ctx, { listenHost: '127.0.0.1', listenPort: 36399, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36411 })

const token = readFileSync(join(stateDir, 'token'), 'utf8').trim()
const base = 'http://127.0.0.1:36399'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

for (let attempt = 0; attempt < 40; attempt += 1) {
  try {
    const hello = await fetch(`${base}/remote-peers/hello`, { headers: { 'x-dsh-lan-token': token } })
    if (hello.ok) break
  } catch { /* 还没监听 */ }
  await sleep(200)
}

const post = (path, body, withToken = true) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(withToken ? { 'x-dsh-lan-token': token } : {}) },
  body: JSON.stringify(body),
})

const guest = { id: 'probe-guest', name: 'CHINAMI-GMLCIL5', vip: '10.126.126.166', port: 35776, token: 'guest-token-0123456789abcdef' }

const first = await post('/remote-peers/announce', guest)
const firstBody = await first.json()
console.log('公告 HTTP:', first.status, '| 名单:', firstBody.nodes.map((node) => `${node.name}@${node.vip}:${node.port}`).join(' , '))
if (first.status !== 200) throw new Error('公告被拒')
if (firstBody.nodes.length !== 2) throw new Error(`名单应含本机与来客两条，实际 ${firstBody.nodes.length}`)

const again = await post('/remote-peers/announce', guest)
const againBody = await again.json()
console.log('重喊 HTTP:', again.status, '| 名单条数:', againBody.nodes.length)
if (againBody.nodes.length !== 2) throw new Error('重喊后名单变了（重复登记）')

const status = await handler('status', {}, undefined)
const peers = (await handler('peers/list', {}, undefined)).value.peers
const guestRow = peers.find((entry) => entry.id === 'probe-guest')
console.log('节点表:', peers.map((entry) => `${entry.name} ${entry.host}:${entry.port} ${entry.via}`).join(' , '))
if (guestRow === undefined || guestRow.via !== 'gateway') throw new Error('节点表没记下来客')
if (guestRow.host !== '127.0.0.1' || !(guestRow.port > 0)) throw new Error('来客没有落在本地转发口（内核无 TUN，虚拟地址不可直连）')
if (guestRow.gateway.vip !== '10.126.126.166') throw new Error('来客的虚拟地址丢了')

const roster = await (await fetch(`${base}/remote-peers/roster`, { headers: { 'x-dsh-lan-token': token } })).json()
if (roster.nodes.length !== 2) throw new Error('roster 接口与公告口径不一致')

// 建网方推名单：一次推两条，接收方各自落地，不必两两互喊。
const pushed = await post('/remote-peers/roster', {
  nodes: [
    { id: 'probe-guest', name: 'CHINAMI-GMLCIL5', vip: '10.126.126.166', port: 35776, token: 'guest-token-0123456789abcdef' },
    { id: 'probe-guest-2', name: 'NODE-C', vip: '10.126.126.77', port: 35776, token: 'guest-token-0123456789abcdef' },
  ],
})
const pushedBody = await pushed.json()
const afterPush = (await handler('peers/list', {}, undefined)).value.peers
console.log('推送 HTTP:', pushed.status, '|', JSON.stringify(pushedBody), '| 节点数:', afterPush.length)
if (pushed.status !== 200 || afterPush.length !== 2) throw new Error('推送名单没有全部落地')

const bad = await post('/remote-peers/announce', { id: 'x', vip: '', port: 0, token: 'short' })
console.log('坏公告 HTTP:', bad.status)

const anon = await post('/remote-peers/announce', guest, false)
console.log('无口令 HTTP:', anon.status, '| 本机:', status.value.instanceId.slice(0, 8))

console.log('自报 instanceId:', status.value.instanceId, '| 节点数:', peers.length)
console.log('公告闭环: 通过')
process.exit(0)
