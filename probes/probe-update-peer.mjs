// 让对端的 DSH 自己装新版插件：解压、备份旧版、覆盖、回报。
import { readFileSync } from 'node:fs'

const peers = JSON.parse(readFileSync('F:/data/var/dsh/remote-peers/peers.json', 'utf8')).peers
const peer = peers.find((item) => item.host === '192.168.130.24') ?? peers[0]
const base = `http://${peer.host}:${peer.port}/api`
const wsPath = 'C:\\Users\\Administrator\\Documents\\vertax-work\\default-workspace'
const zipPath = `${wsPath}\\dsh-remote-peers-0.3.160.zip`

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

const created = valueOf(await call('session/create', { args: { request: { cwd: wsPath } } }), 'session/create')
const sessionId = String(created?.sessionId ?? '')
console.log('对端新会话:', sessionId)

const prompt = `我通过节点 SSH 把新版插件包放到你这台机器：${zipPath}（9,010,921 字节，0.3.160）。

请按顺序做完，全程用 PowerShell（pwsh）：
1) 解压到临时目录（比如 $env:TEMP\\rp-0160），确认里面的 dsh-remote-peers\\package.json 里 "version" 是 "0.3.160"，index.mjs 里能搜到 gatewayTokenOf。
2) 找到当前实际安装的 dsh-remote-peers 插件目录：从系统里搜 name 为 dsh-remote-peers 的 package.json（别猜路径），把它的绝对路径写进回报。
3) 把旧目录整份备份成「原目录名-bak-20261130」，不要删。
4) 用解压出来的新版内容覆盖旧目录（包内已带 node_modules，整份覆盖即可）。
5) 绝对不要动状态目录 F:\\data\\var\\dsh\\remote-peers（这是运行数据，不是代码）。
6) 回报：插件目录绝对路径、覆盖后的 version、备份目录、以及你能否重载插件（Host 代码要重载一次才生效；做不到就明确说需要人工点一次「重载插件」）。`;

const prompted = valueOf(await call('session/prompt', {
  args: { request: { requestId: `upd-${Date.now()}`, sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }], clientTimeZone: 'Asia/Shanghai' } },
}), 'session/prompt')
console.log('已交给对端:', JSON.stringify(prompted).slice(0, 120))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let printed = 0
for (let round = 0; round < 90; round += 1) {
  await sleep(4000)
  let records = []
  try {
    records = valueOf(await call('session/events', { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 60 } } }), 'session/events')?.records ?? []
  } catch (error) {
    console.log(`轮询 ${round + 1}: ${error.message}`)
    continue
  }
  const texts = []
  for (const record of records) {
    const event = record?.event ?? record
    const content = event?.data?.message?.content
    if (event?.type === 'message' && Array.isArray(content)) {
      const chunks = content.filter((part) => part?.type === 'text').map((part) => String(part.text ?? '')).join('')
      if (chunks.trim() !== '') texts.push(chunks.trim())
    }
  }
  const done = texts.join('\n')
  if (done.length > printed) {
    process.stdout.write(done.slice(printed))
    printed = done.length
  }
  const last = records.at(-1)?.event ?? records.at(-1)
  if (last?.type === 'turn-end' && round > 3) break
}
console.log('')
process.exit(0)
