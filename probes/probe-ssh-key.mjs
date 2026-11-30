// 冒烟：内置 SSH 的免口令登录 —— 公钥在 `ssh/authorized_keys` 里时，真 OpenSSH 客户端直接进。
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'

const root = join(tmpdir(), 'rp-ssh-key-probe')
if (existsSync(root)) {
  try {
    execFileSync('icacls', [root, '/grant:r', `${process.env.USERNAME}:F`, '/t', '/q'], { stdio: 'ignore' })
  } catch {
    // 目录已经不在了：无需清 ACL。
  }
}
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
const stateDir = join(root, 'state')
const port = 36355

const keyFile = join(root, 'id_ed25519')
execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', keyFile, '-N', '', '-q'])
// Windows 版 ssh 会拒绝 ACL 不够严的私钥文件。
execFileSync('icacls', [keyFile, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'ignore' })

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
apply(ctx, { listenHost: '127.0.0.1', listenPort: 35778, stateDir, allowedCidrs: ['127.0.0.0/8'], sshServerPort: port })

const call = async (endpoint, payload = {}) => {
  const result = await handler(endpoint, payload, undefined)
  if (result?.ok !== true) throw new Error(`${endpoint}: ${result?.error?.message}`)
  return result.value
}

await call('ssh/enable')
console.log('服务端状态:', JSON.stringify(await call('ssh/status')))
mkdirSync(join(stateDir, 'ssh'), { recursive: true })
writeFileSync(join(stateDir, 'ssh', 'authorized_keys'), `${readFileSync(`${keyFile}.pub`, 'utf8').trim()}\n`)

const sshRun = (args) => new Promise((resolve) => {
  const child = spawn('ssh', args, { windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  child.on('close', (status) => resolve({ stdout, stderr, status }))
})

const run = await sshRun([
  '-i', keyFile, '-p', String(port),
  '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
  '-o', 'PreferredAuthentications=publickey', '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=8',
  'dsh@127.0.0.1', 'echo key-ok',
])
console.log('公钥登录 stdout:', JSON.stringify(run.stdout.trim()), '| 退出码:', run.status)
console.log('公钥登录 stderr:', JSON.stringify(run.stderr.trim().slice(0, 300)))

const other = join(root, 'other_key')
execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', other, '-N', '', '-q'])
const denied = await sshRun([
  '-i', other, '-p', String(port),
  '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
  '-o', 'PreferredAuthentications=publickey', '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=8',
  'dsh@127.0.0.1', 'echo leaked',
])
console.log('未被授权的密钥被拒:', denied.status !== 0 && !denied.stdout.includes('leaked'))

await call('ssh/disable')
rmSync(root, { recursive: true, force: true })
process.exit(0)

