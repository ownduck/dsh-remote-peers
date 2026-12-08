// 冒烟：端口与口令的硬约定 —— 虚拟地址末段唯一决定每一条通道的端口，口令由网络密钥派生，
// 两端算得出同一个数，不靠谁上报给谁。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, gatewayPortOf, gatewayTokenOf, sshForwardPortOf, sshListenPortOf, syncForwardPortOf, vipIndex } from '../index.mjs'

const stateDir = join(tmpdir(), 'rp-derive-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
const secret = 'derive-probe-secret-0123456789'
writeFileSync(join(stateDir, 'gateway.json'), JSON.stringify({
  enabled: true,
  role: 'host',
  network: { name: 'dsh-remote-derive', secret },
  vip: '10.126.126.1',
  // 探针不真起内核（那会去拉 33MB 包）：指一个立刻退出的程序，避开自动下载。
  corePath: process.execPath,
}))
writeFileSync(join(stateDir, 'modes.json'), JSON.stringify({ active: 'gateway' }))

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
apply(ctx, { listenHost: '127.0.0.1', stateDir, allowedCidrs: ['127.0.0.0/8'] })

const token = gatewayTokenOf(secret)
const base = 'http://127.0.0.1:20001'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let listening = false
for (let attempt = 0; attempt < 40; attempt += 1) {
  try {
    if ((await fetch(`${base}/remote-peers/hello`, { headers: { 'x-dsh-lan-token': token } })).ok) { listening = true; break }
  } catch { /* 还没监听 */ }
  await sleep(200)
}
if (!listening) throw new Error('虚拟地址 .1 的监听口没起来（应当是 20001）')

// 1) 段位表：虚拟地址末段唯一决定每一条通道的端口
const cases = [
  ['10.126.126.1', 1],
  ['10.126.126.166', 166],
  ['10.126.126.20', 20],
]
for (const [vip, index] of cases) {
  const plugin = gatewayPortOf(vip)
  const sshListen = sshListenPortOf(vip)
  const sshForward = sshForwardPortOf(vip)
  const syncForward = syncForwardPortOf(vip)
  console.log(`${vip}: 索引 ${vipIndex(vip)} | 插件 ${plugin} | SSH 监听 ${sshListen} | SSH 转发 ${sshForward} | 同步转发 ${syncForward}`)
  if (plugin !== 20000 + index) throw new Error(`${vip} 的插件口不符：${plugin}`)
  if (sshListen !== 20300 + index) throw new Error(`${vip} 的 SSH 监听口不符：${sshListen}`)
  if (sshForward !== 21200 + index) throw new Error(`${vip} 的 SSH 转发口不符：${sshForward}`)
  if (syncForward !== 21500 + index) throw new Error(`${vip} 的同步转发口不符：${syncForward}`)
}
if (gatewayPortOf('10.126.126.1') === gatewayPortOf('10.126.126.166')) throw new Error('不同虚拟地址算出了同一端口')
// 非法地址一律报错，不再悄悄退化成 0（空串曾经会算成 0）。
for (const bad of ['', 'abc', '10.126.126', '10.126.126.']) {
  try {
    vipIndex(bad)
    throw new Error(`非法虚拟地址 ${JSON.stringify(bad)} 竟然算出了端口`)
  } catch (error) {
    if (!String(error?.message ?? '').includes('虚拟地址不合法')) throw error
  }
}

// 2) 口令派生：同 secret 必然同值
const a = gatewayTokenOf(secret)
const b = gatewayTokenOf(secret)
const c = gatewayTokenOf('another-secret')
console.log('派生口令:', a, '| 长度', a.length)
if (a !== b) throw new Error('同 secret 两次派生不一致')
if (a === c) throw new Error('不同 secret 派生出了同一把口令')
if (a.length !== 43) throw new Error(`派生口令长度应为 43，实际 ${a.length}`)

// 3) 错误口令被拒
const wrong = await fetch(`${base}/remote-peers/hello`, { headers: { 'x-dsh-lan-token': 'x'.repeat(43) } })
if (wrong.status !== 401) throw new Error(`错误口令应当 401，实际 ${wrong.status}`)

// 4) 公告端点早就删了：这套机制不再需要任何消息
for (const path of ['/remote-peers/announce', '/remote-peers/roster']) {
  const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'x-dsh-lan-token': token }, body: '{}' })
  console.log(`${path}: ${response.status}`)
  if (response.status !== 404) throw new Error(`${path} 仍然存在`)
}

const status = (await handler('status', {}, undefined)).value
console.log('实例:', status.instanceId.slice(0, 8), '| 监听:', status.port, '| 版本:', status.version)
if (Number(status.port) !== 20001) throw new Error(`status 报的监听口应是 20001，实际 ${status.port}`)
console.log('约定式端口/口令: 通过')
rmSync(stateDir, { recursive: true, force: true })
process.exit(0)
