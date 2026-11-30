// 冒烟：真实 OpenSSH 的 scp/sftp 打到内置服务端 —— 上传不重复、下载一致、结束不挂。
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const stateDir = join(tmpdir(), 'rp-scp-probe')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })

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
apply(ctx, { listenHost: '127.0.0.1', listenPort: 35778, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36240 })

const call = async (endpoint, payload = {}) => {
  const result = await handler(endpoint, payload, undefined)
  if (result?.ok !== true) throw new Error(`${endpoint}: ${result?.error?.message}`)
  return result.value
}

const status = await call('ssh/status')
mkdirSync(status.root, { recursive: true })
console.log('根:', status.root)
await call('ssh/access', { mode: 'workspace' })
await call('ssh/enable')
const token = readFileSync(join(stateDir, 'token'), 'utf8').trim()

// OpenSSH 客户端用公钥登录，避免 SSH_ASKPASS 在 Windows 上要 .exe 的坑
const env = { ...process.env }
const run = (exe, args, label, ms = 15000) => new Promise((resolve) => {
  const child = spawn(exe, args, { env })
  let err = ''
  const timer = setTimeout(() => { child.kill(); resolve({ label, code: 'timeout', err }) }, ms)
  child.stderr.on('data', (chunk) => { err += chunk.toString() })
  child.stdout.on('data', () => {})
  child.on('close', (code) => { clearTimeout(timer); resolve({ label, code, err: err.trim() }) })
})

const keyFile = join(stateDir, 'probe_key')
const gen = await run('C:\\windows\\System32\\OpenSSH\\ssh-keygen.exe', ['-t', 'ed25519', '-N', '', '-q', '-f', keyFile], 'ssh-keygen', 8000)
if (gen.code !== 0) throw new Error(`ssh-keygen 失败: ${gen.err}`)
await run('C:\\windows\\System32\\icacls.exe', [keyFile, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], 'icacls', 8000)
mkdirSync(join(stateDir, 'ssh'), { recursive: true })
writeFileSync(join(stateDir, 'ssh', 'authorized_keys'), `${readFileSync(`${keyFile}.pub`, 'utf8').trim()}\n`)

const baseArgs = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=8', '-i', keyFile]

const scp = 'C:\\windows\\System32\\OpenSSH\\scp.exe'
const local = join(stateDir, 'src.txt')
const payload = '# scp 冒烟\n第二行\n第三行\n'.repeat(600)
writeFileSync(local, payload, 'utf8')

const up1 = await run(scp, [...baseArgs, '-P', '36240', local, 'dsh@127.0.0.1:/probe-up.txt'], 'scp 上传 #1')
console.log(up1.label, '退出码:', up1.code, up1.err === '' ? '' : `| stderr: ${up1.err}`)
const size1 = statSync(join(status.root, 'probe-up.txt')).size
console.log('落地大小 #1:', size1, '| 本地:', Buffer.byteLength(payload), '| 一致:', size1 === Buffer.byteLength(payload))

const up2 = await run(scp, [...baseArgs, '-P', '36240', local, 'dsh@127.0.0.1:/probe-up.txt'], 'scp 覆盖同名 #2')
console.log(up2.label, '退出码:', up2.code)
const size2 = statSync(join(status.root, 'probe-up.txt')).size
console.log('落地大小 #2:', size2, '| 没有重复追加:', size2 === Buffer.byteLength(payload))

const down = join(stateDir, 'back.txt')
const dn = await run(scp, [...baseArgs, '-P', '36240', `dsh@127.0.0.1:/probe-up.txt`, down], 'scp 下载')
console.log(dn.label, '退出码:', dn.code)
console.log('下载内容一致:', readFileSync(down, 'utf8') === payload)

const big = join(stateDir, 'big.txt')
writeFileSync(big, 'x'.repeat(3 * 1024 * 1024), 'utf8')
const upBig = await run(scp, [...baseArgs, '-P', '36240', big, 'dsh@127.0.0.1:/probe-big.txt'], 'scp 上传 3MB', 40000)
const bigSize = statSync(join(status.root, 'probe-big.txt')).size
console.log(upBig.label, '退出码:', upBig.code, '| 大小:', bigSize, '| 一致:', bigSize === 3 * 1024 * 1024)
process.exit(0)
