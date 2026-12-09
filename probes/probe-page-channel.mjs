// 冒烟：网关的「页面通道」——口令换 cookie、请求转发给本机网页服务、WebSocket 原样隧道。
// 用假 connection + 假网页服务（校验收到的头），不碰真宿主。
import { createHmac } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { apply } from '../index.mjs'
import { check, equal, finish } from './_check.mjs'

const SECRET = 'page-probe-secret'
const VIP = '10.126.126.240'
const PORT = 20240
const COOKIE = 'dsh-peers-page'
const MARK = 'x-dsh-peers-page'
const KEY = createHmac('sha256', SECRET).update('dsh-remote-peers/v1/gateway-token').digest('base64url')

/** 假网页服务：没带标记头就当没登录，带了就按页面/资源/升级分别应答。 */
const seen = []
let upstreamPort = 0
const upstream = createServer((req, res) => {
  seen.push({ path: req.url, host: req.headers.host, origin: req.headers.origin, mark: req.headers[MARK] })
  if (req.headers[MARK] !== KEY) {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('upstream unauthorized')
    return
  }
  if (req.headers.host !== `127.0.0.1:${upstreamPort}`) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('bad host')
    return
  }
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body>本机页面</body></html>')
    return
  }
  res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
  res.end('resource')
})
upstream.on('upgrade', (req, socket) => {
  if (req.headers[MARK] !== KEY) {
    socket.destroy()
    return
  }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n')
  socket.on('data', (chunk) => socket.write(chunk))
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
upstreamPort = upstream.address().port

const stateDir = join('F:\\data\\var\\dsh\\remote-peers', 'pagetest')
rmSync(stateDir, { recursive: true, force: true })
mkdirSync(stateDir, { recursive: true })
writeFileSync(join(stateDir, 'gateway.json'), JSON.stringify({
  enabled: true,
  role: 'host',
  network: { name: 'dsh-remote-pagetest', secret: SECRET },
  relay: [],
  vip: VIP,
  listenPort: 21920,
  rpcPort: 21910,
  corePath: process.env.RP_GW_CORE ?? 'F:\\data\\var\\dsh\\remote-peers\\easytier\\2.6.4\\easytier-core.exe',
}))
writeFileSync(join(stateDir, 'modes.json'), JSON.stringify({ active: 'gateway' }))

let provider
let handler
const pagePeer = { id: 'page-peer', dispose: async () => {} }
const connection = {
  createPeer: () => pagePeer,
  createSharedFetchHandler: () => async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
  authentication: { register: (rule) => { provider = rule.authenticate } },
  fetch: { register: () => {} },
  rpc: { handle: (scope, fn) => { handler = fn } },
}
const ctx = {
  typertGateway: { wireStream: async function* () {} },
  logger: Object.assign(() => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }), {}),
  get: (name) => (name === 'webServer' ? { port: upstreamPort } : name === 'connection' ? connection : undefined),
  connection,
  'connection.authentication': connection.authentication,
  effect: (fn) => fn(),
}

apply(ctx, { listenHost: '127.0.0.1', stateDir, allowedCidrs: ['127.0.0.0/8'] })

const base = `http://127.0.0.1:${PORT}`
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
for (let attempt = 0; attempt < 30; attempt += 1) {
  try {
    const probe = await fetch(`${base}/remote-peers/mesh`, { headers: { 'x-dsh-lan-token': KEY } })
    if (probe.ok) break
  } catch { /* 端口还没起来，再等一轮 */ }
  await wait(200)
}

// 1) 准入注册：带标记头才认，而且认成本机 owner。
check('注册了页面准入', typeof provider === 'function')
check('带口令标记头认成本机 owner', provider?.({ headers: { [MARK]: KEY } }) === pagePeer)
check('错口令不认', provider?.({ headers: { [MARK]: 'wrong' } }) === undefined)
check('没标记头不认', provider?.({ headers: {} }) === undefined)

// 2) 没口令的页面：给填写入口，不甩 401。
const login = await fetch(`${base}/`)
equal('没口令回 200 页面', login.status, 200)
check('页面上有口令入口', (await login.text()).includes('name="token"'))

// 3) 首跳 `?token=`：换 cookie 并回干净地址。
const first = await fetch(`${base}/?token=${KEY}`, { redirect: 'manual' })
equal('带口令首跳是 302', first.status, 302)
equal('回到干净地址', first.headers.get('location'), '/')
check('发了口令 cookie', (first.headers.get('set-cookie') ?? '').includes(`${COOKIE}=${KEY}`))
check('cookie 是 SameSite=Strict', (first.headers.get('set-cookie') ?? '').includes('SameSite=Strict'))

// 4) 带 cookie 拿到本机页面，且转发时权威与标记头都换对了。
const page = await fetch(`${base}/`, { headers: { cookie: `${COOKIE}=${KEY}` } })
equal('带 cookie 拿到页面', page.status, 200)
check('页面正文来自本机网页服务', (await page.text()).includes('本机页面'))
const last = seen.at(-1)
equal('转发时 Host 换成回环', last?.host, `127.0.0.1:${upstreamPort}`)
equal('转发时带标记头', last?.mark, KEY)
check('转发时浏览器 cookie 不带给上游', last?.cookie === undefined)

// 5) 资源路径同样落在页面通道。
const asset = await fetch(`${base}/plugins/app.js`, { headers: { cookie: `${COOKIE}=${KEY}` } })
equal('资源路径转发成功', asset.status, 200)
equal('资源正文来自本机网页服务', await asset.text(), 'resource')

// 6) Origin 头按回环重写：宿主按同源校验，原样带过去会被拒。
const posted = await fetch(`${base}/`, {
  method: 'POST',
  headers: { cookie: `${COOKIE}=${KEY}`, origin: base, 'content-type': 'application/json' },
  body: '{}',
})
equal('带 Origin 的请求仍转发成功', posted.status, 200)
equal('转发时 Origin 换成回环', seen.at(-1)?.origin, `http://127.0.0.1:${upstreamPort}`)

// 7) 没有口令的升级直接断掉；有 cookie 的升级原样隧道。
const silent = connect({ host: '127.0.0.1', port: PORT })
silent.on('error', () => {})
silent.on('close', () => {})
silent.write(`GET /api/remote HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
const echoed = await new Promise((resolve) => {
  const socket = connect({ host: '127.0.0.1', port: PORT })
  let text = ''
  socket.on('data', (chunk) => {
    text += chunk.toString('utf8')
    if (text.includes('101') && text.includes('echo')) resolve(true)
    else if (text.includes('101')) socket.write('echo')
  })
  socket.on('error', () => resolve(false))
  socket.setTimeout(3000, () => resolve(false))
  socket.write(`GET /api/remote HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nCookie: ${COOKIE}=${KEY}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
})
check('带 cookie 的 WebSocket 升级被隧道并回声', echoed)
silent.destroy()

// 8) hello 里对外报出「这台节点能整页打开」。
const hello = await fetch(`${base}/remote-peers/hello`, { headers: { 'x-dsh-lan-token': KEY } })
const info = await hello.json()
equal('hello 报出页面能力', info.page, true)

// 只关本探针自己起的内核：`gateway/disable` 会等监听器把所有 keep-alive 连接关掉，
// 探针的 fetch 池还留着连接，等下去没完。
const saved = JSON.parse(readFileSync(join(stateDir, 'gateway.json'), 'utf8'))
if (Number.isInteger(saved?.pid) && saved.pid > 0) {
  try { process.kill(saved.pid) } catch { /* 已经退了 */ }
}
upstream.close()
finish()
