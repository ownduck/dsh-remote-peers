// 在我端通过已连接的通路，让对端新建会话、读我传过去的文件并回话。
import { readFileSync } from 'node:fs'

const peers = JSON.parse(readFileSync('F:/data/var/dsh/remote-peers/peers.json', 'utf8')).peers
const peer = peers[0]
const base = `http://${peer.host}:${peer.port}/api`
const wsPath = 'C:\\Users\\Administrator\\Documents\\vertax-work\\default-workspace'
const fileName = 'handshake-task.md'
const log = (...a) => console.log(...a)

async function call(method, payload = { args: {} }) {
  const response = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-lan-token': peer.token },
    body: JSON.stringify({ type: 'client-request', rpcId: `probe-${Date.now()}`, method, payload }),
  })
  if (response.status === 401) throw new Error('对端拒绝了共享密钥')
  if (!response.ok) throw new Error(`对端返回 ${response.status}`)
  const envelope = await response.json()
  if (envelope?.type !== 'server-response') throw new Error('对端响应不是 server-response')
  return envelope.result
}
const valueOf = (result, label) => {
  if (result?.ok !== true) throw new Error(`${label}: ${result?.error?.message ?? JSON.stringify(result)}`)
  return result.value
}

// 1) 在对端默认工作区新建会话
const created = valueOf(await call('session/create', { args: { request: { cwd: wsPath } } }), 'session/create')
const sessionId = String(created?.sessionId ?? '')
if (sessionId === '') throw new Error('对端没有返回会话 id')
log('新会话 id:', sessionId, '| cwd:', wsPath)

// 2) 发一句话，让它读文件、改文件、回执
const requestId = `probe-${Date.now()}`
const prompt = `我刚通过节点 SSH/SFTP 通道把一个文件传到你这台机器的 ${wsPath}\\${fileName}。
请你：1) 读它并确认内容；2) 在文件末尾追加一行「— 对端 CHINAMI-GMLCIL5 已读并处理」；3) 回复我它现在的行数与 sha256。`
const prompted = valueOf(await call('session/prompt', {
  args: { request: { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }], clientTimeZone: 'Asia/Shanghai' } },
}), 'session/prompt')
log('prompt 已被接受:', JSON.stringify(prompted))

// 3) 轮询会话记录，等对端回话
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let last = ''
for (let i = 0; i < 60; i += 1) {
  await sleep(3000)
  let records
  try {
    records = valueOf(await call('session/events', { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 30 } } }), 'session/events')?.records ?? []
  } catch (error) {
    log(`第 ${i + 1} 次轮询失败: ${error.message}`)
    continue
  }
  const text = records.map((record) => {
    const e = record?.event ?? record
    return `${e?.type ?? '?'}:${JSON.stringify(e).slice(0, 400)}`
  }).join('\n')
  if (text !== last) {
    last = text
    log(`--- 第 ${i + 1} 次轮询，记录 ${records.length} 条 ---`)
    log(records.slice(-6).map((record) => JSON.stringify((record?.event ?? record)).slice(0, 700)).join('\n'))
  }
  const done = records.some((record) => /assistant|delta|text/.test(JSON.stringify(record)) && /对端 CHINAMI|行数|sha256/.test(JSON.stringify(record)))
  if (done) break
}
process.exit(0)
