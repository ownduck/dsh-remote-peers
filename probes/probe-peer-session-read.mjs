// 读取对端会话记录，打印消息与工具调用摘要。
import { readFileSync } from 'node:fs'

const peer = JSON.parse(readFileSync('F:/data/var/dsh/remote-peers/peers.json', 'utf8')).peers[0]
const sessionId = process.argv[2]
const base = `http://${peer.host}:${peer.port}/api`

async function call(method, payload = { args: {} }) {
  const response = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-lan-token': peer.token },
    body: JSON.stringify({ type: 'client-request', rpcId: `read-${Date.now()}`, method, payload }),
  })
  const envelope = await response.json()
  if (envelope?.type !== 'server-response') throw new Error('不是 server-response')
  return envelope.result
}

const result = await call('session/events', { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 40 } } })
if (result?.ok !== true) throw new Error(JSON.stringify(result))
const records = result.value?.records ?? []
console.log('记录条数:', records.length)
const textOf = (content) => (Array.isArray(content) ? content.map((item) => (item?.type === 'text' ? item.text : `[${item?.type ?? '?'}]`)).join(' ') : '')
for (const record of records) {
  const e = record?.event ?? record
  const type = String(e?.type ?? '')
  if (type === 'user/message') {
    const text = textOf(e.data?.content)
    if (text.includes('system-reminder') || text.includes('Time sampled')) continue
    console.log(`\n[用户] ${text.slice(0, 300)}`)
  } else if (type === 'assistant/message' || type === 'model/message' || type === 'message') {
    console.log(`\n[助手·${type}] ${textOf(e.data?.content).slice(0, 2000)}`)
  } else if (/tool/.test(type)) {
    console.log(`[工具·${type}] ${JSON.stringify(e.data).slice(0, 300)}`)
  } else if (type === 'turn/end' || type === 'turn/stop' || type === 'session/title') {
    console.log(`[${type}] ${JSON.stringify(e.data).slice(0, 200)}`)
  }
}
