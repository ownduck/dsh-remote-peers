// 冒烟：连接方式单开关（局域网 / 跨域网关二选一）与「内核未下载」拦截。
// 用假 connection 满足 apply 依赖；状态目录隔离，跑完清掉。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

apply(ctx, { listenHost: '127.0.0.1', listenPort: 35779, stateDir, allowedCidrs: ['127.0.0.0/8'] })

const call = async (endpoint, payload = {}) => handler(endpoint, payload, undefined)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
await wait(400)

const initial = await call('status')
check('初始未启用任何一种方式', initial.value.active === '')
check('初始未监听', initial.value.listening === false)

const lanOn = await call('lan/enable')
equal('启用后方式是 lan', lanOn.value.active, 'lan')
check('启用后已监听', lanOn.value.listening === true)
check('监听端口非 0', Number(lanOn.value.port) > 0)

// 没有内核时网关必须被拦住，而不是偷偷下 33MB 或直接起失败。
const joinBlocked = await call('gateway/join', { code: 'DSHG1-xx' })
check('未下载内核时加入被拦', joinBlocked.ok === false)
check('拦截原因是内核未下载', String(joinBlocked.error?.message ?? '').includes('内核'))

const lanOff = await call('lan/disable')
check('关闭后方式是空', lanOff.value.active === '')
check('关闭后已停止监听', lanOff.value.listening === false)

const saved = JSON.parse(readFileSync(join(stateDir, 'modes.json'), 'utf8'))
equal('方式落盘是空', saved.active, '')

rmSync(stateDir, { recursive: true, force: true })
finish()
