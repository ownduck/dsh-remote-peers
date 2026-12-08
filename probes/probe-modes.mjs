// 冒烟：连接方式只剩跨域网关；没有内核时启用/加入都被拦住，网关关掉就不再监听。
// 用假 connection 满足 apply 依赖；状态目录隔离，跑完清掉。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../index.mjs'
import { check, equal, finish } from './_check.mjs'

const stateDir = join('F:\\data\\var\\dsh\\remote-peers', 'modetest')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
// 口令由网络密钥派生，所以要先入网：没有网就没有口令，也就没有监听。
writeFileSync(join(stateDir, 'gateway.json'), JSON.stringify({
  enabled: false,
  role: 'host',
  network: { name: 'dsh-remote-modetest', secret: 'modetest-secret-0123456789' },
  vip: '10.126.126.20',
}))

let handler
const ctx = {
  typertGateway: { wireStream: async function* () {} },
  logger: Object.assign(() => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }), {}),
  get: () => undefined,
  connection: {
    createPeer: () => ({ dispose: async () => {} }),
    createSharedFetchHandler: () => async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
    rpc: { handle: (scope, fn) => { handler = fn } },
  },
  effect: (fn) => fn(),
}

apply(ctx, { listenHost: '127.0.0.1', stateDir, allowedCidrs: ['127.0.0.0/8'] })

const call = async (endpoint, payload = {}) => handler(endpoint, payload, undefined)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
await wait(400)

const initial = await call('status')
check('开局网关没开', initial.value.active === '')
check('开局不监听', initial.value.listening === false)

// 没有内核时启用必须被拦住，而不是偷偷下 33MB 或直接起失败。
const enableBlocked = await call('gateway/enable')
check('未下载内核时启用被拦', enableBlocked.ok === false)
check('拦截原因是内核未下载', String(enableBlocked.error?.message ?? '').includes('内核'))

const joinBlocked = await call('gateway/join', { code: 'DSHG1-xx' })
check('未下载内核时加入被拦', joinBlocked.ok === false)
check('拦截原因是内核未下载', String(joinBlocked.error?.message ?? '').includes('内核'))

// 局域网那条路已经没有了：端点不存在。
const lanGone = await call('lan/enable')
check('lan/enable 端点已删除', lanGone.ok === false)

rmSync(stateDir, { recursive: true, force: true })
finish()
