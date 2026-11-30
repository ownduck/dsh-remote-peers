// 冒烟：节点 SSH 的 SFTP —— 目录列举、下载、三档权限的写入拦截与放行。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const stateDir = join(tmpdir(), 'rp-sftp-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })

// 下载用例要自己造一个文件：SFTP 的根就是 DSH 注册表里的默认工作区。
const readFileOf = (root) => join(root, 'probe-read.txt')
let readFile = ''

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
apply(ctx, { listenHost: '127.0.0.1', listenPort: 35777, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36230 })

const call = async (endpoint, payload = {}) => {
  const result = await handler(endpoint, payload, undefined)
  if (result?.ok !== true) throw new Error(`${endpoint}: ${result?.error?.message}`)
  return result.value
}

const status = await call('ssh/status')
console.log('默认权限:', status.access, '| 根:', status.root)
mkdirSync(status.root, { recursive: true })
readFile = readFileOf(status.root)
writeFileSync(readFile, 'hello-read')
await call('ssh/enable')
const token = readFileSync(join(stateDir, 'token'), 'utf8').trim()

const { Client } = await import('ssh2')
const connect = async () => {
  const client = new Client()
  await new Promise((res, rej) => {
    client.once('ready', res)
    client.once('error', rej)
    client.connect({ host: '127.0.0.1', port: 36230, username: 'dsh', password: token })
  })
  return { client, sftp: await new Promise((res, rej) => client.sftp((err, value) => (err ? rej(err) : res(value)))) }
}

const { client, sftp } = await connect()

// 命令通道的起始目录必须和 SFTP 的 `/` 是同一个（默认工作区）。
const execCwd = await new Promise((res, rej) => {
  client.exec('Write-Output $PWD.Path', (error, channel) => {
    if (error) return rej(error)
    let out = ''
    channel.on('data', (chunk) => { out += chunk.toString() })
    channel.on('close', () => res(out.trim()))
    channel.stderr.on('data', () => {})
    return undefined
  })
})
console.log('exec 起始目录:', execCwd, '| 与根一致:', execCwd.toLowerCase() === status.root.toLowerCase())

// 交互 shell 必须回显输入并打印 `PS path>` 提示符，否则客户端看着像卡死。
const shellOut = await new Promise((res) => {
  client.shell({ term: 'xterm' }, (error, channel) => {
    if (error) return res(`failed:${error.message}`)
    let out = ''
    channel.on('data', (chunk) => { out += chunk.toString() })
    channel.write('pwd\r')
    setTimeout(() => { channel.write('exit\r') }, 900)
    setTimeout(() => res(out), 1600)
    return undefined
  })
})

// Ctrl+C 必须能打断跑着的命令并回到提示符（Windows 上靠杀掉子进程实现）。
const shellIntOut = await new Promise((res) => {
  client.shell({ term: 'xterm' }, (error, channel) => {
    if (error) return res(`failed:${error.message}`)
    let out = ''
    channel.on('data', (chunk) => { out += chunk.toString() })
    setTimeout(() => { channel.write('Start-Sleep -Seconds 30\r') }, 100)
    setTimeout(() => { channel.write('\x03') }, 900)
    setTimeout(() => { channel.write('exit\r') }, 1600)
    setTimeout(() => res(out), 2200)
    return undefined
  })
})
console.log('shell 回显+提示符:', JSON.stringify(shellOut.replace(/\r/g, '\\r').slice(0, 160)))
console.log('Ctrl+C 中断长命令:', JSON.stringify(shellIntOut.replace(/\r/g, '\\r').slice(0, 200)))

const list = await new Promise((res, rej) => sftp.readdir('/', (e, items) => (e ? rej(e) : res(items))))
console.log('主目录条目数:', list.length, '| 前三个:', list.slice(0, 3).map((item) => item.filename))

const readme = await new Promise((res, rej) => sftp.readFile('/probe-read.txt', (e, data) => (e ? rej(e) : res(data))))
console.log('读 /probe-read.txt:', readme.toString())

const denied = await new Promise((res) => sftp.writeFile('/probe-new.txt', 'x', (e) => res(e === undefined || e === null ? 'WROTE' : 'denied')))
console.log('仅可查看档写入:', denied)

const escape = await new Promise((res) => sftp.readdir('/../Windows', (e) => res(e === undefined || e === null ? 'LEAKED' : 'blocked')))
console.log('越界 /../Windows:', escape)

// 切到工作区内修改：可写，但仍锁在主目录。
await call('ssh/access', { mode: 'workspace' })
const wrote = await new Promise((res) => sftp.writeFile('/probe-new.txt', 'hello-sftp', (e) => res(e === undefined || e === null ? 'WROTE' : `failed:${e.message}`)))
console.log('工作区档写入:', wrote)
const roundTrip = await new Promise((res) => sftp.readFile('/probe-new.txt', (e, data) => res(e ? `failed:${e.message}` : data.toString())))
console.log('回读:', roundTrip)
const mkdir = await new Promise((res) => sftp.mkdir('/probe-dir', (e) => res(e ? `failed:${e.message}` : 'MKDIR')))
console.log('工作区档建目录:', mkdir)
const stillJailed = await new Promise((res) => sftp.writeFile('/../Windows/probe.txt', 'x', (e) => res(e ? 'blocked' : 'LEAKED')))
console.log('工作区档越界写:', stillJailed)

// 完全权限：越界可写（写到临时目录外仍然在用户主目录内，这里只验证不再拦）。
await call('ssh/access', { mode: 'full' })
const fullPath = 'C:/Windows/Temp/dsh-sftp-probe.txt'
const fullWrite = await new Promise((res) => sftp.writeFile(fullPath, 'ok', (e) => res(e ? `failed:${e.message}` : 'WROTE')))
console.log('完全权限写系统临时目录:', fullWrite)

await new Promise((res) => sftp.unlink('/probe-new.txt', () => res()))
await new Promise((res) => sftp.rmdir('/probe-dir', () => res()))
client.end()
await call('ssh/disable')
rmSync(readFile, { force: true })
rmSync(stateDir, { recursive: true, force: true })
process.exit(0)
