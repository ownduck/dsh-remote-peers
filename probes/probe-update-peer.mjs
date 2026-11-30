// 让对端的 DSH 把工作区里的新版包覆盖到已安装目录（沿用上一轮确认过的 link 安全做法）。
import { readFileSync } from 'node:fs'

const zipName = process.argv[2] ?? 'dsh-remote-peers-0.3.161.zip'
const version = process.argv[3] ?? '0.3.161'
const sessionId = process.argv[4] ?? ''
const peers = JSON.parse(readFileSync('F:/data/var/dsh/remote-peers/peers.json', 'utf8')).peers
const peer = peers.find((item) => item.host === '192.168.130.24') ?? peers[0]
const base = `http://${peer.host}:${peer.port}/api`
const wsPath = 'C:\\Users\\Administrator\\Documents\\vertax-work\\default-workspace'

async function call(method, payload = { args: {} }) {
  const response = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-lan-token': peer.token },
    body: JSON.stringify({ type: 'client-request', rpcId: `upd-${Date.now()}`, method, payload }),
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

let id = sessionId
if (id === '') {
  id = String(valueOf(await call('session/create', { args: { request: { cwd: wsPath } } }), 'session/create')?.sessionId ?? '')
}
console.log('对端会话:', id)

const prompt = `我又传了一个新的插件包：${wsPath}\\${zipName}，版本 ${version}。它在你原来那个真实代码目录上再覆盖一次就行（目录还是那个被 pnpm link 指向的 dsh-remote-peers-0.3.154\\dsh-remote-peers，别删 link、别动 profile）。

请用 pwsh：
1) 解压到 $env:TEMP\\rp-${version.replaceAll('.', '')}，确认 package.json 的 version 是 ${version}；
2) 用 robocopy /E 把内容覆盖到原真实目录；
3) 复核：通过 link 路径读到 ${version}，lib\\client.js 里有 segOn，index.mjs 里有 gatewayTokenOf；
4) 备份目录 dsh-remote-peers-bak-20261130 保持不动；
5) 回报覆盖结果，并说明这次是否有办法在不拆插件的前提下让宿主重新加载（没有就直说）。`;

valueOf(await call('session/prompt', {
  args: { request: { requestId: `upd-${Date.now()}`, sessionId: id, mode: 'queue', content: [{ type: 'text', text: prompt }], clientTimeZone: 'Asia/Shanghai' } },
}), 'session/prompt')
console.log('已交给对端')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let printed = 0
for (let round = 0; round < 120; round += 1) {
  await sleep(4000)
  let records = []
  try {
    records = valueOf(await call('session/events', { args: { request: { address: { kind: 'session', sessionId: id }, maxMessages: 120 } } }), 'session/events')?.records ?? []
  } catch (error) {
    console.log(`轮询 ${round + 1}: ${error.message}`)
    continue
  }
  const events = records.map((record) => record?.event ?? record)
  const texts = []
  for (const event of events) {
    const content = event?.data?.message?.content
    if (event?.type === 'assistant/message' && Array.isArray(content)) {
      const chunk = content.filter((part) => part?.type === 'text').map((part) => String(part.text ?? '')).join('')
      if (chunk.trim() !== '') texts.push(chunk.trim())
    }
  }
  const done = texts.join('\n')
  if (done.length > printed) {
    process.stdout.write(done.slice(printed))
    printed = done.length
  }
  if (events.at(-1)?.type === 'turn/end') break
}
console.log('')
process.exit(0)
