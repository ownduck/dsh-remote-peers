// 冒烟：内置 SSH 服务端 —— 共享密钥认证 + exec 一条保活命令，全程不需要任何口令/密码。
// 监听口用探针专用端口，状态目录固定到临时目录，跑完即删。
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const stateDir = process.env.RP_EMB_STATE ?? join(tmpdir(), 'rp-ssh-embedded-probe')
const port = Number(process.env.RP_EMB_PORT ?? 36223)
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

apply(ctx, { listenHost: '127.0.0.1', listenPort: 35779, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: port })

const before = await handler('ssh/status', {}, undefined)
console.log('默认是关着的:', before.value.enabled === false, '| 在监听:', before.value.running)
const status = await handler('ssh/enable', {}, undefined)
console.log('开启后:', status.value.running, '| 端口:', status.value.port)
if (status.value.running !== true) throw new Error('节点 SSH 没起来')

const token = readFileSync(join(stateDir, 'token'), 'utf8').trim()
const { Client } = await import('ssh2')
const client = new Client()

await new Promise((resolve, reject) => {
  client.once('ready', resolve)
  client.once('error', reject)
  client.connect({ host: '127.0.0.1', port, username: 'dsh', password: token, readyTimeout: 8000 })
})
console.log('共享密钥认证通过（未使用任何账户密码）')

const run = (command) => new Promise((resolve, reject) => {
  client.exec(command, (error, stream) => {
    if (error) { reject(error); return }
    let stdout = ''
    let stderr = ''
    stream.on('data', (chunk) => { stdout += String(chunk) })
    stream.stderr.on('data', (chunk) => { stderr += String(chunk) })
    stream.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }))
  })
})

const alive = await run('echo dsh-alive')
console.log('保活命令:', JSON.stringify(alive))
const list = await run('Write-Output "files: $((Get-ChildItem | Measure-Object).Count)"')
console.log('第二条命令:', JSON.stringify(list))

const wrong = new Client()
const rejected = await new Promise((resolve) => {
  wrong.once('ready', () => resolve('ready'))
  wrong.once('error', () => resolve('rejected'))
  wrong.connect({ host: '127.0.0.1', port, username: 'dsh', password: 'wrong-token', readyTimeout: 8000 })
  setTimeout(() => resolve('timeout'), 6000)
})
console.log('错误口令:', rejected)

client.end()
wrong.end()
await handler('lan/disable', {}, undefined)
rmSync(stateDir, { recursive: true, force: true })
process.exit(0)
