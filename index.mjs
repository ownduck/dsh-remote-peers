/** DeepSeek Harness 局域网互联 —— Host 面。 本插件在自己的监听器上暴露一个「带共享密钥的 HTTP 网关」，收到的请求以本机 操作者 Peer 的身份进入 DSH 自己的 `/api` 通道（`ctx.connection.createSharedFetchHandler`）， 因此对端看... */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, promises as fsp, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Agent as HttpAgent, createServer, request as requestHttp } from 'node:http'
import { request as requestHttps } from 'node:https'
import { createConnection } from 'node:net'
import { hostname, homedir, networkInterfaces } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createGzip, gunzipSync, inflateRawSync } from 'node:zlib'

/** 两枚远程工具的注册实现：主会话与子 agent 预设共用同一份。 */
import { registerRemoteTools } from './tools.mjs'

/** 包根目录：`vendor/` 里的渲染库资源都按它定位（发布包里 `vendor/**` 随包一起走）。 */
const packageRoot = dirname(fileURLToPath(import.meta.url))

/** 本插件版本：握手时互换，两边不一致就只提示「版本不一致」，端口对不上就没必要细说。 */
const PACKAGE_VERSION = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version

/** 插件在 loader 里的名字，同时也是 cordis.patch.yml 里 insert 的 id 来源。 */
export const name = 'remote-peers'

/** 宿主服务依赖：connection 提供 `/api` 通道、Peer 与 Fetch 路由；connection.authentication 是准入注册口；typertGateway 提供流式carrier。 */
export const inject = ['connection', 'connection.authentication', 'typertGateway']

const DEFAULTS = Object.freeze({
  listenHost: '0.0.0.0',
  allowedCidrs: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1/128'],
  sshWorkspace: '',
})

/** 单请求体上限，与 DSH 自己的 HTTP 载体一致（聚合图片 200 MiB 的 base64 余量）。 */
const MAX_REQUEST_BODY_BYTES = 300 * 1024 * 1024

/** 跨域网关（EasyTier）的固定口径：内核版本、默认中继、虚拟网段与本地端口池。 */
const GATEWAY = Object.freeze({
  version: '2.7.1',
  relay: 'tcp://easytier.weiai.org.cn:11010',
  /** 自建中继的白名单按 `${前缀}*` 生成；网名 = 前缀 + 8 位随机，换网只换随机段。 */
  networkPrefix: 'dsh-remote-',
  /** 中继默认端口：同一个号上 tcp/udp/ws 都在监听，所以一个地址就能覆盖三种协议。 */
  relayPort: 11010,
  /** 试连中继的等待上限：超过这个时间就算不通，别让按钮一直转。 */
  probeTimeout: 3000,
  /** 内核发布包下载源，GitHub 直连不通时按顺序退到镜像。 */
  releaseMirrors: [
    'https://github.com',
    'https://ghfast.top/https://github.com',
    'https://gh-proxy.com/https://github.com',
    'https://ghproxy.net/https://github.com',
  ],
  ipv4Prefix: '10.126.126.',
  /** 本机回环上的固定单口：各自只有一个，不参与末段派生。 */
  guiPort: 21800,
  rpcPort: 21810,
  relayListenPort: 21820,
  /**
   * 段位表：每段宽 255（末段 0–254），段与段之间留空，互不重叠。
   * 跨机可达的口由对端按 vip 算出来，本机转发口只在本机有意义。
   */
  portBase: 20000,
  sshListenBase: 20300,
  syncListenBase: 20600,
  forwardPortBase: 20900,
  sshPortBase: 21200,
  syncPortBase: 21500,
  /** 网关口令的派生参数：同网同 secret 必然算出同一把，所以不需要交换。 */
  tokenMessage: 'dsh-remote-peers/v1/gateway-token',
})

/**
 * 本插件的端类型：写进内核主机名（`名字@desktop`），也决定面板上这一列的用词。
 * 本插件只跑在桌面上，所以这里恒为 desktop；手机端的壳 app 按同一约定自报 `@mobile`。
 */
const NODE_KIND = 'desktop'

/** 内核主机名里认得出来的端类型标记。没有标记、或标记不认识的，一律当「未知」。 */
const NODE_KINDS = ['desktop', 'mobile']

/**
 * 拆开内核主机名里的端类型标记：`WUXIAO@desktop` → 名字 WUXIAO、类型 desktop。
 * 只按最后一个 `@` 切，机器名里本来就带 `@` 也不会被误拆；没有标记就原样当名字。
 * @param raw - 内核 peer 表里的 `hostname` 列
 * @returns 显示用的名字与端类型（`desktop` / `mobile` / `unknown`）
 */
export function splitNodeLabel(raw) {
  const text = String(raw ?? '').trim()
  const at = text.lastIndexOf('@')
  if (at <= 0) return { name: text, kind: 'unknown' }
  const kind = text.slice(at + 1).trim().toLowerCase()
  if (!NODE_KINDS.includes(kind)) return { name: text, kind: 'unknown' }
  return { name: text.slice(0, at).trim(), kind }
}

/**
 * 虚拟地址末段：整张段位表的索引。`.166` → 166。
 * 地址不合法就报错而不是默认成 0——悄悄变成 0 就是一次静默漂移。
 * @param vip - 虚拟地址，可带掩码（`10.126.126.166/24`）
 * @returns 0–254 的末段
 */
export function vipIndex(vip) {
  // 内核表里是 `10.126.126.1/24` 这种带掩码的写法，先切掉掩码再取末段。
  const text = String(vip).trim().split('/')[0]
  const parts = text.split('.')
  const valid = parts.length === 4 && parts.every((part) => part !== '' && Number.isInteger(Number(part)) && Number(part) >= 0 && Number(part) <= 255)
  const value = valid ? Number(parts[3]) : Number.NaN
  if (!valid || value > 254) throw new Error(`虚拟地址不合法：${JSON.stringify(vip)}`)
  return value
}

/** 网关模式的插件端口：别人按你的虚拟地址算出这个数来连你，所以不能临时改。 */
export function gatewayPortOf(vip) {
  return GATEWAY.portBase + vipIndex(vip)
}

/** 节点 SSH 的监听口：同样由虚拟地址派生，对端点「连接」时按它上门。 */
export function sshListenPortOf(vip) {
  return GATEWAY.sshListenBase + vipIndex(vip)
}

/** 到某节点的本地转发口：只在本机有意义，同样按虚拟地址算，重启后不变。 */
export function forwardPortOf(vip) {
  return GATEWAY.forwardPortBase + vipIndex(vip)
}

/** 到对端 SSH 的本地转发口。 */
export function sshForwardPortOf(vip) {
  return GATEWAY.sshPortBase + vipIndex(vip)
}

/** 到对端 Syncthing 的本地转发口。 */
export function syncForwardPortOf(vip) {
  return GATEWAY.syncPortBase + vipIndex(vip)
}

/** 本机 Syncthing 的监听口，与上面的转发口同套约定：对端按虚拟地址算出来直连。 */
export function syncPortOf(vip) {
  return GATEWAY.syncListenBase + vipIndex(vip)
}

/** 网关口令：由网络 secret 派生，同网所有节点收敛到同一把，无需任何交换。 */
export function gatewayTokenOf(secret) {
  return createHmac('sha256', secret).update(GATEWAY.tokenMessage).digest('base64url')
}

/** 预览渲染库（随包发布的 vendor/ 资源）：首屏不内联，打开预览时才按名字取回。 */
export const VENDOR_ASSETS = Object.freeze({
  'pdf.worker.min.mjs': 'pdfjs/pdf.worker.min.mjs',
  'pdf.min.mjs': 'pdfjs/pdf.min.mjs',
  'xlsx.full.min.js': 'xlsx/xlsx.full.min.js',
})

/** pdf.js 的二进制资源（cMap / 标准字体 / wasm）按文件名取，路径前缀固定，只允许这三类目录。 */
export const VENDOR_DIRS = Object.freeze({
  'pdfjs/cmaps/': 'pdfjs/cmaps/',
  'pdfjs/standard_fonts/': 'pdfjs/standard_fonts/',
  'pdfjs/wasm/': 'pdfjs/wasm/',
})

/**
 * 资源名 → 白名单里的相对路径与 content-type。
 * @param name - 渲染器请求的资源名，例如 `pdf.min.mjs` 或 `pdfjs/wasm/qcms_bg.wasm`。
 * @returns 命中白名单时为 `{ relative, type }`，否则为 `undefined`。
 */
export function resolveVendorAsset(name) {
  if (Object.hasOwn(VENDOR_ASSETS, name)) return { relative: VENDOR_ASSETS[name], type: 'text/javascript' }
  for (const prefix of Object.keys(VENDOR_DIRS)) {
    if (!name.startsWith(prefix)) continue
    const base = name.slice(prefix.length)
    // 单段文件名，不允许分隔符与 `..`：目录穿越在路由层再挡一次没意义，这里直接判死。
    if (!/^[A-Za-z0-9_.-]+$/u.test(base) || base === '.' || base === '..') return undefined
    return {
      relative: `${VENDOR_DIRS[prefix]}${base}`,
      type: base.endsWith('.wasm') ? 'application/wasm' : base.endsWith('.ttf') ? 'font/ttf' : 'application/octet-stream',
    }
  }
  return undefined
}

/** 空的 Client→Host 上行：普通 Remote 流不读它，只有 Gateway 自有端点才会消费。 */
const EMPTY_UPLINK = Object.freeze({
  async *[Symbol.asyncIterator]() {
    // 永不产出：本网关只承载服务端向客户端推送的流。
  },
})

/** 密钥请求头；`Authorization: Bearer` 也接受。 */
const TOKEN_HEADER = 'x-dsh-lan-token'
/** 当前生效的派生口令（来自网络密钥）：转发的请求都带它，浏览器侧看不到。 */
let activePeerKey = ''

/** 页面的口令 cookie：浏览器发不出自定义头，所以首跳用 `?token=` 换一张 cookie。 */
const PAGE_COOKIE = 'dsh-peers-page'
/**
 * 网关代本机发起的页面请求标记。只在 Host 进程内出现：浏览器看不到、伪造不了，
 * 本机网页服务凭它把这类请求认成本机 owner。
 */
const PAGE_HEADER = 'x-dsh-peers-page'
/** 不往上游带、也不往浏览器带的逐跳头。 */
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'expect',
])

/**
 * 挂载局域网网关。
 * @param ctx - 插件 Context，需已注入 connection。
 * @param config - loader 传入的配置（listenHost / listenPort / stateDir / allowedCidrs）。
 */
/**
 * 折叠 `.`/`..` 与重复分隔符；盘符路径（对端完全权限才出现）保留盘符。
 * 纯字符串逻辑，不碰文件系统 —— `tests/sftp-path.test.mjs` 直接打这里。
 * @param text - 已换成正斜杠的路径
 * @returns 规范化后的路径，恒以 `/` 结尾分隔段
 */
export function normalizeSftpSegments(text) {
  const drive = /^[A-Za-z]:/u.exec(text)?.[0] ?? ''
  const rest = drive === '' ? text : text.slice(drive.length)
  const parts = []
  for (const piece of rest.split('/')) {
    if (piece === '' || piece === '.') continue
    if (piece === '..') { if (parts.length > 0) parts.pop(); continue }
    parts.push(piece)
  }
  return `${drive}/${parts.join('/')}`
}

/**
 * 客户端要访问的路径：统一正斜杠。`/…` 是对端虚拟根，`C:/…` 只有在完全权限下才有意义。
 * 空路径与含 `\0` 的一律拒绝，避免把脏串拼给对端。
 * @param raw - 客户端给的路径
 * @returns 规范化后的 sftp 路径
 */
export function sftpPathOf(raw) {
  const text = String(raw ?? '').replace(/\\/gu, '/').trim()
  if (text === '' || text.includes('\0')) {
    throw Object.assign(new Error('需要文件路径'), { code: 'ssh/sftp-bad-path' })
  }
  if (/^[A-Za-z]:\//u.test(text)) return normalizeSftpSegments(text)
  return normalizeSftpSegments(text.startsWith('/') ? text : `/${text}`)
}

/**
 * 工具侧的路径口径：带盘符是 Windows 绝对路径，以 `/` 开头是 Unix 绝对路径，
 * 两样都没有才算相对（挂在对端默认工作区上）。面板走 `sftpPathOf` 的虚拟根口径，两者不混。
 * @param raw - 工具收到的路径
 * @param home - 对端默认工作区的绝对路径（Windows 端形如 `C:\Users\x\ws`）
 * @returns 能直接交给对端 SFTP 的路径
 */
export function toolSftpPath(raw, home) {
  const text = String(raw ?? '').replace(/\\/gu, '/').trim()
  if (text === '' || text.includes('\0')) {
    throw Object.assign(new Error('需要文件路径'), { code: 'ssh/sftp-bad-path' })
  }
  if (/^[A-Za-z]:\//u.test(text)) return normalizeSftpSegments(text)
  if (text.startsWith('/')) {
    // 对端是 Windows 时 `/Users/x` 指的是盘根下的绝对路径，补上默认工作区所在的盘符。
    const drive = /^[A-Za-z]:/u.exec(String(home ?? '').replace(/\\/gu, '/'))?.[0] ?? ''
    return normalizeSftpSegments(drive === '' ? text : `${drive}${text}`)
  }
  return normalizeSftpSegments(`/${text}`)
}

/**
 * 上一层：虚拟根与盘符根都回到 `/`（前端面包屑只用它做「回到上一级」）。
 * @param path - 规范化后的 sftp 路径
 * @returns 父路径
 */
export function sftpParentOf(path) {
  if (/^[A-Za-z]:\/?$/u.test(path) || path === '/') return '/'
  const at = path.lastIndexOf('/')
  if (at <= 0) return '/'
  const parent = path.slice(0, at)
  // `C:/Windows` 的上一层是盘符根 `C:/`，不是 `C:` —— 少了斜杠会被下一跳当成相对路径，绕出族外。
  return /^[A-Za-z]:$/u.test(parent) ? `${parent}/` : parent
}

/**
 * 目录 + 名字拼成一个 sftp 路径，根与盘符根都只有一条分隔符。
 * @param dir - 父目录路径
 * @param name - 条目名
 * @returns 拼好的路径
 */
export function joinSftpPath(dir, name) {
  return dir === '/' || dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}

/**
 * 根下一级：Windows 是读得到的盘符，Unix 是 `/` 下的直接目录。直接读本机文件系统，不起进程、不依赖 shell。
 * 放在导出面上：本机自用和「问对端」共用同一份口径，别处也可以直接调。
 * @param platform - 目标平台，默认本机；只有 `win32` 走盘符
 * @returns `{ label, path }` 列表
 */
export function rootDirsOf(platform = process.platform) {
  if (!String(platform).startsWith('win')) {
    return readdirSync('/')
      .filter((name) => {
        try {
          return statSync(`/${name}`).isDirectory()
        } catch {
          return false
        }
      })
      .map((name) => ({ label: name, path: `/${name}` }))
  }
  return [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']
    .map((letter) => `${letter}:/`)
    .filter((path) => {
      try {
        readdirSync(path)
        return true
      } catch {
        return false
      }
    })
    .map((path) => ({ label: path.slice(0, 2), path }))
}

/**
 * 目录条目：`mode` 高位判断类型（对端给的是 POSIX mode，Windows 上也照此编码）。
 * @param dir - 该条目所在目录
 * @param item - ssh2 `readdir` 回的一项（`filename` + `attrs`）
 * @returns 面板用的条目对象
 */
export function sftpEntryOf(dir, item) {
  const mode = Number(item?.attrs?.mode ?? 0)
  return {
    name: String(item?.filename ?? ''),
    path: joinSftpPath(dir, String(item?.filename ?? '')),
    directory: (mode & 0o170000) === 0o040000,
    size: Number(item?.attrs?.size ?? 0),
    mtime: Number(item?.attrs?.mtime ?? 0) * 1000,
    mode,
  }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger('remote-peers')
  const settings = resolveSettings(config)
  /** 挂载埋点：定位 apply 中途抛错的位置。 */
  const mark = (text) => {
    try {
      mkdirSync(settings.stateDir, { recursive: true })
      writeFileSync(join(settings.stateDir, 'apply.log'), `${new Date().toISOString()} ${text}\n`, { flag: 'a' })
    } catch {
      // 埋点失败不影响插件工作。
    }
  }
  mark(`apply start typertGateway=${ctx.get('typertGateway') !== undefined} connection=${ctx.get('connection') !== undefined}`)
  const state = loadState(settings.stateDir)
  /** 连接方式的落盘位置：只有跨域网关一种，未启用时不监听。 */
  const modesFile = join(settings.stateDir, 'modes.json')
  const readMode = () => {
    try {
      const parsed = safeParse(readFileSync(modesFile, 'utf8'))
      return parsed !== undefined && parsed !== null && parsed.active === 'gateway' ? 'gateway' : ''
    } catch {
      return ''
    }
  }
  let activeMode = readMode()
  const connection = ctx.connection
  /**
   * 插件只有一把口令，而且不由任何一方生成：它从本机所在网络的密钥派生。
   * 同网节点各自算得出同一把，既不用交换，也不用谁保管；没入网就算不出来（空串），
   * 这时监听器不开放——「先入网，然后才连得上」代替了从前填密钥那一步。
   */
  const peerKey = () => (gateway.network.secret === '' ? '' : gatewayTokenOf(gateway.network.secret))

  if (connection === undefined) {
    logger.error('remote-peers: 缺少 connection 服务，网关未启动')
    return
  }

  /** 以本机操作者身份派发：对端是本用户的另一台设备，权限与桌面本机相同。 */
  const peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
  mark('peer created')
  const api = connection.createSharedFetchHandler('/api')
  mark('shared fetch handler ready')
  /** 流式 carrier：把 Remote 流式端点（如 session/observeEvent）直接变成 SSE 下行。 */
  const wireStream = ctx.typertGateway.wireStream
  mark('wireStream ready')

  // ── 页面通道：手机壳要打开的是本机这一整套页面 ───────────────────────────
  // 页面里的地址都是相对路径，所以网关只做两件事：把不是插件端点、也不是 `/api` 的请求
  // 整体转给本机网页服务，并附一枚只在本进程里存在的标记头。本机网页服务按这枚头
  // 把这请求认成「本机 owner」，页面和它的 `/api` 调用因此都不需要额外的账号体系。
  /** 本机网页服务的监听口；没挂网页服务就是 0，此时这台机器没有页面可开。 */
  const webServerPort = () => {
    const web = ctx.get('webServer')
    return web !== undefined && typeof web.port === 'number' ? web.port : 0
  }

  /**
   * 让带标记头的请求以本机 owner 通过网页服务准入。
   * 标记头只由网关加（浏览器来的请求在转发前已被抹掉），所以这条通道等价于入网口令。
   */
  try {
    // 准入注册口是 connection 的子服务，已在 inject 里声明 `connection.authentication`。
    ctx['connection.authentication'].register({
      authenticate(request) {
        const headers = request.headers
        const value = headers instanceof Headers ? headers.get(PAGE_HEADER) : headers?.[PAGE_HEADER]
        return typeof value === 'string' && secretEquals(value, activePeerKey) ? peer : undefined
      },
    })
    mark('page admission registered')
  } catch (error) {
    mark(`page admission failed ${String(error)}`)
    logger.error('remote-peers: 页面通道注册失败 %s', String(error))
  }

  /** 转发给本机网页服务的头：权威换成回环，标记头加在这里；升级请求要保留逐跳头。 */
  function pageHeaders(req, origin, keepHop = []) {
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (HOP_HEADERS.has(name) && !keepHop.includes(name)) continue
      if (name === 'host' || name === 'cookie' || name === TOKEN_HEADER || name === PAGE_HEADER) continue
      headers[name] = value
    }
    const authority = origin.slice('http://'.length)
    headers.host = authority
    headers[PAGE_HEADER] = activePeerKey
    if (typeof req.headers.origin === 'string') headers.origin = origin
    const referer = req.headers.referer
    if (typeof referer === 'string') {
      try {
        const parsed = new URL(referer)
        headers.referer = `${origin}${parsed.pathname}${parsed.search}`
      } catch {
        // 畸形 referer 直接丢掉：转发一个错的来源比没有来源更容易被拒。
      }
    }
    return headers
  }

  /** 上游响应头：去掉逐跳头与本机网页服务的会话 cookie，绝对地址重定向改回相对。 */
  function pageResponseHeaders(upstream, origin) {
    const headers = {}
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (value === undefined || HOP_HEADERS.has(name) || name === 'set-cookie') continue
      headers[name] = value
    }
    const location = upstream.headers.location
    if (typeof location === 'string' && location.startsWith(origin)) {
      headers.location = location.slice(origin.length) === '' ? '/' : location.slice(origin.length)
    }
    return headers
  }

  /** 到本机网页服务的回环连接复用：keep-alive，省掉每次新建 TCP（回环虽快，复用更省）。 */
  const upstreamAgent = new HttpAgent({ keepAlive: true, keepAliveMsecs: 1000 })

  /** 识别构建产物里带 hash 的静态资源：文件名形如 index-DTsq35Kp.js，内容不可变，可永久强缓存。 */
  function isHashedAsset(pathname) {
    return /^\/assets\/.*-[A-Za-z0-9_-]{8}\.(js|mjs|css|woff2?|ttf|otf|png|jpe?g|gif|svg|webp|avif|wasm|map)$/.test(pathname)
  }

  /** 文本类 MIME 才值得 gzip；已压缩的图片/字体/视频不压。 */
  function isTextType(type) {
    const t = String(type ?? '').toLowerCase()
    return t.startsWith('text/')
      || t.includes('javascript')
      || t.includes('ecmascript')
      || t.includes('json')
      || t.includes('xml')
      || t.includes('svg')
      || t.includes('wasm')
      || t.includes('manifest')
  }

  /** 一次页面请求：流式转发，不缓冲整页；叠加 hash 资源 immutable 强缓存与 gzip 兜底。 */
  function pageForward(req, res) {
    const port = webServerPort()
    if (port === 0) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('这台机器没有可打开的页面')
      return
    }
    const origin = `http://127.0.0.1:${port}`
    const upstream = requestHttp({
      protocol: 'http:',
      hostname: '127.0.0.1',
      port,
      method: req.method,
      path: req.url ?? '/',
      headers: pageHeaders(req, origin),
      agent: upstreamAgent,
    })
    upstream.on('response', (answer) => {
      const headers = pageResponseHeaders(answer, origin)
      const pathname = new URL(req.url ?? '/', 'http://lan-peer.internal').pathname

      // hash 静态资源：永久强缓存，浏览器连 304 协商都不发，省掉跨隧道往返。
      if (isHashedAsset(pathname)) {
        headers['cache-control'] = 'public, max-age=31536000, immutable'
      }

      // gzip 兜底：上游没压缩、客户端接受 gzip、且是文本类型时，流式压缩（不缓冲整页）。
      const wantsGzip = String(req.headers['accept-encoding'] ?? '').includes('gzip')
      const alreadyEncoded = 'content-encoding' in headers
      const doGzip = wantsGzip && !alreadyEncoded && isTextType(headers['content-type'])
      if (doGzip) {
        headers['content-encoding'] = 'gzip'
        delete headers['content-length'] // 压缩后长度变化，删除以走 chunked
      }

      res.writeHead(answer.statusCode ?? 502, headers)
      if (doGzip) {
        answer.pipe(createGzip()).pipe(res)
      } else {
        answer.pipe(res)
      }
      answer.on('error', () => res.destroy())
    })
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      }
      if (!res.destroyed) res.end('本机网页服务没有响应')
    })
    req.pipe(upstream)
  }

  /** WebSocket 升级：原样隧道到本机网页服务，头按页面请求同一口径重写。 */
  function pageUpgrade(req, socket, head) {
    const port = webServerPort()
    if (port === 0) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      return
    }
    const origin = `http://127.0.0.1:${port}`
    const target = createConnection({ host: '127.0.0.1', port })
    target.on('connect', () => {
      const headers = pageHeaders(req, origin, ['connection', 'upgrade'])
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`)
      }
      target.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head !== undefined && head.length > 0) target.write(head)
      socket.pipe(target)
      target.pipe(socket)
      socket.on('error', () => target.destroy())
      target.on('error', () => socket.destroy())
    })
    target.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
  }

  /** WS 握手要透传的协商头；host、cookie、口令头不带上游，由调用方重写。 */
  function wsProxyHeaders(req, authority, extra = {}) {
    const keep = new Set([
      'upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version',
      'sec-websocket-protocol', 'sec-websocket-extensions', 'origin', 'referer',
    ])
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lower = name.toLowerCase()
      if (lower === 'host' || lower === 'cookie' || lower === TOKEN_HEADER || lower === PAGE_HEADER) continue
      if (!keep.has(lower)) continue
      headers[name] = value
    }
    headers.host = authority
    for (const [name, value] of Object.entries(extra)) headers[name] = value
    return headers
  }

  /**
   * 把一条 WebSocket 升级请求原样隧道到上游 TCP 地址：握手头透传，之后双向裸管道。
   * 与 {@link pageUpgrade} 同一套写法，上游换成对端网关或本机 go2rtc。
   */
  function proxyWebSocket({ host, port, path, req, socket, head, headers }) {
    const upstream = createConnection({ host, port })
    upstream.on('connect', () => {
      const lines = [`${req.method} ${path} HTTP/1.1`]
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head !== undefined && head.length > 0) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
      socket.on('error', () => upstream.destroy())
      upstream.on('error', () => socket.destroy())
    })
    upstream.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
  }

  /** 被看端：把到 go2rtc 的 WS 升级代理到本机回环 1984 的 `/api/ws`（MSE-over-WS 走 TCP）。 */
  async function screenWsHost(req, socket, head) {
    try {
      await screenEnsure()
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      return
    }
    const authority = `127.0.0.1:${SCREEN_PORTS.api}`
    const headers = wsProxyHeaders(req, authority)
    // go2rtc 会按 Origin 做跨域拦截：浏览器带的是面板页 origin，透传到回环会被 403，这里剥掉。
    delete headers.origin
    delete headers.referer
    proxyWebSocket({
      host: '127.0.0.1', port: SCREEN_PORTS.api,
      path: '/api/ws?src=screen', req, socket, head, headers,
    })
  }

  /** 观看端：把浏览器的 MSE WS 经隧道 TCP 转发到对端网关，再由对端转给它本机 go2rtc。 */
  function screenWsViewer(req, socket, head, url) {
    const peerEntry = peerById(url.searchParams.get('id'))
    if (peerEntry === undefined) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return
    }
    const authority = `${peerEntry.host}:${peerEntry.port}`
    const headers = wsProxyHeaders(req, authority, peerHeaders(peerEntry))
    proxyWebSocket({
      host: peerEntry.host, port: peerEntry.port,
      path: '/remote-peers/screen/ws?src=screen', req, socket, head, headers,
    })
  }

  /** 浏览器带来的口令：cookie 优先，其次是首跳的 `?token=`。 */
  function pageKeyOf(headers, url) {
    const cookie = headers.cookie
    if (typeof cookie === 'string') {
      for (const part of cookie.split(';')) {
        const equals = part.indexOf('=')
        if (equals < 0 || part.slice(0, equals).trim() !== PAGE_COOKIE) continue
        return part.slice(equals + 1)
      }
    }
    return url.searchParams.get('token') ?? ''
  }

  /** 没有口令时的页面：给出一个填口令的入口，而不是把 401 甩在脸上。 */
  function pageLogin(res) {
    const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要连接码</title>
<style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#111;color:#e8e8e8;font:15px/1.7 system-ui}
form{width:min(22rem,88vw);display:grid;gap:.75rem}p{margin:0;opacity:.8}
input,button{font:inherit;border-radius:.55rem;border:1px solid #3a3a3a;background:#1b1b1b;color:inherit;padding:.7rem .9rem}
button{border:0;background:#3b6cff;color:#fff}</style>
<form method="get"><p>打开这台节点之前，先填连接码里的口令。</p>
<input name="token" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="口令">
<button>打开</button></form>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      logger.warn('remote-peers: 请求处理失败 %s', String(error))
      if (!res.headersSent) res.writeHead(500, { connection: 'close' })
      if (!res.destroyed) res.end()
    })
  })

  server.on('clientError', (error, socket) => {
    logger.debug('remote-peers: clientError %s', String(error))
    if (!socket.destroyed) socket.destroy()
  })

  /**
   * 页面与 `/api` 的 WebSocket 升级同样走页面通道：口令认过之后原样隧道给本机网页服务。
   * 这里不区分路径——插件自己的端点没有升级形态，剩下的都是网页服务认得的地址。
   */
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://lan-peer.internal')
    if (!addressAllowed(remoteAddressOf(req), settings.allowedCidrs)) {
      socket.destroy()
      return
    }
    const key = peerKey()
    if (!peerKeyMatches(req.headers, key) && !secretEquals(pageKeyOf(req.headers, url), key)) {
      socket.destroy()
      return
    }
    // 观看兜底：浏览器的 MSE WS 经隧道到对端 go2rtc，全程 TCP，不走 ICE/UDP。
    if (url.pathname === '/api/remote-peers/screen.ws') {
      screenWsViewer(req, socket, head, url)
      return
    }
    // 被看端：对端网关把它的 MSE WS 升级转到本机回环 go2rtc。
    if (url.pathname === '/remote-peers/screen/ws') {
      void screenWsHost(req, socket, head)
      return
    }
    pageUpgrade(req, socket, head)
  })

  server.on('error', (error) => {
    mark(`listen error ${String(error)}`)
    // 端口是约定出来的，被占用就明说，绝不换号：换号等于对端算出来的地址全部失效。
    listenError = error?.code === 'EADDRINUSE'
      ? `端口 ${attemptedPort} 被占用（对端按约定来找这个口，不能换号），请关掉占用它的程序`
      : String(error?.message ?? error)
    logger.error('remote-peers: 监听失败 %s', listenError)
  })

  mark('before listen')
  /** 这次的监听口；报错时用它写清是哪个号被占了。 */
  let attemptedPort = 0
  /** 监听失败的原因：显示在面板上，不靠日志。 */
  let listenError = ''
  const listen = (port) => {
    attemptedPort = port
    server.listen(port, settings.listenHost, () => {
      mark('listening callback')
      const bound = server.address()
      const actualPort = typeof bound === 'object' && bound !== null ? bound.port : port
      const snapshot = {
        instanceId: state.instanceId,
        host: settings.listenHost,
        port: actualPort,
        addresses: gateway.vip === '' ? [] : [gateway.vip],
        startedAt: new Date().toISOString(),
      }
      writeState(settings.stateDir, snapshot)
      listenError = ''
      logger.info('remote-peers: 网关已监听 %s:%d', settings.listenHost, actualPort)
      if (settings.allowedCidrs.length === 0) logger.warn('remote-peers: allowedCidrs 为空，只接受 127.0.0.1')
    })
  }
  /** 监听口只有一条规矩：本机虚拟地址末段 + 20000。没有虚拟地址就没有口。 */
  const listenerPort = () => {
    if (activeMode !== 'gateway' || gateway.vip === '') throw new Error('本机还没入网：监听口由虚拟地址算出')
    return gatewayPortOf(gateway.vip)
  }
  const startListener = () => {
    if (server.listening) return
    // 没入网就没有口令，端口一律不开：先建网 / 入网，再谈连得上。
    if (activePeerKey === '') {
      mark('未入网，不监听')
      return
    }
    try {
      listen(listenerPort())
    } catch (error) {
      mark(`listen throw ${error?.stack ?? error}`)
    }
  }
  // close 要等 'close' 事件才真的放开端口；立刻重启会撞上仍在监听的旧 socket。
  const stopListener = () => new Promise((resolve) => {
    if (!server.listening) return resolve()
    try { server.closeAllConnections() } catch { /* 老 Node 没有这个方法，close 之后连接也会自己断 */ }
    server.close(() => resolve())
  })
  const waitListening = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !server.listening) await new Promise((resolve) => setTimeout(resolve, 100))
    return server.listening
  }
  // 局域网模式的端口等读到网络密钥后再开；网关模式的端口由虚拟地址决定，交给 applyGatewayIdentity() 起。
  mark(`active mode ${activeMode === '' ? 'none' : activeMode}`)

  try {
    ctx.effect(() => () => {
      logger.info('remote-peers: 关闭网关')
      server.close()
      void peer.dispose()
    }, 'remote-peers: gateway listener')
  } catch (error) {
    mark(`effect throw ${error?.stack ?? error}`)
  }

  // ── 浏览器面通道：/remote-peers ─────────────────────────────────────────
  // 本机 GUI 通过它读写网关状态与「他端」清单，并经由本机中转访问对端，
  // 因此浏览器始终只与本机通信：不需要 CORS，也不需要在对端暴露密钥。
  const peersFile = join(settings.stateDir, 'peers.json')
  let peers = readPeers(peersFile)
  /**
   * 备注是本机记录，不参与节点推导：网关节点每 3 秒由内核表重建一次，
   * 如果只从 `peers` 里顺手带，同步与写备注撞在一起就会把刚写的备注抹掉。
   * 单独存一份，只有 `peers/note` 和登记接口会改它。
   */
  const peerNotes = new Map(peers.map((item) => [item.id, typeof item.note === 'string' ? item.note : '']))

  /** 固定到左栏的节点 id：用户收藏哪几个，左栏就只列哪几个。 */
  const pinnedFile = join(settings.stateDir, 'pinned.json')
  let pinned = readPinned(pinnedFile)

  /** TEMP-DIAG：Host 侧也往 stateDir/diag.log 写一行（渲染器与 Host 的日志落到同一处好对照）。 */
  const hostDiag = (text) => {
    try {
      mkdirSync(settings.stateDir, { recursive: true })
      appendFileSync(join(settings.stateDir, 'diag.log'), `${new Date().toISOString()} ${text}\n`)
    } catch {
      // 诊断写盘失败不该影响主流程。
    }
  }

  const handleRemotePeers = async (endpoint, payload, signal) => {
    try {
      switch (endpoint) {
        case 'status':
          return ok(statusOf())
        case 'peers/list':
          return ok({ peers })
        case 'peers/sync':
          // 手动刷新：不等下一轮 3 秒，立刻读内核表、补转发口，再回最新清单。
          await syncGatewayNodes()
          return ok({ peers })
        case 'pin/list':
          return ok({ pinned })
        case 'task/live': {
          // 会话里的任务卡按节点取最近一次任务的过程；表在内存里，进程重启就没了。
          const node = typeof payload?.node === 'string' ? payload.node.trim() : ''
          const tasks = [...liveTaskOfPeer.values()]
            .filter((item) => node === '' || item.node === node)
            .map((item) => ({
              node: item.node,
              text: item.text,
              elapsedMs: Date.now() - item.startedAt,
              done: item.done,
              reason: item.reason,
            }))
          return ok({ tasks })
        }
        case 'transfer/live': {
          // 会话里的传输卡按 id 或节点取当前传输；表在内存里，进程重启就没了。
          const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
          const node = typeof payload?.node === 'string' ? payload.node.trim() : ''
          const transfers = transferStatus()
            .filter((item) => id === '' || item.id === id)
            .filter((item) => node === '' || item.node === node)
          return ok({ transfers })
        }
        case 'sync/status':
          return ok(syncStatusOf())
        case 'sync/enable':
          // 区块总开关只管本机：动它不去开关对端的同步。
          return ok(await syncSetMaster(payload?.on === true))
        case 'sync/record/upsert': {
          const record = syncNormalizeRecord(payload?.record)
          const peer = peerById(record.peerId)
          if (peer === undefined) return fail('remote-peers/bad-peer', '先指定一个在清单里的同步节点')
          const state = syncLoad()
          const existing = state.records.find((item) => item.uuid === record.uuid)
          // 记录本身也按更新时间后写胜：两端谁最后改谁说了算。
          if (existing !== undefined && existing.updatedAt > record.updatedAt) return ok(syncStatusOf())
          record.updatedAt = Date.now()
          state.records = state.records.filter((item) => item.uuid !== record.uuid)
          state.records.push(record)
          delete state.tombstones[record.uuid]
          syncSave()
          await startSyncDaemon()
          await syncApplyRecord(record).catch((error) => hostDiag(`sync apply ${record.uuid}: ${String(error?.message ?? error)}`))
          await syncPushRecords(peer).catch(() => { /* 对端离线：等下一次重建时补发 */ })
          return ok(syncStatusOf())
        }
        case 'sync/record/delete': {
          const uuid = typeof payload?.uuid === 'string' ? payload.uuid : ''
          if (uuid === '') return fail('remote-peers/bad-request', '需要 uuid')
          const state = syncLoad()
          const record = state.records.find((item) => item.uuid === uuid)
          state.records = state.records.filter((item) => item.uuid !== uuid)
          state.tombstones[uuid] = Date.now()
          syncSave()
          if (record !== undefined) {
            await pauseSyncFolder(syncFolderIdOf(record), true)
            const peer = peerById(record.peerId)
            if (peer !== undefined) await syncPushRecords(peer).catch(() => { /* 离线就攒着 */ })
          }
          return ok(syncStatusOf())
        }
        case 'sync/probe': {
          // 建记录前看一眼两边的目录：都非空才需要让用户选「合并 / 以哪端为准」。
          // 不给 peerId 就探测本端路径，给就转发对端。
          const path = String(payload?.path ?? '')
          const peerId = typeof payload?.peerId === 'string' ? payload.peerId : ''
          if (peerId === '') return ok(syncDirProbe(path))
          const peer = peerById(peerId)
          if (peer === undefined) return fail('remote-peers/bad-peer', '这个节点已经不在清单里了')
          const answer = await peerJson(peer, '/remote-peers/sync/probe', { path }, AbortSignal.timeout(8000))
          if (typeof answer?.error === 'string') return fail('remote-peers/sync-probe', answer.error)
          return ok(answer)
        }
        case 'pin/set': {
          const id = typeof payload?.id === 'string' ? payload.id : ''
          if (id === '') return fail('remote-peers/bad-request', '需要 id')
          pinned = payload?.on === true
            ? (pinned.includes(id) ? pinned : [...pinned, id])
            : pinned.filter((item) => item !== id)
          writePinned(pinnedFile, pinned)
          return ok({ pinned })
        }
        case 'peers/note': {
          const id = typeof payload?.id === 'string' ? payload.id : ''
          if (id === '') return fail('remote-peers/bad-request', '需要 id')
          if (typeof payload?.note !== 'string') return fail('remote-peers/bad-request', '需要备注文本（空串表示清空）')
          if (peerById(id) === undefined) return fail('remote-peers/bad-peer', '这个节点已经不在清单里了')
          const note = payload.note.trim()
          peerNotes.set(id, note)
          peers = peers.map((item) => (item.id === id ? { ...item, note } : item))
          writePeers(peersFile, peers)
          return ok({ peers })
        }
        case 'peers/upsert': {
          const entry = normalizePeer(payload)
          if (entry === undefined) return fail('remote-peers/bad-peer', '需要 host、port，port 1–65535')
          // id 全局唯一（网关节点用 `gateway-<vip>`，手工节点不许占这段命名空间）。
          const providedId = typeof payload?.id === 'string' ? payload.id.trim() : ''
          if (providedId !== '' && providedId.startsWith('gateway-') && peerById(providedId) === undefined) {
            return fail('remote-peers/reserved-id', 'id 不能以 gateway- 开头，这段留给网关自动推导的节点')
          }
          // 地址只在同一渠道内不能重复：换个渠道天然隔离，允许同 host:port。
          const clash = peers.find((item) => item.id !== entry.id
            && modeOfPeer(item) === modeOfPeer(entry)
            && item.host === entry.host
            && item.port === entry.port)
          if (clash !== undefined) {
            return fail('remote-peers/duplicate-endpoint', `${modeOfPeer(entry) === 'gateway' ? '跨域网关' : '局域网'}里已有「${clash.name}」使用 ${entry.host}:${entry.port}`)
          }
          const existing = peerById(entry.id)
          if (entry.note !== '') peerNotes.set(entry.id, entry.note)
          peers = existing === undefined
            ? [...peers, entry]
            : peers.map((item) => (item.id === entry.id ? entry : item))
          writePeers(peersFile, peers)
          return ok({ peers, saved: entry.id })
        }
        case 'peers/remove': {          const id = typeof payload?.id === 'string' ? payload.id : undefined
          if (id === undefined) return fail('remote-peers/bad-request', '需要 id')
          const removed = peers.find((item) => item.id === id)
          peers = peers.filter((item) => item.id !== id)
          peerNotes.delete(id)
          writePeers(peersFile, peers)
          // 网关节点由内核表推导：只记一笔「不要再加回来」，下一轮同步自然跳过。
          if (removed?.via === 'gateway' && removed.gateway !== undefined) hiddenVips.add(removed.gateway.vip)
          return ok({ peers })
        }
        case 'peers/ping':
          return ok(await pingPeer(payload?.id, signal))
        case 'ssh/status':
          return ok(sshSnapshot())
        case 'ssh/enable': {
          try {
            return ok(await sshToggle(true))
          } catch (error) {
            return fail(error?.code ?? 'ssh/enable-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/disable':
          return ok(await sshToggle(false))
        case 'ssh/access':
          return ok(sshSetAccess(payload?.mode))
        case 'ssh/openPath': {
          try {
            return ok(await sshOpenPath(payload?.path))
          } catch (error) {
            return fail(error?.code ?? 'ssh/open-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/peerStatus':
          return ok(await sshPeerStatus(payload?.id))
        case 'ssh/peerProbe':
          return ok(await sshProbePeer(payload?.id))
        case 'ssh/connect': {
          try {
            return ok(await sshConnect(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/connect-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/exec': {
          try {
            return ok(await sshExec(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/exec-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftp': {
          try {
            return ok(await sshSftpSnapshot(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpList': {
          try {
            return ok(await sshSftpList(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpStat': {
          try {
            return ok(await sshSftpStat(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpDownload': {
          try {
            return ok(await sshSftpDownload(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpRoots': {
          try {
            return ok(await sshSftpRoots(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/elevate/peer': {
          try {
            return ok(await sshElevatePeer(String(payload?.id ?? ''), String(payload?.mode ?? ''), payload?.ttlMs))
          } catch (error) {
            return fail(error?.code ?? 'ssh/peer-access-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpMkdir': {
          try {
            return ok(await sshSftpMkdir(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpRename': {
          try {
            return ok(await sshSftpRename(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpRemove': {
          try {
            return ok(await sshSftpRemove(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpPut': {
          try {
            return ok(await sshSftpPut(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/sftpLocal': {
          try {
            return ok(await sshSftpLocal(payload))
          } catch (error) {
            return fail(error?.code ?? 'ssh/sftp-failed', error instanceof Error ? error.message : String(error))
          }
        }
        case 'ssh/close':
          dropSftpChannel(typeof payload?.sessionId === 'string' ? payload.sessionId : '')
          return ok(sshClose(payload?.sessionId))
        case 'proxy':
          return ok({ result: await forward(payload, signal) })
        case 'file/size': {
          const id = typeof payload?.id === 'string' ? payload.id : ''
          const peerEntry = peerById(id)
          if (peerEntry === undefined) return fail('remote-peers/unknown-peer', `未知节点 ${JSON.stringify(id)}`)
          const source = typeof payload?.path === 'string' ? payload.path : ''
          if (!isAbsoluteFsPath(source)) return fail('remote-peers/bad-path', '需要绝对文件路径')
          const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
          const probe = await remoteProbeOf(peerEntry, source, sessionId, signal)
          const size = typeof probe.size === 'number' && probe.size > 0 ? probe.size : undefined
          hostDiag(`size host ${source} session=${sessionId === '' ? '-' : sessionId} -> ${String(size ?? 'unknown')}`)
          if (probe.missing === true) return fail('remote-peers/file-missing', '对端上没有这份文件（可能已被清理或移动）')
          if (size === undefined) return fail('remote-peers/size-unknown', '对端没有给出文件大小')
          return ok({ size })
        }
        case 'file/sizes': {
          // 批量版：一次 RPC 带多条路径，Host 内小并发向阳端 stat；逐项失败只让该项为 null，
          // 不让一个坏路径拖垮整批（前端把 null 记成 error 占位，不再重问）。
          const id = typeof payload?.id === 'string' ? payload.id : ''
          const peerEntry = peerById(id)
          if (peerEntry === undefined) return fail('remote-peers/unknown-peer', `未知节点 ${JSON.stringify(id)}`)
          const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
          const wanted = Array.isArray(payload?.paths) ? payload.paths : []
          const paths = wanted
            .filter((item) => typeof item === 'string' && item !== '' && !item.includes('\0') && isAbsoluteFsPath(item))
            .slice(0, 200)
          if (paths.length === 0) return ok({ sizes: {}, locals: {}, missing: {} })
          const sizes = {}
          const locals = {}
          const missing = {}
          await runPool(paths, 4, async (source) => {
            // 「本机是否已有副本」是纯本地 stat，顺路带回给前端，卡片据此显示「已下载」。
            locals[source] = hasLocalCopy(localCopyPathOf(peerEntry.id, source))
            try {
              const size = await remoteSizeOf(peerEntry, source, sessionId, signal)
              sizes[source] = typeof size === 'number' && size > 0 ? size : null
            } catch (error) {
              logger.warn('remote-peers: 批量取大小失败 %s: %s', source, String(error))
              sizes[source] = null
            }
          })
          hostDiag(`size batch ${paths.length} -> ${paths.filter((item) => typeof sizes[item] === 'number').length} hit, ${paths.filter((item) => locals[item] === true).length} local`)
          return ok({ sizes, locals, missing })
        }
        case 'open-local':
          return ok(await openLocal(payload, signal))
        case 'local/copy': {
          // 「显示文件位置」用的探针：只回答本机有没有这份副本，绝不顺手去下载。
          const id = typeof payload?.id === 'string' ? payload.id : ''
          const peerEntry = peerById(id)
          if (peerEntry === undefined) return fail('remote-peers/unknown-peer', `未知节点 ${JSON.stringify(id)}`)
          const source = typeof payload?.path === 'string' ? payload.path : ''
          if (source === '' || source.includes('\0') || !isAbsoluteFsPath(source)) {
            return fail('remote-peers/bad-path', '需要绝对文件路径')
          }
          const local = localCopyPathOf(peerEntry.id, source)
          return ok({ exists: hasLocalCopy(local), path: local })
        }
        case 'download/status': {
          // 在跑的传输清单：新页面/重开面板据此把进度长回来（Host 才是进度的权威来源）。
          return ok({
            transfers: [...liveTransfers.values()].map((entry) => ({
              key: entry.key,
              peerId: entry.peerId,
              path: entry.path,
              name: entry.name,
              localPath: entry.localPath,
              phase: entry.phase,
              failure: entry.failure,
              loaded: entry.loaded,
              total: entry.total,
              startedAt: entry.startedAt,
            })),
          })
        }
        case 'download/save': {
          // 不再弹「另存为」：直接落到本机副本目录。已有副本就当场返回 `reused`，一次字节都不取。
          const id = typeof payload?.id === 'string' ? payload.id : ''
          const peerEntry = peerById(id)
          if (peerEntry === undefined) return fail('remote-peers/unknown-peer', `未知节点 ${JSON.stringify(id)}`)
          const source = typeof payload?.path === 'string' ? payload.path : ''
          if (source === '' || source.includes('\0') || !isAbsoluteFsPath(source)) {
            return fail('remote-peers/bad-path', '需要绝对文件路径')
          }
          const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
          // 点下载先确认这份文件还在：对端已清理掉就直接回「不存在」，不建任务、不进 loading。
          const localPath = localCopyPathOf(peerEntry.id, source)
          if (!hasLocalCopy(localPath) && (await remoteProbeOf(peerEntry, source, sessionId, signal)).missing === true) {
            return fail('remote-peers/file-missing', '对端上没有这份文件（可能已被清理或移动）')
          }
          const started = startCopy(peerEntry, source, sessionId, '下载')
          return ok({
            key: started.key,
            total: started.entry?.total ?? 0,
            phase: started.reused ? 'done' : 'downloading',
            localPath: started.local,
            reused: started.reused,
          })
        }
        case 'download/cancel': {
          // 取消允许两种寻址：精确 key，或 id + path（分隔符/大小写对不上时按路径找）。
          const key = typeof payload?.key === 'string' ? payload.key : ''
          const byId = typeof payload?.id === 'string' ? payload.id : ''
          const byPath = typeof payload?.path === 'string' ? payload.path : ''
          const samePath = (value) => String(value).replace(/[/\\]+/gu, '\\').toLowerCase()
          const target = liveTransfers.get(key)
            ?? (byPath === ''
              ? undefined
              : [...liveTransfers.values()].find((entry) => (byId === '' || entry.peerId === byId) && samePath(entry.path) === samePath(byPath)))
          // 已经没有这条任务也算取消成功：前端只需要一个「停掉它」的回答，不该再弹失败。
          if (target === undefined) return ok({ cancelled: key, missing: true })
          target.abort?.()
          liveTransfers.delete(target.key)
          return ok({ cancelled: target.key })
        }
        case 'gateway/status':
          return ok(await gatewayStatusOf())
        case 'gateway/download':
          return ok(await downloadGateway())
        case 'gateway/enable':
          return ok(await enableGateway())
        case 'gateway/disable':
          return ok(await disableGateway())
        case 'gateway/join':
          return ok(await joinGateway(payload?.code))
        case 'gateway/reset':
          return ok(await resetGateway())
        case 'gateway/relay':
          return ok(await setRelay(payload))
        case 'gateway/relay-script':
          return ok({ script: relayScriptOf(payload?.mode === 'uninstall' ? 'uninstall' : 'install') })
        case 'gateway/relay-probe':
          return ok(await probeRelay(payload))
        case 'diag': {
          // TEMP-DIAG：把渲染器一侧探测到的结果落到 stateDir/diag.log（渲染器 console 无处可看）。
          const line = `${new Date().toISOString()} ${JSON.stringify(payload)}\n`
          mkdirSync(settings.stateDir, { recursive: true })
          appendFileSync(join(settings.stateDir, 'diag.log'), line)
          return ok({})
        }
        default:
          return fail('remote-peers/unknown-endpoint', `未知端点 ${JSON.stringify(endpoint)}`)
      }
    } catch (error) {
      logger.warn('remote-peers: /remote-peers %s 失败 %s', endpoint, String(error))
      return fail('remote-peers/internal', String(error instanceof Error ? error.message : error))
    }
  }

  // 热重载时上一个实例可能还占着通道，注册会在同一毫秒失败；退避重试而不是让 apply 半途死掉。
  const registerChannel = (attempt = 0) => {
    try {
      connection.rpc.handle('/remote-peers', handleRemotePeers)
      mark(`rpc channel ready (attempt ${attempt})`)
    } catch (error) {
      if (attempt < 12) {
        mark(`rpc retry ${attempt}: ${String(error)}`)
        setTimeout(() => registerChannel(attempt + 1), 250)
        return
      }
      mark(`rpc throw ${error?.stack ?? error}`)
    }
  }
  registerChannel()

  // ── 跨域网关（EasyTier，免管理员）────────────────────────────────────
  // 内核以 no_tun 模式运行（写进配置 toml 的 flags）：不建虚拟网卡、不请求提权，节点之间仍可用虚拟 IP 互相访问；
  // 本机再用 `--port-forward` 把每个网关节点的网关端口提到 127.0.0.1，既有 RPC 只认 host:port。
  /** 网名前缀的规则：建网、改前缀共用一条，别两处各写一份。 */
  const NETWORK_PREFIX_RE = /^[a-z0-9][a-z0-9-]{0,30}-$/u
  /** 内核认的接入协议；表单不再选协议，但从别人连接码带过来的可能不是 tcp。 */
  const RELAY_PROTOS = ['tcp', 'udp', 'ws', 'wss']

  const gatewayFile = join(settings.stateDir, 'gateway.json')
  const gatewayBin = join(settings.stateDir, 'easytier', GATEWAY.version)
  const gatewayLog = join(settings.stateDir, 'easytier-core.log')
  // 内核从可写配置目录启动：2.7.1 纯命令行启动的实例把配置判为只读，RPC 加转发规则会被拒；
  // 把网络身份/中继/监听口写进目录里的 toml，实例才是 EDITABLE，运行期才能挂本地转发口。
  const gatewayConfigDir = join(settings.stateDir, 'et-config')
  const gatewayConfigFile = join(gatewayConfigDir, 'instance.toml')
  let gateway = loadGateway(gatewayFile)
  /** 派生口令的当前值：模块级的转发函数只认它，网关一有变化就刷新。 */
  activePeerKey = peerKey()
  // 端口只由虚拟地址决定：先读到本机身份，再交给 applyGatewayIdentity() 起。
  let gatewayChild = undefined
  let gatewayPhase = 'off'
  let gatewayError = ''
  let gatewayDownloading = false
  /** 本会话已经给哪些虚拟地址加过转发口：规则跟着内核进程走，内核换了就清空。 */
  const forwardedVips = new Set()
  /** 同理：SSH 转发口按「虚拟地址:端口」记账，重复连接不再叠第二条相同规则。 */
  const sshForwards = new Set()

  /**
   * 网关身份变了（启用、加入、换网）就重算监听口。
   * 端口是约定的：别人按你的虚拟地址算出这个数来连你，临时换端口等于谁也找不到你。
   */
  async function applyGatewayIdentity() {
    if (activeMode !== 'gateway') return
    const want = listenerPort()
    const bound = server.address()
    const current = typeof bound === 'object' && bound !== null ? bound.port : 0
    if (server.listening && current === want) return
    await stopListener()
    startListener()
    await waitListening(2000)
  }

  // 启动时读到网关身份后对齐到约定端口；没入网就没有口可开。
  void applyGatewayIdentity()

  /** 切换网关开关的唯一入口：开着就是网关模式，关掉就完全不监听。 */
  function settleMode(mode) {
    activeMode = mode === 'gateway' ? 'gateway' : ''
    gateway.enabled = activeMode === 'gateway'
    activePeerKey = peerKey()
    try {
      writeFileSync(modesFile, `${JSON.stringify({ active: activeMode }, null, 2)}\n`)
    } catch (error) {
      hostDiag(`write modes ${String(error)}`)
    }
    saveGateway()
  }

  const gatewayExeName = () => (process.platform === 'win32' ? 'easytier-core.exe' : 'easytier-core')
  const gatewayCliName = () => (process.platform === 'win32' ? 'easytier-cli.exe' : 'easytier-cli')

  /** 内核可执行文件：用户指定的路径优先，其次是自己解压的那份。 */
  const corePathOf = () => {
    if (gateway.corePath !== '' && existsSync(gateway.corePath)) return gateway.corePath
    const local = join(gatewayBin, gatewayExeName())
    return existsSync(local) ? local : undefined
  }

  const cliPathOf = () => {
    const core = corePathOf()
    return core === undefined ? undefined : join(dirname(core), gatewayCliName())
  }

  function loadGateway(file) {
    const base = {
      enabled: false,
      role: 'host',
      network: { name: '', secret: '' },
      relay: [GATEWAY.relay],
      relaySource: 'default',
      prefix: GATEWAY.networkPrefix,
      vip: '',
      // 内核自己监听的两个口是死号：不参与换算，也不允许顺移。
      listenPort: GATEWAY.relayListenPort,
      rpcPort: GATEWAY.rpcPort,
      corePath: '',
      pid: 0,
    }
    const parsed = existsSync(file) ? safeParse(readFileSync(file, 'utf8')) : undefined
    if (parsed === null || typeof parsed !== 'object') return base
    const prefix = typeof parsed.prefix === 'string' && NETWORK_PREFIX_RE.test(parsed.prefix)
      ? parsed.prefix
      : GATEWAY.networkPrefix
    return {
      ...base,
      enabled: parsed.enabled === true,
      role: parsed.role === 'joiner' ? 'joiner' : 'host',
      network: { name: String(parsed.network?.name ?? ''), secret: String(parsed.network?.secret ?? '') },
      relay: Array.isArray(parsed.relay) && parsed.relay.length > 0 ? parsed.relay.map(String) : base.relay,
      relaySource: parsed.relaySource === 'custom' ? 'custom' : 'default',
      prefix,
      vip: typeof parsed.vip === 'string' ? parsed.vip : '',
      corePath: typeof parsed.corePath === 'string' ? parsed.corePath : '',
      pid: Number(parsed.pid) || 0,
    }
  }

  function saveGateway() {
    writeFileSync(gatewayFile, `${JSON.stringify(gateway, null, 2)}\n`)
  }

  /** 本机在这个虚拟网里的地址：建网一方固定 .1，加入方按实例 id 散列到 .20–.219。 */
  function pickVip() {
    const digest = createHash('sha1').update(state.instanceId).digest('hex')
    return `${GATEWAY.ipv4Prefix}${(parseInt(digest.slice(0, 6), 16) % 200) + 20}`
  }

  /** 网名 = 可配前缀 + 8 位随机；换网只换随机段，白名单靠前缀认人。 */
  const newNetworkName = () => `${gateway.prefix}${randomBytes(4).toString('hex')}`

  /** 一行中继配置（协议 + 地址 + 端口）落成内核认的 `scheme://host:port`。 */
  function normalizeRelay(row) {
    const host = String(row?.host ?? '').trim()
    if (host === '') throw new Error('自建中继要填地址')
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]*)$/u.test(host)) throw new Error(`中继地址不合法：${host}`)
    const proto = RELAY_PROTOS.includes(String(row?.proto)) ? String(row.proto) : 'tcp'
    const port = Number(row?.port ?? GATEWAY.relayPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`中继端口不合法：${String(row?.port)}`)
    return `${proto}://${host}:${port}`
  }

  /** 连接失败的码翻成人话：这些是用户在防火墙上唯一要改的东西。 */
  const PROBE_WORDS = {
    ECONNREFUSED: '端口没开',
    ENOTFOUND: '地址解析不了',
    EAI_AGAIN: '地址解析不了',
    EHOSTUNREACH: '地址不可达',
    ENETUNREACH: '地址不可达',
    ECONNRESET: '连上被重置',
  }

  /**
   * 试连一个中继：3 秒内做一次 TCP 握手。
   * UDP 没有握手，能不能真走只能等组网后看，所以这里统一探同一端口的 TCP。
   */
  function probeRelay(row) {
    let address
    try {
      address = normalizeRelay(row)
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    const { hostname, port } = new URL(address)
    return new Promise((settle) => {
      const started = Date.now()
      const socket = createConnection({ host: hostname, port: Number(port) })
      const done = (result) => {
        socket.removeAllListeners()
        socket.destroy()
        settle({ ...result, address })
      }
      socket.once('connect', () => done({ ok: true, ms: Date.now() - started }))
      socket.once('error', (error) => done({ ok: false, error: PROBE_WORDS[error?.code] ?? String(error?.code || error?.message || error) }))
      socket.setTimeout(GATEWAY.probeTimeout, () => done({ ok: false, error: '3 秒内没响应' }))
    })
  }

  /** toml 基础字符串：JSON 转义与 toml 普通字符串兼容，直接复用 JSON.stringify 包一层双引号。 */
  const tomlString = (text) => JSON.stringify(String(text ?? ''))

  /**
   * 把网关身份落成内核认的 toml，放进配置目录。
   * 网络名/密钥/中继/虚拟地址/监听口都来自这份文件，命令行不再传任何网络选项——
   * 否则 2.7.1 会把实例判成只读，RPC 加转发规则被拒。
   */
  function writeGatewayConfig() {
    mkdirSync(gatewayConfigDir, { recursive: true })
    // 清掉目录里残留的旧 toml，避免内核一次加载多个实例。
    for (const entry of safeReaddir(gatewayConfigDir)) {
      const full = join(gatewayConfigDir, entry)
      if (full.endsWith('.toml') && full !== gatewayConfigFile) {
        try { rmSync(full, { force: true }) } catch { /* 占用就留着 */ }
      }
    }
    const listeners = [
      `tcp://0.0.0.0:${gateway.listenPort}`,
      `udp://0.0.0.0:${gateway.listenPort}`,
    ]
    const peers = gateway.relay.map((u) => String(u).trim()).filter((u) => u !== '')
    const lines = [
      `hostname = ${tomlString(`${hostname()}@${NODE_KIND}`)}`,
      `ipv4 = ${tomlString(gateway.vip)}`,
      `listeners = ${JSON.stringify(listeners)}`,
      '',
      '[network_identity]',
      `network_name = ${tomlString(gateway.network.name)}`,
      `network_secret = ${tomlString(gateway.network.secret)}`,
      '',
    ]
    for (const uri of peers) {
      lines.push('[[peer]]', `uri = ${tomlString(uri)}`, '')
    }
    lines.push('[flags]', 'no_tun = true', 'enable_udp_fec = true', '')
    writeFileSync(gatewayConfigFile, lines.join('\n'))
  }

  function coreArgs() {
    // 网络身份全部来自配置目录里的 toml；命令行只留配置目录与 RPC 口（rpc-portal 是独立字段，不触发只读合并）。
    return [
      '--config-dir', gatewayConfigDir,
      '--rpc-portal', `127.0.0.1:${gateway.rpcPort}`,
    ]
  }

  /** 跑一条命令并收齐输出（超时直接杀掉，不让状态查询挂住面板）。 */
  function runCommand(command, args, timeoutMs) {
    return new Promise((resolve) => {
      const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } }, timeoutMs)
      child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
      child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
      child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(error) }) })
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }) })
    })
  }

  /** 发布包在仓库里的相对路径：镜像只是给它换前缀。 */
  function releasePathOf() {
    const os = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'macos' : undefined
    const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x86_64' : undefined
    if (os === undefined || arch === undefined) return undefined
    const tag = `v${GATEWAY.version}`
    return `/EasyTier/EasyTier/releases/download/${tag}/easytier-${os}-${arch}-${tag}.zip`
  }

  /** 内核缺失时就地下载并摊平解压（首次 33MB，之后直接用）。GitHub 不通时按镜像顺序再试。 */
  async function ensureCore() {
    const ready = corePathOf()
    if (ready !== undefined) return ready
    const path = releasePathOf()
    if (path === undefined) throw new Error(`本平台（${process.platform}/${process.arch}）没有可自动下载的 EasyTier 内核，请手动放一份 easytier-core 到 ${gatewayBin}`)
    mkdirSync(gatewayBin, { recursive: true })
    const zip = join(gatewayBin, 'easytier.zip')
    let lastError = '所有下载源都失败了'
    for (const mirror of GATEWAY.releaseMirrors) {
      const url = `${mirror}${path}`
      try {
        logger.info('remote-peers: 下载 EasyTier 内核 %s', url)
        const response = await fetch(url, { redirect: 'follow' })
        if (!response.ok) { lastError = `${mirror} HTTP ${response.status}`; continue }
        await pipeline(Readable.fromWeb(response.body), createWriteStream(zip))
        lastError = ''
        break
      } catch (error) {
        lastError = `${mirror} ${error instanceof Error ? error.message : String(error)}`
      }
    }
    if (lastError !== '') {
      rmSync(zip, { force: true })
      throw new Error(`下载 EasyTier 内核失败：${lastError}`)
    }
    const unpacked = join(gatewayBin, 'unpack')
    rmSync(unpacked, { recursive: true, force: true })
    mkdirSync(unpacked, { recursive: true })
    const untar = await runCommand('tar', ['-xf', zip, '-C', unpacked], 180000)
    if (untar.code !== 0) throw new Error(`解压 EasyTier 内核失败：${untar.stderr.trim() === '' ? untar.code : untar.stderr.trim()}`)
    for (const name of safeReaddir(unpacked)) {
      const inner = join(unpacked, name)
      if (!statSync(inner).isDirectory()) continue
      for (const file of safeReaddir(inner)) {
        const target = join(gatewayBin, file)
        if (existsSync(target)) continue
        try { renameSync(join(inner, file), target) } catch { /* 个别文件（如驱动）可能被占用，跳过 */ }
      }
    }
    rmSync(zip, { force: true })
    rmSync(unpacked, { recursive: true, force: true })
    const exe = join(gatewayBin, gatewayExeName())
    if (!existsSync(exe)) throw new Error('解压后没有找到 easytier-core')
    if (process.platform !== 'win32') {
      try { chmodSync(exe, 0o755) } catch { /* 拿不到执行位就交给用户手动 chmod */ }
    }
    return exe
  }

  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch { return false }
  }

  /** 等内核的 RPC 门户能答出本机虚拟 IP。 */
  async function waitCoreReady(timeoutMs) {
    const cli = cliPathOf()
    if (cli === undefined) return false
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const probe = await runCommand(cli, ['--rpc-portal', `127.0.0.1:${gateway.rpcPort}`, 'node'], 4000)
      if (probe.code === 0 && probe.stdout.includes(gateway.vip)) return true
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    return false
  }

  async function startCore() {
    // 转发规则挂在运行中的内核上：换一次进程就清一次账，由同步循环按约定补回来。
    forwardedVips.clear()
    sshForwards.clear()
    if (gateway.network.name === '') {
      gateway.network = { name: newNetworkName(), secret: randomBytes(24).toString('base64url') }
    }
    if (gateway.vip === '') gateway.vip = gateway.role === 'joiner' ? pickVip() : `${GATEWAY.ipv4Prefix}1`
    // 上次 apply 起的内核还活着：接管它，不起第二个进程。
    if (gatewayChild === undefined && pidAlive(gateway.pid)) {
      gatewayPhase = 'starting'
      if (await waitCoreReady(3000)) { gatewayPhase = 'running'; gatewayError = ''; return }
      await stopCore()
    }
    // 内核的两个口是死号：占用就直接起不来并在面板上报错，不顺移——顺移等于把自己的端口偷偷换了。
    saveGateway()
    // 先落可写配置 toml，再起内核；身份/中继/监听口变了都随这次启动刷新。
    writeGatewayConfig()
    gatewayPhase = 'starting'
    gatewayError = ''
    const core = await ensureCore()
    mkdirSync(settings.stateDir, { recursive: true })
    const sink = createWriteStream(gatewayLog, { flags: 'a' })
    // spawn 需要已经打开的文件描述符：等流 open 之后再交给它。
    await new Promise((resolve) => { sink.once('open', resolve); sink.once('error', resolve) })
    const child = spawn(core, coreArgs(), { windowsHide: true, stdio: ['ignore', sink, sink] })
    gatewayChild = child
    // 转发规则只活在进程里：新内核起来后一律重加一遍。
    forwardedVips.clear()
    sshForwards.clear()
    gateway.pid = child.pid ?? 0
    saveGateway()
    child.on('exit', (code) => {
      if (gatewayChild !== child) return
      gatewayChild = undefined
      forwardedVips.clear()
      sshForwards.clear()
      hostDiag(`easytier-core exit ${String(code)}`)
      if (!gateway.enabled) { gatewayPhase = 'off'; return }
      gatewayPhase = 'starting'
      // 崩了就拉一次；这次还起不来就把错误留在状态里等用户点。
      setTimeout(() => {
        if (!gateway.enabled || gatewayChild !== undefined) return
        void startCore().catch((error) => { gatewayPhase = 'error'; gatewayError = String(error?.message ?? error) })
      }, 2000)
    })
    if (!(await waitCoreReady(15000))) throw new Error('EasyTier 内核 15 秒内没有就绪（详见 easytier-core.log）')
    gatewayPhase = 'running'
  }

  async function stopCore() {
    const pid = gatewayChild?.pid ?? gateway.pid
    gatewayChild = undefined
    if (pidAlive(pid)) {
      try { process.kill(pid) } catch { /* 已退出 */ }
      const deadline = Date.now() + 3000
      while (Date.now() < deadline && pidAlive(pid)) await new Promise((resolve) => setTimeout(resolve, 200))
    }
    gateway.pid = 0
    forwardedVips.clear()
    sshForwards.clear()
    saveGateway()
  }

  /**
   * 隧道刚建好的第一跳会空一次（转发口先接受连接、路由还没通，连接当场被关）。
   * 这里先用一次 hello 把路径焐热，免得住户第一次点开节点就吃到一个假故障。
   */
  async function warmGatewayPeers(timeoutMs) {
    const targets = peers.filter((item) => item.via === 'gateway')
    if (targets.length === 0) return
    const deadline = Date.now() + timeoutMs
    for (const peerEntry of targets) {
      // 连续两次成功才算焐热：隧道重建后的第一条连接仍可能被掐掉。
      let streak = 0
      while (Date.now() < deadline && streak < 2) {
        try {
          const response = await fetch(`http://127.0.0.1:${peerEntry.port}/remote-peers/hello`, {
            headers: peerHeaders(peerEntry),
            signal: AbortSignal.timeout(4000),
          })
          await response.text().catch(() => '')
          streak = response.ok ? streak + 1 : 0
          if (streak > 0) await new Promise((resolve) => setTimeout(resolve, 150))
        } catch {
          // 路由还没通，等一拍再来。
          streak = 0
        }
        if (streak < 2) await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
  }

  function parseCliTable(text) {
    const lines = String(text).split('\n').map((line) => line.trim()).filter((line) => line.startsWith('|'))
    if (lines.length < 3) return []
    const header = lines[0].split('|').slice(1, -1).map((cell) => cell.trim())
    return lines.slice(2).map((line) => {
      const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
      const row = {}
      for (const [index, key] of header.entries()) row[key] = cells[index] ?? ''
      return row
    })
  }

  /**
   * 连接码只带「怎么进这张网」：网名、secret、中继、以及本机的虚拟地址。
   * 端口由虚拟地址约定、口令由 secret 派生，都不必写进码里。
   */
  function buildCode() {
    const payload = {
      v: 1,
      net: gateway.network.name,
      secret: gateway.network.secret,
      relay: gateway.relay,
      me: {
        id: state.instanceId,
        name: hostname(),
        vip: gateway.vip,
      },
    }
    return `DSHG1-${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
  }

  function parseCode(text) {
    const body = String(text ?? '').replace(/\s+/gu, '')
    if (!body.startsWith('DSHG1-')) return undefined
    let parsed
    try { parsed = JSON.parse(Buffer.from(body.slice('DSHG1-'.length), 'base64url').toString('utf8')) } catch { return undefined }
    if (parsed === null || typeof parsed !== 'object') return undefined
    const net = typeof parsed.net === 'string' ? parsed.net : ''
    const secret = typeof parsed.secret === 'string' ? parsed.secret : ''
    const vip = typeof parsed.me?.vip === 'string' ? parsed.me.vip : ''
    if (net === '' || secret === '' || vip === '') return undefined
    return {
      net,
      secret,
      vip,
      relay: Array.isArray(parsed.relay) ? parsed.relay.map(String) : [],
      me: { id: String(parsed.me?.id ?? ''), name: String(parsed.me?.name ?? '') },
    }
  }

  /** 内核 peer 表：节点发现的唯一来源，面板与同步循环共用。 */
  async function peerRows() {
    const cli = cliPathOf()
    if (cli === undefined || gatewayPhase !== 'running') return []
    const result = await runCommand(cli, ['--rpc-portal', `127.0.0.1:${gateway.rpcPort}`, 'peer'], 6000)
    return parseCliTable(result.stdout)
  }

  async function gatewayStatusOf() {
    const rows = await peerRows()
    const online = rows
      .filter((row) => String(row.cost ?? '').toLowerCase() !== 'local' && String(row.ipv4 ?? '').trim() !== '')
      .map((row) => ({ vip: String(row.ipv4 ?? '').trim().split('/')[0], host: splitNodeLabel(row.hostname).name, latency: String(row['lat(ms)'] ?? ''), tunnel: String(row.tunnel ?? '') }))
    return {
      enabled: gateway.enabled,
      active: activeMode === 'gateway',
      downloaded: corePathOf() !== undefined,
      downloading: gatewayDownloading,
      listening: server.listening,
      phase: gatewayPhase,
      error: gatewayError,
      vip: gateway.vip,
      networkName: gateway.network.name,
      prefix: gateway.prefix,
      relay: gateway.relay,
      relaySource: gateway.relaySource,
      coreVersion: GATEWAY.version,
      online,
      code: gateway.enabled ? buildCode() : '',
    }
  }

  /** 内核是独立的一步：没点「下载内核」之前，启用/加入都先拒绝，避免让人对着一个卡死的按钮等 33MB。 */
  function requireCore() {
    if (corePathOf() === undefined) {
      const error = new Error('EasyTier 内核还没下载，请先点「下载内核」')
      error.code = 'remote-peers/kernel-missing'
      throw error
    }
  }

  async function downloadGateway() {
    if (gatewayDownloading) return await gatewayStatusOf()
    gatewayDownloading = true
    try {
      await ensureCore()
      gatewayError = ''
    } catch (error) {
      gatewayError = String(error?.message ?? error)
      throw error
    } finally {
      gatewayDownloading = false
    }
    return await gatewayStatusOf()
  }

  async function enableGateway() {
    requireCore()
    if (gateway.network.name === '' || gateway.network.secret === '') throw new Error('还没有网络：先建网，或用连接码加入一张网')
    // 隧道要把对端的请求落到本机这个监听口上，所以网关模式也要监听；只是局域网那一侧不再算作启用。
    settleMode('gateway')
    await applyGatewayIdentity()
    if (gatewayPhase !== 'running') await startCore()
    await syncGatewayNodes()
    await warmGatewayPeers(6000)
    return await gatewayStatusOf()
  }

  async function disableGateway() {
    settleMode('')
    await stopCore()
    gatewayPhase = 'off'
    await stopListener()
    return await gatewayStatusOf()
  }

  /**
   * 换中继：公共就是官方那一个，自建则按用户填的地址逐行落成 `scheme://host:port`。
   * `-p` 只在进程启动时读一次，所以开着网关时要重开内核（网内节点会短暂断开）。
   */
  async function setRelay(payload) {
    const kind = payload?.kind === 'custom' ? 'custom' : 'public'
    const prefix = String(payload?.prefix ?? gateway.prefix).trim()
    if (!NETWORK_PREFIX_RE.test(prefix)) throw new Error('网名前缀只能用小写字母、数字和短横线，并以短横线结尾（如 dsh-remote-）')
    const relays = kind === 'public'
      ? [GATEWAY.relay]
      : [...new Set((Array.isArray(payload?.relays) ? payload.relays : []).map(normalizeRelay))]
    if (relays.length === 0) throw new Error('自建中继至少要填一个地址')
    gateway.relay = relays
    gateway.relaySource = kind
    gateway.prefix = prefix
    saveGateway()
    gatewayError = ''
    if (activeMode === 'gateway') {
      await stopCore()
      gatewayPhase = 'off'
      await startCore()
      await syncGatewayNodes()
      await warmGatewayPeers(6000)
    }
    logger.info('remote-peers: 中继切换为 %s（%s）', kind === 'custom' ? '自建' : '公共', relays.join(' '))
    return await gatewayStatusOf()
  }

  /**
   * 自建中继的两段脚本：安装、卸载各一份，整段粘贴即可，不额外托管、不分模式。
   * 安装脚本里的下载按 GitHub → 镜像顺序退，成功判据是解压出的内核能跑。
   */
  function relayScriptOf(mode) {
    const port = Number(String(gateway.relay[0] ?? '').split(':').pop()) || GATEWAY.relayPort
    if (mode === 'uninstall') {
      return [
        '#!/usr/bin/env bash',
        '# 卸载自建中继：停服务、删服务单元、删内核。整段粘到中继服务器的 root shell 里执行。',
        'set -uo pipefail',
        'systemctl disable --now easytier-relay 2>/dev/null || true',
        'rm -f /etc/systemd/system/easytier-relay.service /usr/local/bin/easytier-core',
        'systemctl daemon-reload 2>/dev/null || true',
        'echo "已卸载：服务、服务单元、内核都清掉了。"',
      ].join('\n')
    }
    const tag = `v${GATEWAY.version}`
    return [
      '#!/usr/bin/env bash',
      '# 自建中继：整段粘到中继服务器的 root shell 里执行一次。',
      `# 之后放行 TCP/UDP ${port}（安全组与本机防火墙），两端就能连这台中继。`,
      'set -euo pipefail',
      `VER="${tag}"`,
      `PORT="${port}"`,
      `WHITELIST="${gateway.prefix}*"`,
      'case "$(uname -m)" in',
      '  x86_64|amd64) ARCH=x86_64 ;;',
      '  aarch64|arm64) ARCH=aarch64 ;;',
      '  *) echo "不支持的架构：$(uname -m)"; exit 1 ;;',
      'esac',
      'ASSET="easytier-linux-${ARCH}-${VER}.zip"',
      'TMP="$(mktemp -d)"; trap \'rm -rf "$TMP"\' EXIT',
      // 一个 for 循环按顺序试：GitHub 直连不通就换镜像，`-f` 让 4xx/5xx 直接算失败。
      `for base in "https://github.com/EasyTier/EasyTier/releases/download/$VER" "https://ghfast.top/https://github.com/EasyTier/EasyTier/releases/download/$VER" "https://gh-proxy.com/https://github.com/EasyTier/EasyTier/releases/download/$VER" "https://ghproxy.net/https://github.com/EasyTier/EasyTier/releases/download/$VER"; do`,
      '  echo "下载 $base/$ASSET"',
      '  curl -fsSL --connect-timeout 8 --max-time 180 "$base/$ASSET" -o "$TMP/et.zip" && break || true',
      'done',
      '[ -s "$TMP/et.zip" ] || { echo "所有下载源都失败，请手动上传 $ASSET 后重试"; exit 1; }',
      'mkdir -p "$TMP/x"',
      'if command -v unzip >/dev/null 2>&1; then unzip -q "$TMP/et.zip" -d "$TMP/x"; else',
      '  python3 -c \'import sys,zipfile;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])\' "$TMP/et.zip" "$TMP/x"',
      'fi',
      'install -m 755 "$TMP/x/easytier-linux-${ARCH}/easytier-core" /usr/local/bin/easytier-core',
      '/usr/local/bin/easytier-core --version',
      'cat > /etc/systemd/system/easytier-relay.service <<UNIT',
      '[Unit]',
      'Description=EasyTier relay',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      'ExecStart=/usr/local/bin/easytier-core --no-tun --relay-network-whitelist "$WHITELIST" -l $PORT',
      'Restart=always',
      'RestartSec=5',
      'LimitNOFILE=1048576',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      'UNIT',
      'systemctl daemon-reload',
      'systemctl enable --now easytier-relay',
      'systemctl --no-pager --lines=5 status easytier-relay || true',
      'echo "中继已启动，白名单 $WHITELIST，端口 $PORT。"',
    ].join('\n')
  }


  async function resetGateway() {
    await stopCore()
    gatewayPhase = 'off'
    gatewayError = ''
    gateway.network = { name: newNetworkName(), secret: randomBytes(24).toString('base64url') }
    gateway.role = 'host'
    gateway.vip = `${GATEWAY.ipv4Prefix}1`
    hiddenVips.clear()
    saveGateway()
    if (activeMode !== 'gateway') return await gatewayStatusOf()
    await applyGatewayIdentity()
    await startCore()
    await syncGatewayNodes()
    return await gatewayStatusOf()
  }

  /** 把一条连接码接进来：换了网络就连内核一起换凭证重启，同一张网只补一次节点表。 */
  async function joinGateway(text) {
    requireCore()
    const code = parseCode(text)
    if (code === undefined) throw new Error('连接码无法识别，请整段复制对方「跨域网关」里的连接码')
    const sameNetwork = code.net === gateway.network.name && code.secret === gateway.network.secret
    settleMode('gateway')
    if (!sameNetwork) {
      await stopCore()
      gatewayPhase = 'off'
      gateway.network = { name: code.net, secret: code.secret }
      gateway.role = 'joiner'
      if (gateway.relaySource === 'default' && code.relay.length > 0) {
        gateway.relay = code.relay
        gateway.relaySource = 'custom'
      }
      // 本机虚拟 IP 不能和对方撞：撞了就重新散列一个。
      if (gateway.vip === '' || gateway.vip === code.vip) gateway.vip = pickVip()
      hiddenVips.clear()
    }
    await applyGatewayIdentity()
    if (gatewayPhase !== 'running') await startCore()
    // 节点由内核 peer 表推导，先跑一次，省得第一次打开面板是空的。
    await syncGatewayNodes()
    await warmGatewayPeers(8000)
    logger.info('remote-peers: 跨域网关接入 %s（本机 %s）', code.me.name === '' ? code.vip : code.me.name, gateway.vip)
    return await gatewayStatusOf()
  }

  /** 手动删掉的节点：留住这个意图，别在下一轮又被加回来。 */
  const hiddenVips = new Set()

  /** 动态加一条内核转发口：不重启内核，已连的节点不受影响。 */
  async function addForwardRule(local, vip, remote) {
    const cli = cliPathOf()
    if (cli === undefined) return false
    const result = await runCommand(cli, ['--rpc-portal', `127.0.0.1:${gateway.rpcPort}`, 'port-forward', 'add', 'tcp', `127.0.0.1:${local}`, `${vip}:${remote}`], 6000)
    if (result.code === 0 || /exist|already/iu.test(`${result.stdout}${result.stderr}`)) return true
    mark(`forward add failed ${local}->${vip}:${remote} ${result.stderr.trim()}`)
    return false
  }

  /**
   * 同步每 3 秒都跑；只有「这次为什么没产出节点」这类状态变化才记一行，避免刷日志。
   */
  let lastSyncSkip = ''
  function skipSync(reason) {
    if (lastSyncSkip === reason) return
    lastSyncSkip = reason
    mark(`同步跳过 ${reason}`)
  }

  /**
   * 唯一的节点发现：读内核 peer 表，按约定算出端口，给每个节点开一条本地转发口。
   * 零消息——谁在线只有内核知道，端口由虚拟地址算出、口令由 secret 派生，不需要彼此打招呼。
   * 内核以 `--no-tun` 运行，虚拟地址在本机不可路由，所以一律落在 `127.0.0.1:<转发口>`。
   */
  async function syncGatewayNodes() {
    // 口令是网络密钥的函数：网络一变（重置、重新入网）这里就跟着换，不用谁去通知谁。
    activePeerKey = peerKey()
    if (activeMode !== 'gateway' || gatewayPhase !== 'running') return skipSync(`mode=${activeMode} phase=${gatewayPhase}`)
    lastSyncSkip = ''
    const rows = await peerRows()
    const nodes = []
    for (const row of rows) {
      const vip = String(row.ipv4 ?? '').trim().split('/')[0]
      // 没有虚拟地址的是中转服务器；等于本机地址的是自己；手动删掉的先不加回来。
      if (vip === '' || vip === gateway.vip || hiddenVips.has(vip)) continue
      // 名字与端类型都来自内核主机名：@ 后面那一段是类型标记，前面才是机器名。
      const label = splitNodeLabel(row.hostname)
      nodes.push({ vip, name: label.name || vip, kind: label.kind })
    }
    for (const node of nodes) {
      if (forwardedVips.has(node.vip)) continue
      if (await addForwardRule(forwardPortOf(node.vip), node.vip, gatewayPortOf(node.vip))) forwardedVips.add(node.vip)
    }
    // 备注是本地记录，内核表里没有：从独立的备注表取，不再从 `peers` 现读——同步与写备注并发时会互相覆盖。
    const built = nodes.map((node) => ({
      id: `gateway-${node.vip}`,
      name: node.name,
      /** 端类型：桌面端 / 手机端，认不出来就是 unknown。 */
      kind: node.kind,
      note: peerNotes.get(`gateway-${node.vip}`) ?? '',
      host: '127.0.0.1',
      port: forwardPortOf(node.vip),
      // 口令由网络密钥派生，全网同一把：这里不带密钥，发请求时才现算。
      token: '',
      via: 'gateway',
      gateway: { vip: node.vip, port: gatewayPortOf(node.vip) },
    }))
    // 节点清单只由内核表推导：节点消失即从列表消失，手工记的旧地址不再参与。
    const next = built
    if (built.length === 0 && rows.length > 0) skipSync(`内核行 ${rows.length} 全被过滤`)
    if (JSON.stringify(next) === JSON.stringify(peers)) return
    peers = next
    // 名单只在真变化时落一行：面板空着时，靠这行分辨是「内核没节点」还是「同步没跑」。
    mark(`网关节点 ${built.length} / 内核行 ${rows.length}`)
  }

  if (activeMode === 'gateway') {
    void startCore().catch((error) => { gatewayPhase = 'error'; gatewayError = String(error?.message ?? error) })
  }

  /** 每 3 秒读一次内核 peer 表：节点进出、对方重启都会自己对齐，不必手动刷新，也不互相发消息。 */
  try {
    ctx.effect(() => {
      const timer = setInterval(() => {
        // 端口重启失败就补一次：节点靠约定端口互连，自己静默掉线没人能发现。
        if (activeMode !== '' && !server.listening) startListener()
        void syncGatewayNodes()
      }, 3000)
      void syncGatewayNodes()
      return () => clearInterval(timer)
    }, 'remote-peers: gateway nodes')
  } catch (error) {
    mark(`gateway nodes effect throw ${error?.stack ?? error}`)
  }

  try {
    ctx.effect(() => () => {
      // 热更新会重新 apply：只停本进程起的那一个，接管来的内核留给下一轮继续用。
      if (gatewayChild === undefined) return
      try { gatewayChild.kill() } catch { /* 已退出 */ }
      gatewayChild = undefined
    }, 'remote-peers: easytier core')
  } catch (error) {
    mark(`gateway effect throw ${error?.stack ?? error}`)
  }

  function statusOf() {
    const address = server.address()
    return {
      instanceId: state.instanceId,
      version: PACKAGE_VERSION,
      active: activeMode,
      listening: server.listening,
      host: settings.listenHost,
      port: typeof address === 'object' && address !== null ? address.port : 0,
      listenError,
      addresses: gateway.vip === '' ? [] : [gateway.vip],
      allowedCidrs: settings.allowedCidrs,
      token: peerKey(),
      peers: peers.length,
    }
  }

  /** 连接方式只剩跨域网关：不在网关模式的节点一律不发起请求。 */
  const modeOfPeer = (peerEntry) => (peerEntry.via === 'gateway' ? 'gateway' : 'lan')
  const peerModeOff = (peerEntry) => modeOfPeer(peerEntry) !== activeMode

  async function pingPeer(id, signal) {
    const peerEntry = peerById(id)
    if (peerEntry === undefined) return { ok: false, reason: 'peer-not-found' }
    if (peerModeOff(peerEntry)) {
      return { ok: false, reason: modeOfPeer(peerEntry) === 'gateway' ? 'gateway-off' : 'lan-off' }
    }
    const url = `http://${peerEntry.host}:${peerEntry.port}/remote-peers/hello`
    try {
      const response = await fetch(url, {
        headers: peerHeaders(peerEntry),
        signal: AbortSignal.timeout(5000),
      })
      if (response.status === 401) return { ok: false, reason: 'token-rejected' }
      if (!response.ok) return { ok: false, reason: `status-${response.status}` }
      const body = await response.json()
      return { ok: true, instanceId: body.instanceId, port: body.port, version: body.version }
    } catch (error) {
      return { ok: false, reason: String(error instanceof Error ? error.message : error) }
    }
  }

  /** 把一次端点调用转发到对端网关，返回对端原始的 server-response.result。 */
  async function forward(payload, signal) {
    const id = typeof payload?.id === 'string' ? payload.id : undefined
    const method = typeof payload?.method === 'string' ? payload.method : undefined
    if (id === undefined || method === undefined) throw new Error('proxy 需要 id 与 method')
    const peerEntry = peerById(id)
    if (peerEntry === undefined) throw new Error(`未登记的对端 ${id}`)
    if (peerModeOff(peerEntry)) {
      throw new Error(modeOfPeer(peerEntry) === 'gateway' ? '跨域网关未启用，这个节点暂不可访问' : '局域网连接方式未启用，这个节点暂不可访问')
    }
    if (!/^[A-Za-z0-9_$.-]+\/[A-Za-z0-9_$.-]+$/.test(method)) throw new Error(`非法端点 ${method}`)

    const url = `http://${peerEntry.host}:${peerEntry.port}/api/${method}`
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...peerHeaders(peerEntry) },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `lan-${randomUUID()}`,
        method,
        payload: payload?.payload ?? { args: {} },
      }),
      signal,
    }
    // 网关节点走的是本机转发口：隧道刚重建时第一条连接会被当场掐掉（首跳必空），重试一次即可。
    const attempts = peerEntry.via === 'gateway' ? 2 : 1
    let response
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        response = await fetch(url, init)
        break
      } catch (error) {
        const last = attempt === attempts - 1
        if (last || signal?.aborted === true) throw error
        await new Promise((resolve) => setTimeout(resolve, 350))
      }
    }
    if (response.status === 401) throw new Error('对端没认出本机：确认两台机器都在同一个网里')
    if (!response.ok) throw new Error(`对端返回 ${response.status}`)
    const envelope = await response.json()
    if (envelope?.type !== 'server-response') throw new Error('对端响应不是 server-response')
    return envelope.result
  }

  // ── 节点 SSH：插件内置服务端，只有一条通道 ──────────────────────────────
  // 系统 sshd 在 Windows 上要求管理员密钥文件走 administrators_authorized_keys（要提权写、ACL 只许
  // SYSTEM/Administrators），免密做不到。所以节点之间只走这条内置通道：本插件自己监听一个 SSH
  // 服务端，口令就是两端本来就共享的局域网密钥。对端打开开关后，这边点「连接」直接进入，无需凭据。
  const sshDir = join(settings.stateDir, 'ssh')
  const sshEnabledPath = () => join(sshDir, 'enabled.json')
  /** 运行中的 SSH 会话：sessionId → { client, peerId, startedAt, fingerprint }。 */
  /** 每条 SSH 会话的派生物都在这里：sftp 通道、目录缓存、上传句柄都按它分组。 */
  const sshSessions = new Map()
  /**
   * 对端给出的提权凭据（按节点）：只用来给下一次建连的口令加 token。
   * 授权本身记在对端，这里只是「我手上那张票」；落盘到 `ssh/elevations.json`，
   * 插件重载后照旧能用，只有对端重启（token 表被清）才需要重新同意。
   */
  const peerElevations = new Map()

  /** 带错误码的失败：RPC 用例据此回 `ssh/*` 而不是笼统的内部错误。 */
  const sshError = (code, message) => Object.assign(new Error(message), { code })

  /** 内置通道的运行态；`enabled` 是用户开关（会落盘，重载后自动恢复）。 */
  const sshServer = { running: false, enabled: false, port: 0, error: '', server: null }
  /** SSH 监听口同样按本机虚拟地址算：没有虚拟地址就没有口。 */
  const sshListenPortNow = () => {
    if (gateway.vip === '') throw new Error('本机还没入网：SSH 端口由虚拟地址算出')
    return sshListenPortOf(gateway.vip)
  }
  /** 文件访问范围：`readonly` / `workspace` / `full`，启动时由 `ssh/access.json` 填入。 */
  let sshAccess = 'workspace'
  const sshHostKeyFile = () => join(sshDir, 'server_host_key')
  let sshHostKeyPromise = null

  // ssh2 是 CJS：动态 import 拿到的命名导出不一定全，统一从 default 取一次。
  let ssh2Module = null
  async function loadSsh2() {
    if (ssh2Module === null) {
      const mod = await import('ssh2')
      ssh2Module = mod.default ?? mod
    }
    return ssh2Module
  }

  /** `ssh/` 下的单值配置文件：还没写过就回 `undefined`，由调用方决定默认值。 */
  function readSshJson(file) {
    try {
      return parseJsonObject(readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
  }

  function writeSshJson(file, value) {
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(file, `${JSON.stringify(value)}\n`)
  }

  /** 开关重载后自动恢复；第一次点「开启」才写出来。 */
  const readSshEnabled = () => readSshJson(sshEnabledPath())?.enabled === true
  const writeSshEnabled = (enabled) => writeSshJson(sshEnabledPath(), { enabled })

  /** 远程访问对外提供的通道：SSH 承载命令，SFTP 挂在 SSH 会话里，随它一起就绪。 */
  function sshChannels() {
    const running = sshServer.running === true
    const enabled = sshServer.enabled === true
    const port = sshServer.port > 0 ? sshServer.port : sshListenPortNow()
    const state = running ? 'on' : enabled ? 'failed' : 'off'
    const channel = (id, label, hint, up, down) => ({ id, label, hint, state, detail: running ? up : enabled ? down : '' })
    return [
      channel('ssh', 'SSH', '远程命令与会话', `端口 ${port}`, '服务没起来'),
      channel('sftp', 'SFTP', '文件浏览与上传下载', '随 SSH 就绪', '等服务起来'),
    ]
  }

  /** 面板与对端共用的一份状态：开关、是否在监听、端口、失败原因、文件权限。 */
  function sshSnapshot() {
    return {
      enabled: sshServer.enabled,
      running: sshServer.running,
      port: sshServer.port > 0 ? sshServer.port : sshListenPortNow(),
      error: sshServer.error,
      access: sshAccess,
      root: sshHomeDir(),
      nodeName: hostname(),
      platform: process.platform,
      addresses: gateway.vip === '' ? [] : [gateway.vip],
      channels: sshChannels(),
    }
  }

  /** 主机密钥只生成一次，重载后指纹不变。 */
  async function ensureSshHostKey() {
    if (sshHostKeyPromise === null) {
      sshHostKeyPromise = (async () => {
        mkdirSync(sshDir, { recursive: true })
        const file = sshHostKeyFile()
        if (existsSync(file)) {
          const existing = readFileSync(file, 'utf8')
          if (existing.includes('PRIVATE KEY')) return existing
        }
        const { utils } = await loadSsh2()
        const pair = utils.generateKeyPairSync('ed25519')
        writeFileSync(file, pair.private, { encoding: 'utf8', mode: 0o600 })
        return pair.private
      })()
    }
    return sshHostKeyPromise
  }

  /** 命令与交互 shell 的起始目录：和 SFTP 的 `/` 同一个（DSH 默认工作区）。 */
  function sshShellCwd() {
    const dir = sshHomeDir()
    try {
      mkdirSync(dir, { recursive: true })
      return dir
    } catch {
      // 工作区不可用（盘未挂载、权限不足）时退回状态目录，登录本身不受影响。
      return settings.stateDir
    }
  }

  /** 一条 exec：Windows 走 powershell，其它平台走 sh，stdout/stderr 与退出码原样回给客户端。 */
  function runSshServerCommand(command, stream) {
    // 子进程的 stdout 是重定向管道：先把 PowerShell 的输出编码钉到 UTF-8，中文路径才不会变成 OEM 乱码。
    const wrapped = process.platform === 'win32'
      ? `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${command}`
      : command
    const child = process.platform === 'win32'
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wrapped], { cwd: sshShellCwd(), windowsHide: true })
      : spawn('/bin/sh', ['-lc', wrapped], { cwd: sshShellCwd() })
    child.stdout.on('data', (chunk) => { stream.write(chunk) })
    child.stderr.on('data', (chunk) => { stream.stderr.write(chunk) })
    child.on('error', (error) => {
      stream.stderr.write(`${error.message}\n`)
      stream.exit(127)
      stream.end()
    })
    child.on('close', (code) => {
      stream.exit(code ?? 0)
      stream.end()
    })
    stream.on('close', () => {
      if (!child.killed) child.kill()
    })
  }

  /**
   * 一条交互 shell。PowerShell 在 stdin 模式下既不打印提示符也不回显输入，
   * 直接桥接会让客户端看着像卡死，所以在 Windows 上自己回显字符、补 `PS path>`，
   * 并用一行哨兵判断一条命令执行结束。非 Windows 仍按原样直连。
   */
  function runSshServerShell(stream) {
    const spawnShell = () => process.platform === 'win32'
      ? spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', '-'], { cwd: sshShellCwd(), windowsHide: true })
      : spawn('/bin/sh', [], { cwd: sshShellCwd() })
    let child = spawnShell()
    if (process.platform !== 'win32') {
      child.stdout.on('data', (chunk) => { stream.write(chunk) })
      child.stderr.on('data', (chunk) => { stream.stderr.write(chunk) })
      stream.on('data', (chunk) => { child.stdin.write(chunk) })
      child.on('error', (error) => { stream.stderr.write(`${error.message}\n`); stream.exit(127); stream.end() })
      child.on('close', (code) => { stream.exit(code ?? 0); stream.end() })
      stream.on('close', () => { if (!child.killed) child.kill() })
      return
    }

    const sentinel = '__dsh-shell-done__'
    let cwd = sshShellCwd()
    let pending = ''      // 已送到子进程、还没等到哨兵的输出
    let line = ''         // 当前正在输入的一行
    let busy = false      // 上一条是否还在跑
    let closed = false

    const prompt = () => { if (!closed) stream.write(`\r\nPS ${cwd}> `) }

    /** 每条命令末尾补一行哨兵：从哨兵后面的文字能拿到命令跑完时的 cwd，也用来判断「跑完了」。 */
    const consume = (chunk) => {
      pending += chunk
      for (;;) {
        const at = pending.indexOf(sentinel)
        if (at === -1) {
          if (pending.length > 64) {
            stream.write(pending.slice(0, pending.length - 40))
            pending = pending.slice(-40)
          }
          return
        }
        if (at > 0) stream.write(pending.slice(0, at))
        const rest = pending.slice(at + sentinel.length)
        const eol = rest.indexOf('\n')
        if (eol === -1) { pending = pending.slice(at); return }
        cwd = rest.slice(0, eol).trim().replace(/\r$/, '') || cwd
        pending = ''
        busy = false
        prompt()
      }
    }

    /** 挂上一个 PowerShell；它退出（含被 Ctrl+C 杀掉）时整个会话结束。 */
    const wire = (next) => {
      next.stdout.on('data', consume)
      next.stderr.on('data', (chunk) => { stream.stderr.write(chunk) })
      next.on('error', (error) => {
        stream.stderr.write(`${error.message}\n`)
        stream.exit(127)
        stream.end()
      })
      next.on('close', (code) => {
        if (closed) return
        closed = true
        stream.exit(code ?? 0)
        stream.end()
      })
    }

    /** 中断：Windows 的 PowerShell 不认管道里塞来的 ^C，只能把子进程杀掉再起一个，状态（当前目录）保留。 */
    const interrupt = () => {
      line = ''
      pending = ''
      child.removeAllListeners('close')
      child.kill()
      child = spawnShell()
      wire(child)
      busy = false
      stream.write('^C\r\n')
      prompt()
    }

    wire(child)

    stream.on('data', (chunk) => {
      for (const raw of chunk.toString('utf8')) {
        if (raw === '\x03') {
          interrupt()
          continue
        }
        if (busy) continue
        if (raw === '\r' || raw === '\n') {
          if (line === '') continue
          if (line.trim() === 'exit') {
            closed = true
            stream.exit(0)
            stream.end()
            child.kill()
            return
          }
          stream.write('\r\n')
          busy = true
          child.stdin.write(`${line}\n[Console]::Out.WriteLine('${sentinel}' + $PWD.Path)\n`)
          line = ''
        } else if (raw === '\x7f' || raw === '\b') {
          if (line !== '') {
            line = line.slice(0, -1)
            stream.write('\b \b')
          }
        } else if (raw >= ' ' || raw === '\t') {
          line += raw
          stream.write(raw)
        }
      }
    })

    stream.on('close', () => {
      closed = true
      if (!child.killed) child.kill()
    })
    prompt()
  }
  // ── SFTP：文件通道，范围由「权限」决定 ──────────────────────────────────
  // 三档与 DSH 会话权限同口径：仅可查看 / 工作区内修改 / 完全权限。
  // 前两档把访问锁在 DSH 的默认工作区（只读 vs 可写），只有完全权限才放开整台机器。
  const sshAccessPath = () => join(sshDir, 'access.json')
  const SSH_ACCESS_ORDER = ['readonly', 'workspace', 'full']
  const normalizeSshAccess = (mode) => (SSH_ACCESS_ORDER.includes(mode) ? mode : 'workspace')

  /** DSH 的应用数据主目录；SFTP 只借它找注册表，不作为访问根。 */
  function dshHomeDir() {
    const explicit = process.env.DSH_HOME ?? ''
    return explicit !== '' ? resolve(explicit) : join(homedir(), '.dsh')
  }

  /**
   * 工作区 = DSH 注册表里的默认工作区（会话 cwd 就是它）。
   * 顺序：config `sshWorkspace` → `defaultWorkspaceId` → 注册表第一个工作区 → `$DSH_HOME/default-workspace`。
   */
  function sshHomeDir() {
    if (settings.sshWorkspace !== undefined) return settings.sshWorkspace
    try {
      const state = parseJsonObject(readFileSync(join(dshHomeDir(), 'storages', 'workspace.json'), 'utf8'))
      const table = state?.tables?.workspaces ?? {}
      const order = Array.isArray(state?.global?.workspaceIds) ? state.global.workspaceIds : []
      for (const id of [state?.global?.defaultWorkspaceId, ...order]) {
        const path = typeof id === 'string' ? table[id]?.path : undefined
        if (typeof path === 'string' && path !== '') return resolve(path)
      }
    } catch {
      // 注册表还没写出来（首次启动或已被清空）：退回 DSH 自己用的默认目录名。
    }
    return join(dshHomeDir(), 'default-workspace')
  }

  /**
   * 在本机文件管理器里打开一个工作区目录（卡片上「工作区」那行的「打开」按钮）。
   * 渲染层传来的是显示用的字符串，这里仍按注册表校验一次：只放行已登记的工作区，
   * 免得这个入口被当成「打开任意路径」用。
   * @param raw - 目标目录
   * @returns 实际打开的绝对目录
   */
  async function sshOpenPath(raw) {
    const text = String(raw ?? '').trim()
    if (text === '') throw sshError('ssh/open-bad-path', '需要目录路径')
    const target = resolve(text)
    const allowed = sshWorkspaceRoots().map((dir) => resolve(dir))
    const within = allowed.some((dir) => {
      const rel = relative(dir, target)
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    })
    if (!within) throw sshError('ssh/open-denied', '这个路径不在已登记的工作区内')
    if (!existsSync(target)) throw sshError('ssh/open-missing', `目录不存在：${target}`)
    if (!statSync(target).isDirectory()) throw sshError('ssh/open-not-dir', `不是目录：${target}`)
    /* Windows 上 explorer.exe 必须给绝对路径：宿主进程的 PATH 未必带 System32，
       裸名字会 spawn ENOENT。ENOENT 是异步 'error' 事件，吞掉就会变成「点了没反应」。 */
    const opener = process.platform === 'win32'
      ? join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'explorer.exe')
      : (process.platform === 'darwin' ? 'open' : 'xdg-open')
    try {
      /* 交给系统的文件管理器后立即放手，插件不关心它什么时候退出。
         `spawn` 与 `error` 等一个先到：ENOENT / EPERM 这类启动失败要变成可报的错，
         否则异步事件被吞掉，界面上就只剩「点了没反应」。 */
      const child = spawn(opener, [target], { detached: true, stdio: 'ignore' })
      await new Promise((done) => {
        child.once('error', (error) => done(error))
        child.once('spawn', () => done(null))
      })
      child.unref()
    } catch (error) {
      throw sshError('ssh/open-failed', `打开文件管理器失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return { path: target }
  }

  /**
   * 会话的当前工作目录：`workingDirectory` 服务折算出最后一个 `working-directory/change`；
   * header 的 `cwd` 永远是创建时那个项目目录，会话里 `cd` 过之后就不能再拿它当根。
   * @param session - 会话句柄（`sessions.get(id)` 的返回值）
   * @returns 绝对目录；两者都拿不到时为空串
   */
  function sessionCwdOf(session) {
    try {
      const current = ctx.get('workingDirectory')?.get?.(session)
      if (typeof current === 'string' && current !== '') return current
    } catch {
      // 工作目录服务不在（只跑 Host 的精简装配）：退回 header。
    }
    return typeof session?.header?.cwd === 'string'
      ? session.header.cwd
      : (typeof session?.cwd === 'string' ? session.cwd : '')
  }

  /**
   * 对端进程内的会话访问根，按主体的正规口径算，不拼路径：
   * 1. 会话当前工作目录（`workingDirectory` 投影，`cd` 过的会话落在这里）；
   * 2. 它注册所在的工作区（`workspaceRegistry.list()` 里 `sessionIds` 命中这条会话的那一项的 `path`）。
   * @param sessionId - DSH 的会话 id；空串表示节点页，不回这两档
   * @returns 依次排好的绝对目录（可能为空）
   */
  function sessionRootsLocal(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const roots = []
    try {
      const sessions = ctx.get('sessions')
      const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
      const cwd = sessionCwdOf(session)
      if (cwd !== '') roots.push(resolve(cwd))
    } catch {
      // 会话服务不在（只跑 Host 的精简装配）：留给下一档
    }
    try {
      const registry = ctx.get('workspaceRegistry')
      const owned = typeof registry?.list === 'function'
        ? registry.list().find((workspace) => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId))
        : undefined
      if (typeof owned?.path === 'string' && owned.path !== '') roots.push(resolve(owned.path))
    } catch {
      // 注册表不可用：只留 header 的 cwd
    }
    return [...new Set(roots)]
  }

  /** 本进程注册表里的工作区目录：默认工作区排第一，随后按注册表顺序去重。 */
  function workspaceDirsLocal() {
    const dirs = []
    try {
      const state = parseJsonObject(readFileSync(join(dshHomeDir(), 'storages', 'workspace.json'), 'utf8'))
      const table = state?.tables?.workspaces ?? {}
      const order = Array.isArray(state?.global?.workspaceIds) ? state.global.workspaceIds : []
      for (const id of [state?.global?.defaultWorkspaceId, ...order, ...Object.keys(table)]) {
        const path = typeof id === 'string' ? table[id]?.path : undefined
        if (typeof path === 'string' && path !== '') dirs.push(resolve(path))
      }
    } catch {
      // 注册表还没写出来：空清单，由调用方决定报错还是兜底。
    }
    return [...new Set(dirs)]
  }

  /** 注册表缓存：新建工作区后三秒内自动跟上，不必每个 sftp 请求都读一次盘。 */
  let sshRootsCache = { at: 0, dirs: [] }

  /**
   * 前两档允许的范围：注册表里的**每一个**工作区目录，而不只是默认那个。
   * 会话的 cwd 是它自己所属的工作区，常常和默认工作区并列（例如 `vertax-work/priest-batch`）。
   * @returns 去重后的绝对目录列表，第一个恒为默认工作区
   */
  function sshWorkspaceRoots() {
    const now = Date.now()
    if (sshRootsCache.dirs.length > 0 && now - sshRootsCache.at < 3000) return sshRootsCache.dirs
    const dirs = [resolve(sshHomeDir())]
    try {
      const state = parseJsonObject(readFileSync(join(dshHomeDir(), 'storages', 'workspace.json'), 'utf8'))
      const table = state?.tables?.workspaces ?? {}
      const order = Array.isArray(state?.global?.workspaceIds) ? state.global.workspaceIds : []
      for (const id of [...order, ...Object.keys(table)]) {
        const path = typeof id === 'string' ? table[id]?.path : undefined
        if (typeof path === 'string' && path !== '') dirs.push(resolve(path))
      }
    } catch {
      // 注册表还没写出来：只放开默认工作区，行为与旧版一致。
    }
    const seen = new Set()
    const out = []
    for (const dir of dirs) {
      const key = dir.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(dir)
    }
    sshRootsCache = { at: now, dirs: out }
    return out
  }

  /** `target` 是否落在 `root` 内（含 root 自身）；Windows 路径按大小写不敏感比。 */
  function insideRoot(target, root) {
    const t = target.toLowerCase()
    const r = root.toLowerCase()
    return t === r || t.startsWith(`${r}${sep}`)
  }

  /**
   * 前两档的虚拟根 `/`：所有工作区的公共父目录，面包屑用它显示绝对路径。
   * 工作区跨盘时退回默认工作区本身（范围校验仍按每个工作区逐个判断）。
   * @returns 虚拟根对应的真实目录
   */
  function sshScopeHome() {
    const dirs = sshWorkspaceRoots()
    let base = dirs[0]
    for (const dir of dirs.slice(1)) {
      let covers = false
      while (true) {
        if (insideRoot(dir, base)) { covers = true; break }
        const up = dirname(base)
        if (up === base) break
        base = up
      }
      if (!covers) return dirs[0]
    }
    return base
  }

  /** 没有权限文件时默认「工作区内修改」。 */
  const readSshAccess = () => normalizeSshAccess(readSshJson(sshAccessPath())?.mode)
  const writeSshAccess = (mode) => writeSshJson(sshAccessPath(), { mode })

  const sshElevationsPath = () => join(sshDir, 'elevations.json')

  /** 提权凭据表落盘：`peers[peerId] = { token, mode, until }`，过期条目顺便丢掉。 */
  function savePeerElevations() {
    const now = Date.now()
    const peers = {}
    for (const [peerId, grant] of peerElevations) {
      if (grant.until <= now) {
        peerElevations.delete(peerId)
        continue
      }
      peers[peerId] = { token: grant.token, mode: grant.mode, until: grant.until }
    }
    writeSshJson(sshElevationsPath(), { peers })
  }

  /** 启动时把上次的凭据装回来：对端没重启就一直有效，被撤销或对端重启后自然失效。 */
  for (const [peerId, saved] of Object.entries(readSshJson(sshElevationsPath())?.peers ?? {})) {
    const token = String(saved?.token ?? '')
    const until = Number(saved?.until) || 0
    if (token === '' || until <= Date.now()) continue
    peerElevations.set(peerId, { token, mode: normalizeSshAccess(saved?.mode), until })
  }

  /** 正在连着的 SFTP 会话在下一次请求时就按新一档走，不需要断开重连。 */
  sshAccess = readSshAccess()

  function sshSetAccess(mode) {
    sshAccess = normalizeSshAccess(typeof mode === 'string' ? mode : '')
    writeSshAccess(sshAccess)
    return sshSnapshot()
  }

  /**
   * 一条 SSH 连接这一刻真正生效的档位：只有带着有效提权凭据建立的那条连接按提权走，
   * 其余连接（别的窗口、别的会话）照旧按用户自己的设置。提权不落盘，进程重启即消失。
   * @param client - ssh2 的连接对象
   * @returns 生效的档位
   */
  function sshAccessFor(client) {
    const until = Number(client?.dshElevationUntil ?? 0)
    return until > Date.now() ? String(client.dshElevationMode ?? sshAccess) : sshAccess
  }

  const SSH_ELEVATION_TTL = 15 * 60_000
  /** `ttlMs` 传 0 表示「不用过期」：一直有效到对端进程重启或显式撤销。 */
  const SSH_ELEVATION_FOREVER = Number.MAX_SAFE_INTEGER
  /** 同时在手的提权凭据上限：超了先清过期的，再清最早的一条。 */
  const SSH_ELEVATION_MAX = 16
  /**
   * 当前的提权凭据表：`token → { mode, until }`。多个请求方（A 端、B 端…）各拿各的 token，
   * 互不覆盖；只存内存、不落盘，过期和撤销都会删条目，规模恒定在 `SSH_ELEVATION_MAX` 以内。
   */
  const sshElevationGrants = new Map()

  /** 清掉过期条目，并把条数压到上限内（Map 保留插入顺序，删的就是最早的）。 */
  function sshPruneElevations() {
    const now = Date.now()
    for (const [token, grant] of sshElevationGrants) {
      if (grant.until <= now) sshElevationGrants.delete(token)
    }
    while (sshElevationGrants.size > SSH_ELEVATION_MAX) {
      const oldest = sshElevationGrants.keys().next().value
      if (oldest === undefined) break
      sshElevationGrants.delete(oldest)
    }
  }

  /**
   * 开 / 撤临时提权。凭据只存在内存里，对端的「远程访问」档位（`access.json`）一个字都不改。
   * 调用方拿 `token` 在 SSH 口令里认领（`<密钥>#<token>`），只有那条连接会被放成提权档。
   * @param mode - 目标档位；空串或 `off` 表示撤销
   * @param ttlMs - 有效期（毫秒），不传按 15 分钟
   * @param token - 撤销哪一份凭据；空串表示当前请求方那份（没有就什么都不撤）
   * @returns `{ mode, until, token }`，撤销后全为空
   */
  function sshSetElevation(mode, ttlMs, token) {
    if (typeof mode !== 'string' || mode === '' || mode === 'off') {
      if (token !== undefined && token !== '') sshElevationGrants.delete(token)
      return { mode: '', until: 0, token: '' }
    }
    sshPruneElevations()
    const ttl = Number(ttlMs) === 0
      ? 0
      : (Number(ttlMs) > 0 ? Math.min(Number(ttlMs), SSH_ELEVATION_TTL) : SSH_ELEVATION_TTL)
    const key = randomBytes(8).toString('hex')
    const grant = { mode: normalizeSshAccess(mode), until: ttl === 0 ? SSH_ELEVATION_FOREVER : Date.now() + ttl }
    sshElevationGrants.set(key, grant)
    sshPruneElevations()
    return { mode: grant.mode, until: grant.until, token: key }
  }

  /**
   * 查一张提权凭据还在不在：凭据只在内存里，对端进程重启就没了。
   * 请求方连接前用它核对，免得拿着已经失效的票当自己还有整机权限。
   * @param token - 凭据号
   * @returns `{ mode, until }`，没有就是空串与 0
   */
  function sshElevationOf(token) {
    sshPruneElevations()
    const grant = sshElevationGrants.get(String(token ?? ''))
    if (grant === undefined) return { mode: '', until: 0 }
    return { mode: grant.mode, until: grant.until }
  }

  /** 客户端给的路径 → 真实路径，并在前两档挡住越界（含 `..` 绕出主目录）。 */
  function sftpRealPath(raw, access) {
    const text = String(raw ?? '').replace(/\\/gu, '/')
    let full
    if (/^[A-Za-z]:\//u.test(text)) full = text
    else if (text.startsWith('/')) {
      const rest = text.replace(/^\/+/u, '')
      full = /^[A-Za-z]:/u.test(rest) ? rest : join(sshHomeDir(), rest)
    } else full = join(sshHomeDir(), text)
    const target = resolve(full)
    if (access !== 'full') {
      const roots = sshWorkspaceRoots()
      if (!roots.some((root) => insideRoot(target, root))) {
        throw sshError('sftp/denied', '这个路径不在允许范围内')
      }
    }
    return target
  }

  /** 回给客户端的路径：主目录显示成 `/`，边界外才给完整路径。 */
  function sftpVirtualPath(real) {
    const home = resolve(sshScopeHome())
    const rel = relative(home, real)
    if (rel === '') return '/'
    if (!rel.startsWith('..') && !isAbsolute(rel)) return `/${rel.split(sep).join('/')}`
    return real.split(sep).join('/')
  }

  const SFTP_ATTRS = (stats) => ({
    mode: stats.mode,
    uid: stats.uid ?? 0,
    gid: stats.gid ?? 0,
    size: stats.size,
    atime: Math.floor(stats.atimeMs / 1000),
    mtime: Math.floor(stats.mtimeMs / 1000),
  })

  /**
   * 一条 SFTP 会话：句柄表留在插件内部，每个请求都落到真实 fs。
   * 范围取 `accessOf()` 的当前值：同一个通道在权限档变了之后立刻按新档走。
   * @param sftp - ssh2 的 sftp 通道
   * @param accessOf - 取这条连接此刻的生效档位
   */
  function startSftpSession(sftp, accessOf) {
    const handles = new Map()
    let seq = 0
    const writable = () => accessOf() !== 'readonly'
    const DENIED = 3
    const FAILURE = 4
    const MISSING = 2
    const EOF = 1

    /** 打开标志：远端 pflags → node fs 的 flag 字符串。`CREAT` 不带 `TRUNC` 时要保留原内容，用 `r+` 而不是 `a`（`a` 会忽略 offset 一路追加）。 */
    const openFlag = (pflags) => {
      const WRITE = 0x02
      const APPEND = 0x04
      const CREAT = 0x08
      const TRUNC = 0x10
      const EXCL = 0x20
      if ((pflags & TRUNC) !== 0) return 'w'
      if ((pflags & APPEND) !== 0) return 'a'
      if ((pflags & CREAT) !== 0) return (pflags & EXCL) !== 0 ? 'wx' : 'r+'
      if ((pflags & WRITE) !== 0) return 'r+'
      return 'r'
    }
    const wantsWrite = (pflags) => (pflags & (0x02 | 0x04 | 0x08 | 0x10)) !== 0

    const entryOf = (handle) => handles.get(handle.toString())

    /** 路径解析：越界或非法直接回 DENIED，调用方拿 `undefined` 就收手。 */
    const realPathOf = (reqid, filename) => {
      try {
        return sftpRealPath(filename, accessOf())
      } catch {
        sftp.status(reqid, DENIED)
        return undefined
      }
    }

    /** 写操作的前置：不可写回 DENIED，路径非法也回 DENIED，剩下的交给 `run`。 */
    const onWrite = (reqid, filename, run) => {
      if (!writable()) { sftp.status(reqid, DENIED); return }
      const path = realPathOf(reqid, filename)
      if (path !== undefined) run(path)
    }

    sftp.on('OPEN', (reqid, filename, pflags) => {
      if (wantsWrite(pflags) && !writable()) { sftp.status(reqid, DENIED); return }
      const path = realPathOf(reqid, filename)
      if (path === undefined) return
      fsp.open(path, openFlag(pflags)).catch((error) => {
        // `r+` 只在文件已存在时成立；OpenSSH 的 scp 先 `CREAT` 打开，新文件要退回 `w` 建出来。
        if (error?.code === 'ENOENT' && openFlag(pflags) === 'r+') return fsp.open(path, 'w')
        throw error
      }).then((handle) => {
        seq += 1
        handles.set(String(seq), { kind: 'file', handle, path })
        sftp.handle(reqid, Buffer.from(String(seq)))
      }).catch(() => sftp.status(reqid, MISSING))
    })

    sftp.on('READ', (reqid, handle, offset, length) => {
      const entry = entryOf(handle)
      if (entry === undefined || entry.kind !== 'file') { sftp.status(reqid, FAILURE); return }
      const buffer = Buffer.alloc(length)
      entry.handle.read(buffer, 0, length, offset).then(({ bytesRead }) => {
        if (bytesRead === 0) sftp.status(reqid, EOF)
        else sftp.data(reqid, buffer.subarray(0, bytesRead))
      }).catch(() => sftp.status(reqid, FAILURE))
    })

    sftp.on('WRITE', (reqid, handle, offset, data) => {
      const entry = entryOf(handle)
      if (entry === undefined || entry.kind !== 'file') { sftp.status(reqid, FAILURE); return }
      if (!writable()) { sftp.status(reqid, DENIED); return }
      entry.handle.write(data, 0, data.length, offset).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
    })

    sftp.on('CLOSE', (reqid, handle) => {
      const entry = entryOf(handle)
      if (entry === undefined) { sftp.status(reqid, FAILURE); return }
      handles.delete(handle.toString())
      if (entry.kind === 'file') entry.handle.close().then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
      else sftp.status(reqid, 0)
    })

    // 客户端发 EOF 表示它不再发请求了；这里必须把通道收掉，否则 OpenSSH 的 scp/sftp 会一直挂着等我们关闭。
    sftp.on('end', () => {
      for (const entry of handles.values()) {
        if (entry.kind === 'file') entry.handle.close().catch(() => undefined)
      }
      handles.clear()
      try { sftp.end() } catch { /* 通道已经关了 */ }
    })

    sftp.on('OPENDIR', (reqid, filename) => {
      const path = realPathOf(reqid, filename)
      if (path === undefined) return
      fsp.readdir(path, { withFileTypes: true }).then((list) => {
        seq += 1
        handles.set(String(seq), { kind: 'dir', path, names: list.map((item) => item.name), at: 0 })
        sftp.handle(reqid, Buffer.from(String(seq)))
      }).catch((error) => sftp.status(reqid, error?.code === 'ENOENT' ? MISSING : FAILURE))
    })

    sftp.on('READDIR', async (reqid, handle) => {
      const entry = entryOf(handle)
      if (entry === undefined || entry.kind !== 'dir') { sftp.status(reqid, FAILURE); return }
      const batch = entry.names.slice(entry.at, entry.at + 32)
      entry.at += batch.length
      if (batch.length === 0) { sftp.status(reqid, EOF); return }
      const names = []
      for (const name of batch) {
        try {
          const stats = await fsp.lstat(join(entry.path, name))
          names.push({ filename: name, longname: `${stats.mode.toString(8).slice(-4)} ${stats.size} ${name}`, attrs: SFTP_ATTRS(stats) })
        } catch {
          names.push({ filename: name, longname: name, attrs: undefined })
        }
      }
      sftp.name(reqid, names)
    })

    const statOf = (method) => (reqid, filename) => {
      const path = realPathOf(reqid, filename)
      if (path === undefined) return
      fsp[method](path).then((stats) => sftp.attrs(reqid, SFTP_ATTRS(stats))
      ).catch((error) => sftp.status(reqid, error?.code === 'ENOENT' ? MISSING : FAILURE))
    }
    sftp.on('STAT', statOf('stat'))
    sftp.on('LSTAT', statOf('lstat'))

    sftp.on('FSTAT', (reqid, handle) => {
      const entry = entryOf(handle)
      if (entry === undefined) { sftp.status(reqid, FAILURE); return }
      const target = entry.kind === 'file' ? entry.handle.stat() : fsp.lstat(entry.path)
      target.then((stats) => sftp.attrs(reqid, SFTP_ATTRS(stats))).catch(() => sftp.status(reqid, FAILURE))
    })

    sftp.on('REALPATH', (reqid, filename) => {
      const path = realPathOf(reqid, filename)
      if (path === undefined) return
      const virtual = sftpVirtualPath(path)
      sftp.name(reqid, [{ filename: virtual, longname: virtual, attrs: {} }])
    })

    sftp.on('REMOVE', (reqid, filename) => onWrite(reqid, filename, (path) => {
      fsp.unlink(path).then(() => sftp.status(reqid, 0)).catch((error) => sftp.status(reqid, error?.code === 'ENOENT' ? MISSING : FAILURE))
    }))

    sftp.on('RMDIR', (reqid, filename) => onWrite(reqid, filename, (path) => {
      fsp.rmdir(path).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
    }))

    sftp.on('MKDIR', (reqid, filename) => onWrite(reqid, filename, (path) => {
      fsp.mkdir(path).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
    }))

    sftp.on('RENAME', (reqid, from, to) => {
      if (!writable()) { sftp.status(reqid, DENIED); return }
      const source = realPathOf(reqid, from)
      if (source === undefined) return
      const target = realPathOf(reqid, to)
      if (target === undefined) return
      fsp.rename(source, target).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
    })

    sftp.on('SETSTAT', (reqid, filename, attrs) => onWrite(reqid, filename, (path) => {
      const steps = []
      if (attrs?.mode !== undefined) steps.push(fsp.chmod(path, attrs.mode))
      if (attrs?.size !== undefined) steps.push(fsp.truncate(path, attrs.size))
      if (attrs?.atime !== undefined || attrs?.mtime !== undefined) {
        steps.push(fsp.utimes(path, attrs.atime ?? attrs.mtime ?? 0, attrs.mtime ?? attrs.atime ?? 0))
      }
      Promise.all(steps).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
    }))

    sftp.on('FSETSTAT', (reqid, handle, attrs) => {
      const entry = entryOf(handle)
      if (entry === undefined || entry.kind !== 'file') { sftp.status(reqid, FAILURE); return }
      if (!writable()) { sftp.status(reqid, DENIED); return }
      // OpenSSH 的 scp 用 `FSETSTAT size` 来截断目标文件，忽略它就会把旧内容留在前面。
      const steps = []
      if (attrs?.size !== undefined) steps.push(entry.handle.truncate(attrs.size))
      if (attrs?.atime !== undefined || attrs?.mtime !== undefined) {
        steps.push(entry.handle.utimes(attrs.atime ?? attrs.mtime ?? 0, attrs.mtime ?? attrs.atime ?? 0))
      }
      Promise.all(steps).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
    })
  }

  /** 起内置 SSH 服务端；认证只认共享密钥（用户名随意，口令 = 本机 token）。 */
  /** 授权公钥文件：一行一个 OpenSSH 公钥，改完即生效（每次认证都重读）。 */
  const sshAuthorizedKeysFile = () => join(sshDir, 'authorized_keys')

  /** 在这份授权公钥里找与客户端出示的公钥 blob 相同的那个，找到才返回可用于验签的 Key。 */
  async function authorizedKeyFor(key) {
    let text
    try {
      text = readFileSync(sshAuthorizedKeysFile(), 'utf8')
    } catch {
      return undefined
    }
    const { utils } = await loadSsh2()
    for (const entry of text.split(/\r?\n/u)) {
      const trimmed = entry.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      let parsed
      try {
        parsed = utils.parseKey(trimmed)
      } catch {
        continue
      }
      const candidate = Array.isArray(parsed) ? parsed[0] : parsed
      if (candidate === undefined || candidate === null || typeof candidate.getPublicSSH !== 'function') continue
      const blob = candidate.getPublicSSH()
      if (candidate.type !== key.algo || blob.length !== key.data.length) continue
      if (timingSafeEqual(blob, key.data)) return candidate
    }
    return undefined
  }

  async function startSshServer() {
    if (sshServer.server !== null) return
    const { Server } = await loadSsh2()
    const hostKey = await ensureSshHostKey()
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      let attempts = 0
      client.on('authentication', (auth) => {
        attempts += 1
        if (attempts > 6) {
          client.end()
          return
        }
        // 口令 = 网络密钥派生的那把（全网同一把），也可以带一段提权凭据（`<口令>#<token>`）：
        // 只有认领到当前那份提权的这一条连接会被放成提权档，别的连接照旧按用户设置。
        const presented = String(auth.password ?? '')
        const at = presented.lastIndexOf('#')
        const givenSecret = at === -1 ? presented : presented.slice(0, at)
        const givenToken = at === -1 ? '' : presented.slice(at + 1)
        const accepted = auth.method === 'password' && secretEquals(givenSecret, peerKey())
        if (accepted) {
          sshPruneElevations()
          const grant = givenToken === '' ? undefined : sshElevationGrants.get(givenToken)
          if (grant !== undefined && grant.until > Date.now()) {
            client.dshElevationMode = grant.mode
            client.dshElevationUntil = grant.until
          }
          auth.accept()
          return
        }
        if (auth.method === 'publickey') {
          void authorizedKeyFor(auth.key).then((key) => {
            let ok = false
            if (key !== undefined) {
              if (auth.signature === undefined) ok = true
              else {
                try {
                  ok = key.verify(auth.blob, auth.signature, auth.hashAlgo) === true
                } catch {
                  ok = false
                }
              }
            }
            if (ok) auth.accept()
            else auth.reject(['password', 'publickey'])
          }).catch(() => { auth.reject(['password', 'publickey']) })
          return
        }
        auth.reject(['password', 'publickey'])
      })
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.on('pty', (acceptPty) => { if (typeof acceptPty === 'function') acceptPty() })
          session.on('exec', (acceptExec, _rejectExec, info) => {
            const stream = typeof acceptExec === 'function' ? acceptExec() : null
            if (stream === null) return
            runSshServerCommand(String(info?.command ?? ''), stream)
          })
          session.on('shell', (acceptShell) => {
            const stream = typeof acceptShell === 'function' ? acceptShell() : null
            if (stream === null) return
            runSshServerShell(stream)
          })
          session.on('sftp', (acceptSftp) => {
            const sftp = typeof acceptSftp === 'function' ? acceptSftp() : null
            if (sftp === null) return
            startSftpSession(sftp, () => sshAccessFor(client))
          })
        })
      })
      client.on('error', () => {
        // 握手/半开连接的错误不需要上报，客户端那边会看到失败。
      })
    })
    server.on('error', (error) => {
      sshServer.error = error instanceof Error ? error.message : String(error)
    })
    try {
      server.listen(sshListenPortNow(), '0.0.0.0')
      await once(server, 'listening')
    } catch (error) {
      sshServer.error = error instanceof Error ? error.message : String(error)
      try { server.close() } catch { /* 没起来就没有要关的 */ }
      throw error
    }
    sshServer.server = server
    sshServer.port = sshListenPortNow()
    sshServer.running = true
    sshServer.error = ''
    logger.info('remote-peers: 节点 SSH 已监听 %d', sshServer.port)
  }

  /** 关掉监听并落盘开关；已经关着也照常返回。 */
  function stopSshServer() {
    for (const session of sshSessions.values()) {
      try { session.client.end() } catch { /* 已断开 */ }
    }
    sshSessions.clear()
    if (sshServer.server !== null) {
      try { sshServer.server.close() } catch { /* 已经关了 */ }
      sshServer.server = null
    }
    sshServer.running = false
  }

  /** 开关：开 = 立刻监听（不需要提权），关 = 立刻断开所有节点会话。 */
  async function sshToggle(enabled) {
    if (enabled === true) {
      await startSshServer()
      sshServer.enabled = true
      writeSshEnabled(true)
    } else {
      stopSshServer()
      sshServer.enabled = false
      writeSshEnabled(false)
    }
    return sshSnapshot()
  }

  /** 节点记录 + 连接方式检查：命中返回 `{ entry }`，否则 `{ code, reason }`（reason 已经是给用户看的一句话）。 */
  function peerForAccess(id) {
    const entry = typeof id === 'string' ? peerById(id) : undefined
    if (entry === undefined) return { code: 'ssh/unknown-peer', reason: '对端记录不存在' }
    if (peerModeOff(entry)) {
      return {
        code: 'ssh/mode-off',
        reason: modeOfPeer(entry) === 'gateway' ? '跨域网关未启用，这个节点暂不可访问' : '局域网连接方式未启用，这个节点暂不可访问',
      }
    }
    return { entry }
  }

  /** 问对端要一份状态：走同一把共享密钥，插件端口而不是 sshd 端口。 */
  async function sshPeerStatus(id) {
    const gate = peerForAccess(id)
    if (gate.entry === undefined) return { reachable: false, reason: gate.reason }
    const peerEntry = gate.entry
    const url = upstreamUrl(peerEntry, '/remote-peers/ssh/status')
    try {
      const response = await fetch(url, { headers: peerHeaders(peerEntry), signal: AbortSignal.timeout(6000) })
      if (response.status === 401) return { reachable: false, reason: '对端没认出本机：确认两台机器都在同一个网里' }
      if (!response.ok) return { reachable: false, reason: `对端返回 ${response.status}` }
      const body = await response.json()
      return {
        reachable: true,
        running: body?.running === true,
        port: Number(body?.port) > 0 ? Number(body.port) : sshListenPortNow(),
        access: normalizeSshAccess(body?.access),
        // 对端的平台决定「完全权限」下的初始位置：Windows 列盘符，其余从根目录开始。
        platform: typeof body?.platform === 'string' ? body.platform : '',
      }
    } catch (error) {
      return { reachable: false, reason: String(error instanceof Error ? error.message : error) }
    }
  }

  /**
   * 给对端要一段临时提权：对端 SFTP 只有一档范围，需要整机路径的功能（远程同步）
   * 只能在对端内存里挂一份带 token 的凭据，`access.json` 与它的「远程访问」档位都不动。
   * 凭据只对「口令里带这个 token」的那条连接生效，别的窗口连上去还是它原来的档。
   * 传空 `mode` 就是立刻撤销。
   * @param id - 对端记录 id
   * @param mode - `full` 或空串（撤销）
   * @param ttlMs - 有效期（毫秒），默认 15 分钟
   * @returns `{ token, mode, until }`；撤销后全为空
   */
  async function sshElevatePeer(id, mode, ttlMs) {
    const gate = peerForAccess(id)
    if (gate.entry === undefined) throw sshError(gate.code, gate.reason)
    const peerEntry = gate.entry
    const revoke = String(mode ?? '') === ''
    // 撤销只撤我们自己那份凭据：对端可能同时给别的请求方发过 token，不能一把清空。
    const body = revoke
      ? { mode: '', token: peerElevations.get(peerEntry.id)?.token ?? '' }
      : { mode: String(mode), ttlMs: Number(ttlMs) || 0 }
    let response
    try {
      response = await fetch(upstreamUrl(peerEntry, '/remote-peers/ssh/elevate'), {
        method: 'POST',
        headers: { ...peerHeaders(peerEntry), 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      })
    } catch (error) {
      throw sshError('ssh/peer-unreachable', `对端连不上：${error instanceof Error ? error.message : String(error)}`)
    }
    if (response.status === 401) throw sshError('ssh/peer-denied', '对端没认出本机：确认两台机器都在同一个网里')
    if (!response.ok) throw sshError('ssh/peer-access-failed', `对端返回 ${response.status}`)
    if (revoke) {
      peerElevations.delete(peerEntry.id)
      savePeerElevations()
      return { token: '', mode: '', until: 0 }
    }
    const grantBody = await response.json()
    const grant = { token: String(grantBody?.token ?? ''), mode: normalizeSshAccess(grantBody?.mode), until: Number(grantBody?.until) || 0 }
    if (grant.token === '' || grant.until <= Date.now()) throw sshError('ssh/elevate-failed', '对端没有给出有效的提权凭据')
    peerElevations.set(peerEntry.id, grant)
    savePeerElevations()
    return { ...grant }
  }

  /**
   * 一键检测「远程访问」：四步依次跑，任一步不过就停在那一步，前面的结果原样带回。
   * 1 对端开关 → 2 命令通道（真发一条 hello）→ 3 文件通道（开 sftp）→ 4 目录读取。
   * 说是「检测」，其实就是最小的一串真实操作：能跑通，用户点「进入」就不会卡在任何一步。
   */
  async function sshProbePeer(id) {
    const steps = []
    /** 记一步并回「是否通过」；后续全用它的返回值决定要不要继续。 */
    const step = (stepId, label, state, detail) => {
      steps.push({ id: stepId, label, state, detail: detail === undefined ? '' : String(detail) })
      return state === 'ok'
    }
    const failureOf = (error) => (error instanceof Error ? error.message : String(error))
    /** 停在哪一步：前三步的失败共用同一个形状。 */
    const failAt = (reason, extra = {}) => ({ reachable: true, running: true, usable: false, reason: String(reason), steps, ...extra })

    const gate = peerForAccess(id)
    if (gate.entry === undefined) {
      step('enabled', '对端已开启', 'fail', gate.reason)
      return { reachable: false, running: false, usable: false, reason: gate.reason, steps }
    }

    // 1. 对端开关
    const status = await sshPeerStatus(id)
    if (status.reachable !== true) {
      const reason = String(status.reason ?? '对端不可达')
      step('enabled', '对端已开启', 'fail', reason)
      return { reachable: false, running: false, usable: false, reason, steps }
    }
    if (status.running !== true) {
      const reason = '对端没有打开这个开关'
      step('enabled', '对端已开启', 'fail', reason)
      return { reachable: true, running: false, usable: false, reason, steps }
    }
    const reached = { port: status.port, access: status.access }
    step('enabled', '对端已开启', 'ok', `端口 ${status.port}`)

    // 2~4 都跑在同一条临时会话上，跑完无论成败都关掉，不留常驻连接。
    let sessionId = ''
    try {
      // 2. 命令通道：建连本身就是一步，再真发一条 hello 确认对端能执行。
      try {
        sessionId = (await sshConnect({ id })).sessionId
      } catch (error) {
        step('hello', '命令通道', 'fail', failureOf(error))
        return failAt(failureOf(error), reached)
      }
      try {
        const alive = await sshExec({ sessionId })
        const echoed = String(alive?.stdout ?? '')
        if (!echoed.includes('dsh-alive')) throw new Error(`hello 没有回包：${echoed.slice(0, 60) || '空响应'}`)
        step('hello', '命令通道', 'ok', `${alive.elapsedMs ?? 0}ms`)
      } catch (error) {
        step('hello', '命令通道', 'fail', failureOf(error))
        return failAt(failureOf(error), reached)
      }

      // 3. 文件通道：能在同一条连接上开出 sftp，说明对端的文件通道确实挂着。
      const session = sshSessionOf(sessionId)
      let sftp
      try {
        sftp = await sftpOf(session)
      } catch (error) {
        step('sftp', '文件通道', 'fail', failureOf(error))
        return failAt(failureOf(error), reached)
      }
      step('sftp', '文件通道', 'ok', '')

      // 4. 目录读取：通道开得出来不代表能读，这里真读一次根路径。
      try {
        const root = await sftpCall(sftp, 'realpath', ['/'], 10_000)
        step('sftp-hello', '目录读取', 'ok', String(root?.filename ?? '/'))
      } catch (error) {
        step('sftp-hello', '目录读取', 'fail', failureOf(error))
        return failAt(failureOf(error), reached)
      }

      return { reachable: true, running: true, usable: true, steps, ...reached }
    } finally {
      if (sessionId !== '') sshClose(sessionId)
    }
  }

  /**
   * 网关节点没有直达路由（内核以 `--no-tun` 运行）：本地口与对端口都由虚拟地址末段算出来，
   * 动态加一条 `127.0.0.1:<本地口> → <对端 vip>:<SSH 口>` 转发，不重启内核。
   */
  async function ensurePortForward(peerEntry) {
    const vip = peerEntry.gateway?.vip
    if (typeof vip !== 'string' || vip === '') throw sshError('ssh/gateway-no-forward', '这个网关节点没有虚拟地址，无法建立通道')
    const local = sshForwardPortOf(vip)
    const key = vip
    if (!sshForwards.has(key)) {
      if (!(await addForwardRule(local, vip, sshListenPortOf(vip)))) {
        throw sshError('ssh/gateway-forward-failed', `到 ${vip}:${sshListenPortOf(vip)} 的转发口建不起来，详见网关日志`)
      }
      sshForwards.add(key)
    }
    return { host: '127.0.0.1', port: local }
  }

  /**
   * 手上那张提权票还作数吗：票在对端内存里，对端一重启就没了，本地记录却还留着。
   * 所以每次要按提权连接之前先问一句；对端说没有就撤掉本地记录，界面自然回到「需要授权」。
   * @param peerEntry - 节点记录
   * @returns 有效的 `{ token, mode, until }`，否则 null
   */
  async function liveElevationOf(peerEntry) {
    const saved = peerElevations.get(peerEntry.id)
    if (saved === undefined || saved.until <= Date.now()) return null
    let alive = null
    try {
      alive = await peerGet(peerEntry, `/remote-peers/ssh/elevation?token=${encodeURIComponent(saved.token)}`, AbortSignal.timeout(6000))
    } catch {
      // 对端还没这个端点或是网络抖：不因为核对不上就把票扔掉，按原样试连接。
      return saved
    }
    if (alive === null || String(alive.mode ?? '') === '' || Number(alive.until ?? 0) <= Date.now()) {
      peerElevations.delete(peerEntry.id)
      savePeerElevations()
      return null
    }
    return { token: saved.token, mode: String(alive.mode), until: Number(alive.until) }
  }

  /** 建立一条 SSH 会话，成功后由 Host 常驻持有（面板随后用它发保活命令）。 */
  async function sshConnect(payload) {
    const gate = peerForAccess(payload?.id)
    if (gate.entry === undefined) throw sshError(gate.code, gate.reason)
    const peerEntry = gate.entry
    const reported = await sshPeerStatus(peerEntry.id)
    if (reported.reachable !== true) throw sshError('ssh/peer-unreachable', String(reported.reason ?? '对端不可达'))
    if (reported.running !== true) throw sshError('ssh/peer-off', '对端没有开启节点 SSH：请在那边打开开关，这边就能直接连上')

    const target = await ensurePortForward(peerEntry)

    // 口令就是网络密钥派生的那把：同网节点算得出同一份，不需要谁复制给谁。
    // 需要整机路径的会话再多带一段提权凭据，对端只认这一条连接。
    const authSecret = peerKey()
    if (authSecret === '') throw sshError('ssh/no-network', '本机还没入网：先在「中继」里建网或入网，再连对端')
    const elevation = payload?.elevated === true ? await liveElevationOf(peerEntry) : null
    const password = elevation === null ? authSecret : `${authSecret}#${elevation.token}`
    const { Client } = await loadSsh2()
    const client = new Client()
    let fingerprint = ''
    const ready = new Promise((resolve, reject) => {
      client.once('ready', resolve)
      client.once('error', reject)
      client.on('keyboard-interactive', (_name, _instructions, _lang, _prompts, finish) => finish([password]))
      client.connect({
        host: target.host,
        port: target.port,
        username: 'dsh',
        password,
        tryKeyboard: true,
        readyTimeout: 20000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 3,
        hostVerifier: (key) => {
          fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/u, '')}`
          return true
        },
      })
    })
    try {
      await ready
    } catch (error) {
      try { client.end() } catch { /* 握手阶段就断了 */ }
      throw sshError('ssh/connect-failed', error instanceof Error ? error.message : String(error))
    }
    const sessionId = `ssh-${randomBytes(6).toString('hex')}`
    // 对端的文件权限档随会话记下来：SFTP 怎么浏览、哪些动作能出现，全由它决定（范围本身仍由对端拦截）。
    const session = {
      client,
      peerId: peerEntry.id,
      remoteAccess: normalizeSshAccess(reported.access),
      remotePlatform: typeof reported.platform === 'string' ? reported.platform : '',
      // 这条连接自己认领到的提权：只影响这条会话的 SFTP 范围。
      elevatedMode: elevation === null ? '' : elevation.mode,
      elevatedUntil: elevation === null ? 0 : elevation.until,
      startedAt: Date.now(),
      fingerprint,
    }
    sshSessions.set(sessionId, session)
    // sftp 通道挂在同一条 SSH 连接上：SSH 连上就等于同时有了 SFTP，没有单独的开关。
    client.on('close', () => {
      sshSessions.delete(sessionId)
      dropSftpChannel(sessionId)
    })
    logger.info('remote-peers: SSH 会话已建立 %s → %s:%d', peerEntry.id, target.host, target.port)
    return {
      sessionId,
      peerId: peerEntry.id,
      host: target.host,
      port: target.port,
      fingerprint,
      access: session.remoteAccess,
      startedAt: Date.now(),
    }
  }

  /** 会话取用：不在就明确回「已断开」，不留下 undefined 往下传。 */
  function sshSessionOf(sessionId) {
    const session = sshSessions.get(typeof sessionId === 'string' ? sessionId : '')
    if (session === undefined) throw sshError('ssh/no-session', '这个 SSH 会话已经断开，请重新连接')
    return session
  }

  /** 保活命令：默认 `echo dsh-alive`，走 exec 通道，带回输出与耗时。 */
  async function sshExec(payload) {
    const session = sshSessionOf(payload?.sessionId)
    const command = typeof payload?.command === 'string' && payload.command.trim() !== '' ? payload.command.trim() : 'echo dsh-alive'
    const started = Date.now()
    return await new Promise((resolve, reject) => {
      let settled = false
      let timer
      const finish = (value, failure) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (failure !== undefined) reject(failure)
        else resolve(value)
      }
      // 面板的保活命令只给 10 秒；工具跑长命令时由调用方把 `timeoutMs` 抬上去。
      const timeoutMs = Number.isFinite(Number(payload?.timeoutMs))
        ? Math.min(600000, Math.max(2000, Math.floor(Number(payload.timeoutMs))))
        : 10000
      timer = setTimeout(() => finish(undefined, sshError('ssh/exec-timeout', `命令 ${Math.round(timeoutMs / 1000)} 秒内没有返回`)), timeoutMs)
      session.client.exec(command, (error, stream) => {
        if (error !== undefined && error !== null) {
          finish(undefined, sshError('ssh/exec-failed', error.message))
          return
        }
        let stdout = ''
        let stderr = ''
        stream.on('data', (chunk) => { stdout += String(chunk) })
        stream.stderr?.on('data', (chunk) => { stderr += String(chunk) })
        stream.on('close', (code) => {
          finish({
            ok: (code ?? 1) === 0,
            code: code ?? 0,
            command,
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            elapsedMs: Date.now() - started,
          })
        })
      })
    })
  }

  // ── SFTP 客户端：挂在节点 SSH 的同一条连接上 ───────────────────────────────
  // 对端服务端本来就把 sftp 子系统接在同一条 SSH 连接里（`session.on('sftp')`），
  // 所以这边不建第二条连接、也不要单独的开关：SSH 连上，SFTP 就已经在。
  // 浏览范围完全由**对端**的 `ssh/access` 决定（readonly/workspace 锁在工作区根、full 放开整台机器）；
  // 本机这一侧只做路径形态校验，避免把本机路径当成对端路径发过去。

  const SFTP_DIR_TTL = 10_000
  const SFTP_DIR_MAX = 16
  const sftpDirCache = new Map()
  const sftpFlights = new Map()

  /** 会话内的复合键（会话 + 路径）：目录缓存与上传句柄都按会话分组，断开时整组丢掉。 */
  const sessionKeyOf = (sessionId, path) => `${sessionId}\n${path}`

  /** 属性里的文件类型是目录？`& 0o170000` 只留类型位。 */
  const isDirMode = (mode) => (Number(mode ?? 0) & 0o170000) === 0o040000

  function dropSftpChannel(sessionId) {
    const session = sshSessions.get(sessionId)
    if (session !== undefined) session.sftpMessage = undefined
    for (const key of [...sftpDirCache.keys()]) {
      if (key.startsWith(`${sessionId}\n`)) sftpDirCache.delete(key)
    }
    dropSftpPuts(sessionId)
  }

  /** 失败码翻成人话：2 不存在、3 权限不足，其余算通用失败，前端不用看数字。带上路径，方便判断是哪一段不对。 */
  function sftpFailureOf(error, path) {
    const at = typeof path === 'string' && path !== '' ? `：${path}` : ''
    const code = Number(error?.code ?? 0)
    if (code === 2) return sshError('ssh/sftp-missing', `对端上没有这个路径${at}`)
    if (code === 3) return sshError('ssh/sftp-denied', `对端权限不允许访问这个路径${at}`)
    return sshError('ssh/sftp-failed', error instanceof Error ? error.message : String(error))
  }

  /** 某个写操作自己的失败说法；不是通用通道失败就原样抛回去。 */
  function sftpReword(error, code, message) {
    if (error?.code === 'ssh/sftp-failed') throw sshError(code, message)
    throw error
  }

  /** 一条 SSH 会话上的 sftp 通道：第一次用到才开，通道断了就丢掉缓存，下次重开。 */
  function sftpOf(session) {
    if (session.sftpMessage !== undefined) return session.sftpMessage
    const message = new Promise((resolve, reject) => {
      session.client.sftp((error, sftp) => {
        if (error !== undefined && error !== null) {
          reject(sshError('ssh/sftp-failed', `对端没有开 SFTP 通道：${error.message}`))
          return
        }
        sftp.on('close', () => {
          if (session.sftpMessage === message) session.sftpMessage = undefined
        })
        resolve(sftp)
      })
    })
    session.sftpMessage = message
    message.catch(() => { if (session.sftpMessage === message) session.sftpMessage = undefined })
    return message
  }

  /** 统一的 sftp 回调包装：带超时，并把错误码换成带 code 的 sshError。 */
  function sftpCall(sftp, method, args, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(sshError('ssh/sftp-timeout', `${method} ${Math.round(timeoutMs / 1000)} 秒没有返回`)), timeoutMs)
      sftp[method](...args, (error, ...rest) => {
        clearTimeout(timer)
        if (error !== undefined && error !== null) {
          reject(sftpFailureOf(error, args[0]))
          return
        }
        resolve(rest.length <= 1 ? rest[0] : rest)
      })
    })
  }

  /**
   * 对端把虚拟路径解析成它自己的绝对路径，给调用方一个能直接引用的落点。
   * 解不出来只当没有这个字段：写操作已经完成，不该因为展示信息失败而报错。
   * @param sftp - 该会话的 SFTP 通道
   * @param path - `sftpPathOf` 规范化后的路径
   * @returns 对端绝对路径，拿不到时为 undefined
   */
  async function sftpRealPathOf(sftp, path) {
    try {
      const value = await sftpCall(sftp, 'realpath', [path], 8000)
      return typeof value === 'string' && value !== '' ? value : undefined
    } catch (error) {
      mark(`sftp realpath ${path} 解析失败 ${error?.code ?? error?.message ?? error}`)
      return undefined
    }
  }

  /** 对端文件在「本机副本」里的稳定来源键：与 HTTP 下载共用一套落盘目录。 */
  const sftpSourceOf = (path) => `sftp://${path}`

  /**
   * 整目录一次读完（对端 `READDIR` 是 32 条一批，ssh2 会一直收到 EOF），
   * 按 offset/limit 切片返回：前端翻页不必每次重新拉整目录。
   */
  async function sftpReadDir(session, sessionId, path) {
    const key = sessionKeyOf(sessionId, path)
    const cached = sftpDirCache.get(key)
    if (cached !== undefined && Date.now() - cached.at < SFTP_DIR_TTL) return cached.entries
    const sftp = await sftpOf(session)
    const list = await sftpCall(sftp, 'readdir', [path])
    const entries = (Array.isArray(list) ? list : [])
      .map((item) => sftpEntryOf(path, item))
      .filter((item) => item.name !== '')
      .sort((left, right) => (left.directory === right.directory
        ? left.name.localeCompare(right.name, 'zh-Hans-CN')
        : left.directory ? -1 : 1))
    sftpDirCache.set(key, { at: Date.now(), entries })
    // 超出上限就丢最早写进来的那条（Map 保留插入顺序，TTL 已经挡住过期项）。
    if (sftpDirCache.size > SFTP_DIR_MAX) {
      const oldest = sftpDirCache.keys().next().value
      if (oldest !== undefined) sftpDirCache.delete(oldest)
    }
    return entries
  }

  /**
   * 对端说某个路径不允许，而这条连接正拿着本地记的提权票：那张票多半已随对端重启失效。
   * 就地作废它（本地记录 + 会话标记），下次打开选择器会重新走「请对端授权」。
   * @param session - SSH 会话
   * @returns 这次作废了票就是 true
   */
  function dropStaleElevation(session) {
    if (Number(session?.elevatedUntil ?? 0) <= 0) return false
    session.elevatedUntil = 0
    session.elevatedMode = ''
    peerElevations.delete(session.peerId)
    savePeerElevations()
    return true
  }

  async function sshSftpList(payload) {
    const session = sshSessionOf(payload?.sessionId)
    const sessionId = String(payload.sessionId)
    const path = sftpPathOf(payload?.path ?? '/')
    const offset = Number.isFinite(Number(payload?.offset)) ? Math.max(0, Number(payload.offset)) : 0
    const limit = Number.isFinite(Number(payload?.limit)) ? Math.min(Math.max(1, Number(payload.limit)), 2000) : 500
    const entries = await sftpReadDir(session, sessionId, path).catch((error) => {
      // 提权票过期被拒时给一句能照着做的话，而不是只说「不允许访问」。
      if (error?.code === 'ssh/sftp-denied' && dropStaleElevation(session)) {
        throw sshError('ssh/sftp-denied', '对端的整机授权已经失效（对方重启过），重新授权一次再试')
      }
      throw error
    })
    return {
      sessionId,
      path,
      parent: sftpParentOf(path),
      access: session.remoteAccess ?? 'workspace',
      total: entries.length,
      offset,
      entries: entries.slice(offset, offset + limit),
      truncated: offset + limit < entries.length,
    }
  }

  async function sshSftpStat(payload) {
    const session = sshSessionOf(payload?.sessionId)
    const sftp = await sftpOf(session)
    const path = sftpPathOf(payload?.path)
    const stats = await sftpCall(sftp, 'lstat', [path])
    return {
      path,
      access: session.remoteAccess ?? 'workspace',
      directory: isDirMode(stats?.mode),
      size: Number(stats?.size ?? 0),
      mtime: Number(stats?.mtime ?? 0) * 1000,
      mode: Number(stats?.mode ?? 0),
    }
  }

  /** 写盘前的临时文件清理：上次崩溃留下的 `.crdownload` 先挪走，免得占着同名目录。 */
  function clearStaging(dir) {
    for (const name of safeReaddir(dir)) {
      if (!name.endsWith('.crdownload')) continue
      try { rmSync(join(dir, name), { force: true }) } catch { /* 删不掉就算了，别盖住真正的失败 */ }
    }
  }

  /** SFTP 读流 → 本机目标文件；边写边记进度，取消时整条读流断掉。 */
  async function writeSftpToDisk(sftp, path, target, entry, signal) {
    const out = createWriteStream(target)
    try {
      const source = sftp.createReadStream(path, { highWaterMark: 64 * 1024 })
      // `pipeline` 自己会等 finish、并在任一端出错时把它们一起 destroy；
      // 不要在它之后再挂 `once(out,'finish')` —— 那时事件早就发过了，会永远等不到。
      await pipeline(source, async function* (chunks) {
        for await (const chunk of chunks) {
          if (signal.aborted) throw abortedError()
          entry.loaded += chunk.byteLength
          yield chunk
        }
      }, out)
    } catch (error) {
      out.destroy()
      throw error
    }
  }

  /**
   * 起一条 SFTP 副本任务：已有副本直接复用，正在取就并到同一条。
   * 「打开」与「下载」共用它，所以同一文件只会取一次。
   */
  function startSftpCopy(session, path, action = '下载') {
    const source = sftpSourceOf(path)
    const key = `${session.peerId}|${source}`
    const local = localCopyPathOf(session.peerId, source)
    if (hasLocalCopy(local)) return { key, local, reused: true, entry: undefined, promise: Promise.resolve(local) }
    const running = sftpFlights.get(key)
    if (running !== undefined) return { key, local, reused: false, entry: liveTransfers.get(key), promise: running }
    const controller = new AbortController()
    const entry = {
      key,
      peerId: session.peerId,
      path: source,
      name: basenameOf(path),
      loaded: 0,
      total: 0,
      startedAt: Date.now(),
      phase: 'downloading',
      localPath: local,
      abort: () => controller.abort(),
    }
    liveTransfers.set(key, entry)
    const promise = (async () => {
      const sftp = await sftpOf(session)
      const stats = await sftpCall(sftp, 'lstat', [path])
      if (isDirMode(stats?.mode)) throw sshError('ssh/sftp-is-directory', '这个路径是目录，不能下载')
      entry.total = Number(stats?.size ?? 0)
      const dir = dirnameOf(local)
      mkdirSync(dir, { recursive: true })
      clearStaging(dir)
      const staging = join(dir, `dsh-${randomBytes(4).toString('hex')}.crdownload`)
      try {
        await writeSftpToDisk(sftp, path, staging, entry, controller.signal)
        if (existsSync(local)) rmSync(local, { force: true })
        renameSync(staging, local)
      } catch (error) {
        try { rmSync(staging, { force: true }) } catch { /* 删不掉就留着，别盖住原始失败 */ }
        throw error
      }
      return local
    })().then((result) => {
      hostDiag(`${action} done ${result} ${String(entry.loaded)}`)
      dropTransfer(key)
      sftpFlights.delete(key)
      return result
    }).catch((error) => {
      sftpFlights.delete(key)
      dropTransfer(key)
      if (isAbortError(error)) {
        hostDiag(`${action} cancelled ${path}`)
      } else {
        hostDiag(`${action} failed ${path}: ${String(error?.message ?? error)}`)
        entry.phase = 'failed'
        entry.failure = String(error?.message ?? error)
        entry.loaded = 0
        liveTransfers.set(key, entry)
        setTimeout(() => { if (entry.phase === 'failed') dropTransfer(key) }, 6000)
      }
      throw error
    })
    promise.catch(() => {})
    sftpFlights.set(key, promise)
    hostDiag(`${action} start ${path} -> ${local}`)
    return { key, local, reused: false, entry, promise }
  }

  /** 下载到本机副本目录并当场回状态；已有副本一次字节都不取。 */
  async function sshSftpDownload(payload) {
    const session = sshSessionOf(payload?.sessionId)
    const path = sftpPathOf(payload?.path)
    // 先确认是不是文件：目录进了队列，前端会先看到「开始下载」再报失败。
    const sftp = await sftpOf(session)
    const stats = await sftpCall(sftp, 'lstat', [path])
    if (isDirMode(stats?.mode)) {
      throw sshError('ssh/sftp-is-directory', '这个路径是目录，不能下载')
    }
    const started = startSftpCopy(session, path, '下载')
    return {
      key: started.key,
      sessionId: String(payload.sessionId),
      path,
      localPath: started.local,
      phase: started.reused ? 'done' : 'downloading',
      reused: started.reused,
      total: started.entry?.total ?? Number(stats?.size ?? 0),
      loaded: started.entry?.loaded ?? 0,
    }
  }

  /** 清掉某个目录的读缓存：写操作做完，下一次列目录必须命中真实盘。 */
  function invalidateSftpDir(sessionId, path) {
    sftpDirCache.delete(sessionKeyOf(sessionId, path))
  }

  /**
   * 权限由对端说了算、而且随时可能被改：每次开面板/列根位置都刷一次，别拿建连时的旧档当准。
   * 刷不到就沿用建连时记下的值。
   */
  async function refreshRemoteAccess(session) {
    try {
      const reported = await sshPeerStatus(session.peerId)
      if (reported.reachable === true) {
        if (typeof reported.access === 'string') session.remoteAccess = normalizeSshAccess(reported.access)
        if (typeof reported.platform === 'string' && reported.platform !== '') session.remotePlatform = reported.platform
      }
    } catch {
      // 刷不到就沿用建连时记下的档。
    }
    return session.remoteAccess ?? 'workspace'
  }

  /** 这条会话自己带没带有效提权：带的话按提权档算，不带就按对端设置。 */
  const sessionElevatedOf = (session) => (Number(session?.elevatedUntil ?? 0) > Date.now()
    ? String(session.elevatedMode ?? session.remoteAccess ?? 'workspace')
    : '')

  /** 面板要的会话视图：权限每开一次都向对端重取，别拿建连时的旧档当准。 */
  async function sftpViewOf(payload) {
    const session = sshSessionOf(payload?.sessionId)
    const access = await refreshRemoteAccess(session)
    return {
      session,
      sessionId: String(payload.sessionId),
      access,
      elevated: sessionElevatedOf(session) || access,
      platform: session.remotePlatform ?? '',
    }
  }

  /** 一条会话的 SFTP 概况：面板据此决定「能不能浏览、能不能下载、能不能改」。 */
  async function sshSftpSnapshot(payload) {
    const view = await sftpViewOf(payload)
    return {
      sessionId: view.sessionId,
      peerId: view.session.peerId,
      access: view.access,
      platform: view.platform,
      writable: view.access !== 'readonly',
      root: '/',
      channel: view.session.sftpMessage !== undefined,
    }
  }

  /** 对端路径统一成 `/` 分隔、去掉末尾分隔符（对端返回的常是 Windows 反斜杠）。 */
  const normalizeRemotePath = (value) => String(value ?? '').replace(/\\/gu, '/').replace(/[\\/]+$/u, '')

  /** 远端路径是否落在另一条远端路径里（含自身）；远端 Windows 路径大小写不敏感。 */
  function insideRemotePath(target, root) {
    const deep = target.toLowerCase()
    const base = root.toLowerCase()
    return deep === base || deep.startsWith(`${base}/`)
  }

  /**
   * 问对端要它的目录清单，以及（给了会话 id 时）这条会话自己的两档目录。
   * 对端在自己的进程里跑 `resolveDshHome()` / `sessions` / `workspaceRegistry`，
   * 所以自定义 `DSH_HOME` 与会话归属都在源头算准，发起端只负责校验目录是否存在。
   * 问不到就报错：路径清单只能来自对端进程，发起端不猜。
   * @param peerEntry - 节点记录（插件端口与共享密钥都在里面）
   * @param dshSessionId - DSH 的会话 id；节点页传空串
   * @returns 对端的 `dirs` 与 `sessionDirs`
   */
  async function sshPeerRoots(peerEntry, dshSessionId) {
    const query = typeof dshSessionId === 'string' && dshSessionId !== ''
      ? `?sessionId=${encodeURIComponent(dshSessionId)}`
      : ''
    let body = null
    try {
      const response = await fetch(upstreamUrl(peerEntry, `/remote-peers/roots${query}`), {
        headers: peerHeaders(peerEntry),
        signal: AbortSignal.timeout(6000),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      body = await response.json()
    } catch (error) {
      throw sshError('ssh/sftp-roots', `问不到对端的目录清单：${error instanceof Error ? error.message : error}`)
    }
    if (body?.type !== 'remote-peers/roots' || !Array.isArray(body.dirs)) {
      throw sshError('ssh/sftp-roots', '对端回的目录清单格式不对')
    }
    const clean = (list) => (Array.isArray(list) ? [...new Set(list.map((path) => normalizeRemotePath(path)).filter((path) => path !== ''))] : [])
    return { dirs: clean(body.dirs), sessionDirs: clean(body.sessionDirs) }
  }

  /** 对端上这个路径真的在（`lstat` 成功）。 */
  async function remoteExists(session, path) {
    try {
      await sftpCall(await sftpOf(session), 'lstat', [path], 10_000)
      return true
    } catch {
      return false
    }
  }

  /**
   * 访问根：会话页两档，节点页一档，取到第一个真实存在的目录；一档都取不到就报错。
   * 会话页：1. 会话当前工作目录 → 2. 它注册所在的工作区 → 3. 包含它们的已注册工作区
   * （前两条目录都没了才用）→ 4. 该节点的默认工作区。
   * 客户端传来的 startPath 不参与取根：它只是会话 header 里那个创建时目录的抄件，比前两档都旧。
   * 节点页：只认默认工作区。
   * @param session - SSH 会话
   * @param dshSessionId - DSH 的会话 id：会话页才有，节点页传空串
   * @returns 对端上真实存在的访问根
   */
  async function resolveRemoteHome(session, dshSessionId = '') {
    const peer = peerById(session.peerId)
    if (peer === undefined) throw sshError('ssh/sftp-no-root', '这个节点已经不在清单里了，读不到它的目录')
    const remote = await sshPeerRoots(peer, dshSessionId)
    const scoped = dshSessionId !== ''
    const rank = remote.sessionDirs.slice(0, 2)
    // 会话页：先是对端算出的会话当前工作目录，再是它注册所在的工作区。
    for (const candidate of rank) {
      if (await remoteExists(session, candidate)) return candidate
    }
    if (scoped) {
      // 这两条都不在了：退到包含它们的已注册工作区（取最深的一条）。
      for (const candidate of rank) {
        const owner = remote.dirs
          .filter((dir) => insideRemotePath(candidate, dir))
          .sort((left, right) => right.length - left.length)[0]
        if (owner !== undefined && await remoteExists(session, owner)) return owner
      }
    }
    // 最后一档：该节点的默认工作区（节点页没有会话，直接落这里）。
    if (remote.dirs[0] !== undefined && await remoteExists(session, remote.dirs[0])) return remote.dirs[0]
    throw sshError('ssh/sftp-no-root', scoped
      ? `对端既没有这个会话的工作目录，也没有它所属或默认的工作区：${dshSessionId}`
      : '对端没有可用的默认工作区：注册表里没有记下任何存在的工作区目录')
  }

  /**
   * 文件管理器的初始位置：会话页按会话 id 让对端算根，节点页不给会话 id（落默认工作区）。
   * 虚拟根 `/` 仍指向解析出来的这个目录；`initial` 给绝对路径，客户端直接按它加载第一屏。
   * @param payload - RPC 参数（`sessionId`、可选的 `dshSessionId`）
   * @returns 文件面板需要的根信息（访问根、可写性、初始路径）
   */
  /**
   * 根下一级：问对端插件自己要（`GET /remote-peers/fs/roots`）。
   * 对端用本地文件系统直接算，不靠 shell、也不靠 SFTP 的 `/`（那个常常落在工作区上）。
   * @param peerId - 节点 id
   * @returns 根下一级的 `{ label, path }` 列表
   */
  async function peerRootDirs(peerId) {
    const peer = peerById(peerId)
    if (peer === undefined) throw sshError('ssh/sftp-roots', '这个节点不在清单里，问不到它的根目录')
    const body = await peerGet(peer, '/remote-peers/fs/roots')
    return Array.isArray(body?.roots) ? body.roots : []
  }

  async function sshSftpRoots(payload) {
    const view = await sftpViewOf(payload)
    const { sessionId, access, elevated, platform } = view
    const home = await resolveRemoteHome(view.session, payload?.dshSessionId)
    return {
      sessionId,
      access,
      elevated,
      platform,
      writable: elevated !== 'readonly',
      home,
      roots: await peerRootDirs(view.session.peerId),
    }
  }

  /** 写操作的两道关：会话得在、对端得不是「仅可查看」。真正落在哪儿仍由对端的范围检查拦住。 */
  async function sftpWriterOf(payload) {
    const session = sshSessionOf(payload?.sessionId)
    if ((session.remoteAccess ?? 'workspace') === 'readonly') {
      throw sshError('ssh/sftp-readonly', '对端把文件权限设成了「仅可查看」，这里不能改动文件')
    }
    return { session, sftp: await sftpOf(session) }
  }

  async function sshSftpMkdir(payload) {
    const { sftp } = await sftpWriterOf(payload)
    const path = sftpPathOf(payload?.path)
    const parent = sftpParentOf(path)
    try {
      await sftpCall(sftp, 'mkdir', [path])
    } catch (error) {
      sftpReword(error, 'ssh/sftp-mkdir-failed', '建不了这个文件夹：同名项可能已经存在，或对端不允许')
    }
    invalidateSftpDir(String(payload.sessionId), parent)
    return { path, parent }
  }

  async function sshSftpRename(payload) {
    const { session, sftp } = await sftpWriterOf(payload)
    const sessionId = String(payload.sessionId)
    const from = sftpPathOf(payload?.from)
    const to = sftpPathOf(payload?.to)
    if (from === to) return { from, to }
    // 先看目标在不在：SFTP 的 RENAME 在 Windows 上覆盖不了已有文件，先给一句能懂的失败。
    let occupied = true
    try {
      await sftpCall(sftp, 'lstat', [to], 8000)
    } catch (error) {
      if (error?.code === 'ssh/sftp-missing') occupied = false
      else throw error
    }
    if (occupied) throw sshError('ssh/sftp-exists', '目标位置已经有同名的项，换个名字再试')
    try {
      await sftpCall(sftp, 'rename', [from, to])
    } catch (error) {
      sftpReword(error, 'ssh/sftp-rename-failed', '改不了名字：对端不允许，或名字里有它不接受的字符')
    }
    invalidateSftpDir(sessionId, sftpParentOf(from))
    invalidateSftpDir(sessionId, sftpParentOf(to))
    return { from, to }
  }

  async function sshSftpRemove(payload) {
    const { session, sftp } = await sftpWriterOf(payload)
    const sessionId = String(payload.sessionId)
    const path = sftpPathOf(payload?.path)
    const stats = await sftpCall(sftp, 'lstat', [path])
    const directory = isDirMode(stats?.mode)
    try {
      // 目录只走非递归的 rmdir：删整棵树不该是一个按钮的副作用。
      await sftpCall(sftp, directory ? 'rmdir' : 'unlink', [path])
    } catch (error) {
      sftpReword(error, 'ssh/sftp-remove-failed', directory ? '删不掉这个文件夹：里面可能还有东西' : '删不掉这个文件：对端不允许')
    }
    invalidateSftpDir(sessionId, sftpParentOf(path))
    return { path, directory }
  }

  /** 单块写入上限：前端按 512 KiB 切片，这里再挡一道，避免一次塞进超大 body。 */
  const SFTP_PUT_MAX = 6 * 1024 * 1024
  /** 正在写的上传句柄：`${sessionId}\n${path}` → `{ sftp, handle }`；一次上传跨多次 RPC，句柄留在 Host。 */
  const sftpPutHandles = new Map()

  function dropSftpPuts(sessionId) {
    for (const [key, value] of [...sftpPutHandles]) {
      if (!key.startsWith(`${sessionId}\n`)) continue
      sftpPutHandles.delete(key)
      try { value.sftp.close(value.handle, () => {}) } catch { /* 通道可能已经断了 */ }
    }
  }

  /**
   * 分块写一个文件：`offset` 0 表示从头（顺便截断），`last` 表示最后一块。
   * 内容走 base64：前端在渲染进程里拿到的只有字节，没有对端文件路径可借用。
   */
  async function sshSftpPut(payload) {
    const { session, sftp } = await sftpWriterOf(payload)
    const sessionId = String(payload.sessionId)
    const path = sftpPathOf(payload?.path)
    const key = sessionKeyOf(sessionId, path)
    const offset = Number.isFinite(Number(payload?.offset)) ? Math.max(0, Math.floor(Number(payload.offset))) : 0
    const chunk = Buffer.from(typeof payload?.data === 'string' ? payload.data : '', 'base64')
    if (chunk.length > SFTP_PUT_MAX) throw sshError('ssh/sftp-too-large', '这一块内容太大，上传被拒绝')
    let current = offset === 0 ? undefined : sftpPutHandles.get(key)
    if (current === undefined) {
      // 从头写：上一轮留下的句柄先关掉，不然旧内容会留在新文件里。
      const previous = sftpPutHandles.get(key)
      if (previous !== undefined) {
        sftpPutHandles.delete(key)
        try { await sftpCall(previous.sftp, 'close', [previous.handle]) } catch { /* 旧的写句柄已经没用了 */ }
      }
      const handle = await sftpCall(sftp, 'open', [path, 'w'])
      current = { sftp, handle }
      sftpPutHandles.set(key, current)
    }
    if (chunk.length > 0) {
      await sftpCall(current.sftp, 'write', [current.handle, chunk, 0, chunk.length, offset], 30_000)
    }
    const size = offset + chunk.length
    if (payload?.last === true) {
      sftpPutHandles.delete(key)
      try { await sftpCall(current.sftp, 'close', [current.handle]) } catch { /* 写完关不掉不影响已落盘的字节 */ }
      invalidateSftpDir(sessionId, sftpParentOf(path))
      return { path, size, done: true }
    }
    return { path, size, done: false }
  }

  /** 把已经下载到本机的那份副本交给系统：`open` 用关联程序打开，`reveal` 只定位。 */
  async function sshSftpLocal(payload) {
    const session = sshSessionOf(payload?.sessionId)
    const path = sftpPathOf(payload?.path)
    const local = localCopyPathOf(session.peerId, sftpSourceOf(path))
    if (!hasLocalCopy(local)) throw sshError('ssh/sftp-no-local', '还没有下载这份文件')
    launchLocal(local, payload?.action === 'reveal' ? 'reveal' : 'open')
    return { path: local, action: payload?.action === 'reveal' ? 'reveal' : 'open' }
  }

  /** 断开一条会话；已经断开也回 `closed:false`，前端不必为此报错。 */
  function sshClose(sessionId) {
    const session = typeof sessionId === 'string' ? sshSessions.get(sessionId) : undefined
    if (session === undefined) return { closed: false }
    sshSessions.delete(sessionId)
    try { session.client.end() } catch {
      try { session.client.destroy() } catch {
        // 已经断开。
      }
    }
    return { closed: true }
  }

  // ── 远端任务：把一件事交给**对端自己的 agent**，它在对端自己的环境里跑 ──────────
  // 与 `remote_ssh` 的分工：那边是本端脑子指挥远端手；这里连脑子一起借，对端的模型、工作区、
  // 工具全部参与。本端只看过程（旁路流式帧）与结果（终稿 + 会话），不认识对端的路径。
  const remoteTasks = new Map() // taskId → 任务记录；只活在进程内
  const remoteTaskOfSession = new Map() // 对端会话 id → 最近一次任务，用于把帧归到任务上

  /** 合帧间隔：token 帧几十毫秒一个，攒一批再推，SSE 不至于把本端事件循环压住。 */
  const TASK_FRAME_INTERVAL_MS = 50

  /** 本端在对端的身份：机器名(当前渠道的地址)，同时用作专属工作区目录名。 */
  function selfWorkspaceLabel() {
    const name = hostname() ?? 'remote'
    const vip = typeof gateway?.vip === 'string' ? gateway.vip : ''
    return vip === '' ? name : `${name}(${vip})`
  }

  /** 目录名要跨 Windows/Linux 都能落地。 */
  function safeDirName(text) {
    return String(text).replace(/[\\/:*?"<>|]/gu, '-').replace(/\s+/gu, ' ').trim().slice(0, 80) || 'remote'
  }

  /** 把一帧推给这条任务的订阅者；文本帧同时累积成终稿。 */
  function taskEmit(task, frame) {
    task.frames.push(frame)
    if (frame.t === 'text') task.text += frame.d
    task.outbox.push(frame)
    if (task.flushTimer !== undefined) return
    task.flushTimer = setTimeout(() => {
      task.flushTimer = undefined
      flushTask(task)
    }, TASK_FRAME_INTERVAL_MS)
    task.flushTimer.unref?.()
  }

  function flushTask(task) {
    const batch = task.outbox.splice(0)
    for (const send of task.subscribers) {
      for (const item of batch) {
        try { send(item) } catch { /* 单个订阅者断开不影响其它订阅者 */ }
      }
    }
  }

  /** 收尾：落结束帧、立即送出（不等合帧）、解除订阅。重复调用无副作用。 */
  function taskEnd(task, reason) {
    if (task.done === true) return
    task.done = true
    task.reason = reason
    task.finishedAt = Date.now()
    task.frames.push({ t: 'end', reason })
    task.outbox.push({ t: 'end', reason })
    if (task.flushTimer !== undefined) {
      clearTimeout(task.flushTimer)
      task.flushTimer = undefined
    }
    flushTask(task)
    task.subscribers.clear()
  }

  /** 对端 agent 的流式帧：按会话找到正在跑的任务，只把文本增量推出去。 */
  ctx.effect(() => {
    const stop = ctx.on?.('agent/assistant-stream', ({ agent, frame }) => {
      const task = remoteTasks.get(remoteTaskOfSession.get(String(agent?.id ?? '')) ?? '')
      if (task === undefined || task.done === true) return
      if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') taskEmit(task, { t: 'text', d: frame.chunk.text })
    }, { global: true })
    return () => stop?.()
  }, 'remote-peers/task: 远端任务的流式帧')

  /**
   * 对端会话：第一轮走对端自己的工作区 / 会话 API 建（索引、侧栏、模型路由全由对端维护），
   * 之后按专属目录里记下的会话 id 直接 resume —— `create` 只复用**空白**会话，聊过的会话
   * 再走 `create` 会被对端另起一条新的，上下文就断了。
   * @param sessionId - 本端算出的对端会话 id
   * @param dir - 专属工作区目录
   * @param dir - 专属工作区目录
   * @param wanted - 本端记住的对端真实会话 id，空串表示这条本端会话还没推过
   * @returns 手里这条对端会话的 id 与它的 agent
   */
  async function openRemoteSession(dir, wanted) {
    const workspaces = ctx.get('workspaceController')
    const sessions = ctx.get('sessionController')
    if (workspaces === undefined || sessions === undefined) throw new Error('对端没有工作区 / 会话 API：remote_task 不可用')
    if (wanted !== '') {
      const existing = await sessions.resolveAgent(wanted)
      if ('agent' in existing) return { sessionId: wanted, agent: existing.agent }
    }
    // 头一轮（或对端把这条删了）：建会话。id 交给对端自己发，侧栏里就是正常的 session-xxxx。
    const { workspace } = await workspaces.create({ path: dir })
    const created = await sessions.create({
      ...(wanted === '' ? {} : { sessionId: wanted }),
      workspaceId: workspace.workspaceId,
    })
    const resolved = await sessions.resolveAgent(created.sessionId)
    if ('error' in resolved) throw new Error(`对端会话解析失败：${resolved.error.message}`)
    return { sessionId: created.sessionId, agent: resolved.agent }
  }

  /** 本端上送的文件落在工作任务区里，返回落盘路径，prompt 里直接用这些**对端路径**。 */
  function writeTaskFiles(dir, files) {
    const list = Array.isArray(files) ? files : []
    const saved = []
    if (list.length === 0) return { files: saved, note: '' }
    const stamp = new Date().toISOString().replace(/[-:.TZ]/gu, '').slice(0, 14)
    const inbox = join(dir, 'inbox', stamp)
    mkdirSync(inbox, { recursive: true })
    for (const item of list) {
      const name = basename(String(item?.name ?? '')) || `file-${saved.length + 1}`
      const bytes = Buffer.from(String(item?.base64 ?? ''), 'base64')
      if (bytes.length === 0) continue
      const target = join(inbox, safeDirName(name))
      writeFileSync(target, bytes)
      saved.push({ name, path: target, bytes: bytes.length })
    }
    const note = saved.length === 0
      ? ''
      : `本端已经把这些文件传上来并落在本机，直接用下面的路径：\n${saved.map((item) => `- ${item.path}`).join('\n')}`
    return { files: saved, note }
  }

  /**
   * 开一条远端任务：建/复用对端会话 → 落文件 → followup 一轮。
   * @param payload - `{ sessionId, workspaceName, prompt, files }`
   * @returns 任务 id、对端会话 id、工作目录与落盘文件
   */
  async function peerTaskStart(payload) {
    if (ctx.get('workspaceController') === undefined) throw new Error('对端没有工作区 API：remote_task 不可用')
    const root = workspaceDirsLocal()[0] ?? ''
    if (root === '') throw new Error('对端没有已登记的工作区')

    const label = safeDirName(payload?.workspaceName ?? selfWorkspaceLabel())
    const dir = join(root, 'remote-peers', label)
    mkdirSync(dir, { recursive: true })

    // 结束半小时以上的任务记录没有回看价值，顺手清掉，避免进程内无限累积。
    const pruneBefore = Date.now() - 30 * 60 * 1000
    for (const [id, item] of remoteTasks) {
      if (item.done === true && (item.finishedAt ?? item.startedAt) < pruneBefore) remoteTasks.delete(id)
    }

    const inbox = writeTaskFiles(dir, payload?.files)
    // 对端真实会话 id 由本端记（会话与本机会话同生共死），对端自己不落任何插件文件。
    const wanted = String(payload?.peerSessionId ?? '').trim()
    const opened = await openRemoteSession(dir, wanted)
    const sid = opened.sessionId

    const taskId = `task-${randomBytes(6).toString('hex')}`
    const task = {
      taskId, sessionId: sid, dir,
      text: '', frames: [], outbox: [], subscribers: new Set(),
      done: false, reason: null, startedAt: Date.now(), flushTimer: undefined,
    }
    remoteTasks.set(taskId, task)
    remoteTaskOfSession.set(sid, taskId)

    const prompt = [String(payload?.prompt ?? '').trim(), inbox.note].filter((line) => line !== '').join('\n\n')
    const sessions = ctx.get('sessionController')
    if (sessions === undefined) throw new Error('对端没有会话 API：remote_task 不可用')
    const agent = opened.agent
    await sessions.prompt({
      sessionId: sid, mode: 'queue', requestId: `remote-${taskId}`,
      content: [{ type: 'text', text: prompt }],
    }, new AbortController().signal)
    agent.whenIdle().then(
      () => taskEnd(task, 'completed'),
      (error) => {
        taskEmit(task, { t: 'error', message: error instanceof Error ? error.message : String(error) })
        taskEnd(task, 'error')
      },
    )
    return { taskId, sessionId: sid, dir, files: inbox.files }
  }

  /** 取消一条任务：断流不等于停止，停必须显式喊一声。 */
  async function peerTaskCancel(taskId) {
    const task = remoteTasks.get(taskId)
    if (task === undefined) return { cancelled: false, reason: 'unknown-task' }
    // 已经跑完的任务没有可掐的轮次：如实回 already-finished，别让本端以为是自己叫停的。
    if (task.done === true) return { cancelled: false, reason: 'already-finished' }
    await ctx.get('sessionController')?.cancel({ sessionId: task.sessionId })
    taskEnd(task, 'cancelled')
    return { cancelled: true }
  }

  /** 一条任务的 SSE：先回放已产出的帧，再跟实时帧。 */
  function serveTaskStream(req, res, task) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': remote-peers task stream open\n\n')
    const send = (frame) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(frame)}\n\n`)
    }
    for (const frame of task.frames) send(frame)
    if (task.done === true) {
      res.end()
      return
    }
    task.subscribers.add(send)
    req.on('close', () => { task.subscribers.delete(send) })
  }

  // ── 给子 agent 用的执行面：`remote_ssh` / `remote_sftp` 两个工具的全部落点 ──────
  // 工具侧只拿到一个节点名字，会话复用、权限档、路径形态校验都走面板同一套实现，
  // 免得两处各写一份、对端行为还不一致。
  /** 节点在工具里的称呼：与左栏显示名同一口径（备注优先，其次机器名，最后 host:port）。 */
  function nodeLabelOf(peer) {
    if (typeof peer?.note === 'string' && peer.note !== '') return peer.note
    if (typeof peer?.name === 'string' && peer.name !== '') return peer.name
    return `${peer?.host ?? ''}:${peer?.port ?? ''}`
  }

  const KIND_LABEL = { desktop: '桌面端', mobile: '手机端' }

  /**
   * 每轮组装 prompt 时现读 `peers` 渲染节点目录；空清单返回空串，不占篇幅。
   * 在线 / 延迟是动态探活，不放这里，由 remote_peers 工具 ping 现查。
   */
  function renderPeerCatalog() {
    if (peers.length === 0) return ''
    const lines = peers.map((item) => {
      const label = nodeLabelOf(item)
      const machine = String(item?.name ?? '')
      const vip = item?.gateway?.vip ?? ''
      const kind = KIND_LABEL[item?.kind] ?? ''
      const parts = [label]
      if (machine !== '' && machine !== label) parts.push(`机器名 ${machine}`)
      if (vip !== '') parts.push(vip)
      if (kind !== '') parts.push(kind)
      return `- ${parts.join('，')}（节点 id ${item.id}）`
    })
    return [
      '本网已登记的远程节点（提到下面的名字或备注、或问"有哪些节点/机器/某台在不在"时，属于远程节点：'
        + '先用 remote_peers 核对清单与在线状态，不要把名字当成本机硬件或软件去查；在节点上执行命令用 remote_ssh）：',
      ...lines,
    ].join('\n')
  }

  /** 工具只递过来一个名字：id、备注、机器名、「备注(机器名)」都认。 */
  function nodeOf(key) {
    const text = String(key ?? '').trim()
    if (text === '') throw new Error('需要指定节点：写节点名、机器名或节点 id 都可以')
    const byId = peers.find((item) => item.id === text)
    if (byId !== undefined) return byId
    const rows = peers.filter((item) => {
      const label = nodeLabelOf(item)
      return label === text || String(item?.name ?? '') === text || `${label}(${String(item?.name ?? '')})` === text
    })
    if (rows.length === 1) return rows[0]
    if (rows.length === 0) throw new Error(`没有节点叫「${text}」；现在能看到：${peers.map(nodeLabelOf).join('、') || '（空）'}`)
    throw new Error(`「${text}」匹配到多个节点，请改用机器名或节点 id：${rows.map(nodeLabelOf).join('、')}`)
  }

  /** 一条到某节点的 SSH 会话：已经连着就复用，没连就现建（对端没开开关时这里会报出来）。 */
  async function nodeSessionOf(key) {
    const peer = nodeOf(key)
    const existing = [...sshSessions.entries()].find(([, item]) => item.peerId === peer.id)
    if (existing !== undefined) return { peer, sessionId: existing[0] }
    const created = await sshConnect({ id: peer.id })
    return { peer, sessionId: created.sessionId }
  }

  /** SFTP 通道挂在同一条 SSH 连接上，拿到它就能直接读写对端文件。 */
  async function nodeSftpOf(key) {
    const { peer, sessionId } = await nodeSessionOf(key)
    return { peer, sessionId, sftp: await sftpOf(sshSessionOf(sessionId)) }
  }

  /** 每个会话的对端默认工作区：工具每 5 秒最多问一次，连发几个写操作不会各问一遍。 */
  const nodeHomes = new Map()

  /** 对端默认工作区的绝对路径：工具拼相对路径、判断盘符都靠它；同一会话 5 秒内复用。 */
  async function nodeHomeOf(sessionId) {
    const cached = nodeHomes.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < 5000) return cached.home
    const { home } = await sshSftpRoots({ sessionId })
    nodeHomes.set(sessionId, { at: Date.now(), home })
    return home
  }

  /* ───────────────── 远端同步（Syncthing sidecar） ─────────────────
   * 两端各起一个 Syncthing 实例，插件负责二进制、身份、配对、folder 与状态聚合；
   * 同步记录（uuid + 两端绝对路径 + 启用态 + 忽略列表）由插件自己双向镜像，只有
   * 「两端都启用」时才真的建 folder。端口沿用插件口径：37200 + 本机渠道地址末段。
   */

  const SYNC = Object.freeze({
    version: '2.1.7',
    /** 同步口 = 20600 + 本机末段；与插件口（20000 段）错开。口径只在 GATEWAY 段位表里写一次。 */
    portBase: GATEWAY.syncListenBase,
    /** 各平台发布物的 sha256，只有这里列出的平台会被自动下载。 */
    sha256: {
      'windows-amd64': '3ce7da770f546a8d02b65b2e7ee31f2a3b8b7c3f990ede045590cca4172ecfe1',
      'windows-arm64': 'd535ffd611b3af223de64bc5dfc60c378881eb13d5c8ecb1431b7407094c15ff',
      'macos-amd64': 'b8be90176d0f24daebae7b5aaddac52ebfae395df6d99f5e0e54656db00868cb',
      'macos-arm64': '2df075b463231a307c91da657157beaed06383a941ba7ea04d33d536e3c4af38',
      'linux-amd64': '2edc416e7ed136b7c858ed5f3f02a3b8316589605e54c380228ceea7acbf0142',
    },
    downloadBase: 'https://github.com/syncthing/syncthing/releases/download',
    /** 国内直连 GitHub 常常卡住：下载失败就按顺序换这些镜像前缀重试（都指同一个文件）。 */
    downloadMirrors: ['', 'https://ghfast.top/', 'https://gh-proxy.com/'],
    /** 默认忽略：代码仓里没必要跨机搬的东西。面板里一行一条可改，也能重置回这一份。 */
    ignores: [
      'node_modules', '.git', 'dist', 'build', 'out', 'target', '__pycache__', 'vendor/bundle',
      '*.log', '*.tmp', '*.pyc', '.DS_Store', 'Thumbs.db',
      '.idea', '.vscode', '.vs', '*.suo', '*.user',
      'coverage', '.next', '.cache', '.gradle', '.venv', 'venv',
    ],
  })

  const syncRootDir = join(settings.stateDir, 'syncthing')
  const syncHomeDir = join(syncRootDir, 'home')
  const syncBinDir = join(syncRootDir, 'bin')
  const syncStateFile = join(syncRootDir, 'state.json')
  const syncLogName = join(syncRootDir, 'syncthing.log')
  /** 最近同步的落盘文件：重启后接着看，只留最近 20 条。 */
  const syncRecentFile = join(syncRootDir, 'recent.json')
  const SYNC_RECENT_KEEP = 20

  /**
   * 启动阶段：面板靠它说清「卡在哪」，不用只显示一句「生成中…」。
   * `download` 下载二进制 → `init` 生成配置 → `start` 起实例等 REST → `ready` 就绪；失败落 `error` 并带上原文。
   */
  let syncPhase = 'idle'
  let syncPhaseDetail = ''
  let syncLastError = ''
  /** 下载进度：源给了 content-length 就有总数，否则只报已收字节。 */
  const syncDownload = { received: 0, total: 0 }
  function syncSetPhase(phase, detail = '') {
    syncPhase = phase
    syncPhaseDetail = detail
  }

  /** 同步侧的持久状态：身份、端口、区块总开关、记录与墓碑。 */
  let syncState
  function syncLoad() {
    if (syncState !== undefined) return syncState
    let raw = {}
    try { raw = JSON.parse(readFileSync(syncStateFile, 'utf8')) } catch { /* 首次启用：下面给默认值 */ }
    syncState = { apiKey: '', deviceId: '', guiPort: GATEWAY.guiPort, listenPort: 0, master: false, records: [], tombstones: {}, ...raw }
    // 两个口都是约定值：老状态里存下来的号一律覆盖掉，免得升级后还按旧号去找。
    syncState.guiPort = GATEWAY.guiPort
    if (syncState.apiKey === '') syncState.apiKey = randomBytes(16).toString('hex')
    // 老状态里的记录没有 `primed`：它们早已清过一次，补成已清理，免得升级后把目录再清一遍。
    syncState.records = (Array.isArray(syncState.records) ? syncState.records : [])
      .map((record) => ({ primed: true, ...record }))
    syncState.tombstones = syncState.tombstones ?? {}
    return syncState
  }
  function syncSave() {
    mkdirSync(syncRootDir, { recursive: true })
    writeFileSync(syncStateFile, JSON.stringify(syncState, null, 2))
  }

  /** 平台键（发布物命名用）：windows-amd64 / macos-arm64 / linux-amd64。 */
  function syncPlatformKey() {
    const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : ''
    const arch = process.arch === 'x64' ? 'amd64' : process.arch
    return os === '' ? '' : `${os}-${arch}`
  }
  function syncExeName() {
    return process.platform === 'win32' ? 'syncthing.exe' : 'syncthing'
  }
  function syncAssetName(key) {
    return `syncthing-${key}-v${SYNC.version}.${key.startsWith('linux') ? 'tar.gz' : 'zip'}`
  }
  function syncExePath() {
    const exe = join(syncBinDir, syncExeName())
    return existsSync(exe) ? exe : undefined
  }

  /**
   * 用系统 curl 下一个文件：Node 自带的 fetch 在部分机器上拿到响应头和 content-length 后正文一直不来
   * （对端实测三次全 120 秒超时、落 0 字节），curl 走系统的 TLS 栈就没这问题。
   * 进度靠轮询落地文件的大小，源给了 content-length 才算百分比。
   * @returns 空串表示成功，否则是给面板看的失败原因
   */
  async function syncDownloadFile(url, archive) {
    const bin = process.platform === 'win32' ? 'curl.exe' : 'curl'
    const head = await runCommand(bin, ['-sIL', '--max-time', '20', url], 30000).catch(() => null)
    const lengths = [...String(head?.stdout ?? '').matchAll(/content-length:\s*(\d+)/gi)]
    syncDownload.total = lengths.length === 0 ? 0 : Number(lengths.at(-1)[1]) || 0
    syncDownload.received = 0
    rmSync(archive, { force: true })
    const child = spawn(bin, ['-L', '--fail', '--silent', '--show-error', '-o', archive, '--max-time', '300', url], { windowsHide: true })
    let failure = ''
    child.stderr.on('data', (chunk) => { failure += String(chunk) })
    const poll = setInterval(() => {
      try { syncDownload.received = statSync(archive).size } catch { /* 文件还没落地 */ }
    }, 250)
    const code = await new Promise((resolve) => {
      child.once('exit', resolve)
      child.once('error', (error) => { failure = String(error?.message ?? error); resolve(-1) })
    })
    clearInterval(poll)
    if (code !== 0) return failure.trim() === '' ? `curl 退出码 ${String(code)}` : failure.trim().slice(0, 200)
    try { syncDownload.received = statSync(archive).size } catch { /* 下面统一判空 */ }
    return syncDownload.received === 0 ? '拿到的文件是空的' : ''
  }

  /** 缺二进制时下载并按钉死的 sha256 校验，再用系统 tar 解压（Windows 自带 bsdtar）。 */
  async function ensureSyncBinary() {
    const ready = syncExePath()
    if (ready !== undefined) return ready
    const key = syncPlatformKey()
    if (key === '' || SYNC.sha256[key] === undefined) throw new Error(`本平台（${process.platform}/${process.arch}）没有可自动下载的同步引擎，请手动放一份到 ${syncBinDir}`)
    const asset = syncAssetName(key)
    const base = `${SYNC.downloadBase}/v${SYNC.version}/${asset}`
    mkdirSync(syncBinDir, { recursive: true })
    const archive = join(syncBinDir, asset)
    let downloaded = false
    let lastFailure = ''
    for (const prefix of SYNC.downloadMirrors) {
      const url = `${prefix}${base}`
      logger.info('remote-peers: 首次启用远端同步，下载 Syncthing %s', url)
      syncSetPhase('download', prefix === '' ? 'GitHub 直连' : prefix.replace(/^https:\/\//, '').replace(/\/$/, '') + ' 镜像')
      const failure = await syncDownloadFile(url, archive)
      if (failure === '') {
        downloaded = true
        break
      }
      lastFailure = failure
      hostDiag(`syncthing download ${url}: ${failure}`)
    }
    if (!downloaded) throw new Error(`下载同步引擎失败（直连与镜像都没通）：${lastFailure}；也可手动放一份到 ${syncBinDir}`)
    syncSetPhase('download', '校验与解压')
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex')
    if (digest !== SYNC.sha256[key]) {
      rmSync(archive, { force: true })
      throw new Error(`同步引擎校验和不对（期望 ${SYNC.sha256[key]}，实际 ${digest}）`)
    }
    const unpacked = join(syncBinDir, 'unpack')
    rmSync(unpacked, { recursive: true, force: true })
    mkdirSync(unpacked, { recursive: true })
    const untar = await runCommand('tar', ['-xf', archive, '-C', unpacked], 180000)
    if (untar.code !== 0) throw new Error(`解压同步引擎失败：${untar.stderr.trim() === '' ? untar.code : untar.stderr.trim()}`)
    for (const name of safeReaddir(unpacked)) {
      const inner = join(unpacked, name)
      if (!statSync(inner).isDirectory()) continue
      for (const file of safeReaddir(inner)) {
        if (file === syncExeName()) renameSync(join(inner, file), join(syncBinDir, file))
      }
    }
    rmSync(archive, { force: true })
    rmSync(unpacked, { recursive: true, force: true })
    const exe = syncExePath()
    if (exe === undefined) throw new Error('解压后没有找到同步引擎的可执行文件')
    if (process.platform !== 'win32') {
      try { chmodSync(exe, 0o755) } catch { /* 手动 chmod 也能用 */ }
    }
    return exe
  }

  /** 首次启用时生成 config.xml 与证书（= deviceId 的来源）；已有配置直接跳过。 */
  async function ensureSyncConfig(exe) {
    if (existsSync(join(syncHomeDir, 'config.xml'))) return
    mkdirSync(syncHomeDir, { recursive: true })
    const answer = await runCommand(exe, ['generate', `--home=${syncHomeDir}`], 120000)
    if (answer.code !== 0) throw new Error(`同步引擎初始化失败：${answer.stderr.trim() === '' ? answer.code : answer.stderr.trim()}`)
  }

  /** 本机的同步监听地址：当前渠道的虚拟地址（网关取 VIP，局域网取本机局域网 IP）。 */
  /** 本机的同步监听地址：本机的虚拟地址（局域网模式已并入网关，不再有第二种地址来源）。 */
  function syncAddressOf() {
    return String(gateway?.vip ?? '')
  }
  /** 本机的同步口：没有虚拟地址就没有同步口（也就不该断言到一个猜出来的号）。 */
  function syncListenPortOf() {
    const vip = syncAddressOf()
    if (vip === '') throw new Error('本机还没入网：同步口由虚拟地址算出')
    return syncPortOf(vip)
  }

  /** Syncthing 的 REST 调用：只打本机回环口，带我们生成的 api key。 */
  async function syncApi(restPath, init) {
    const state = syncLoad()
    const response = await fetch(`http://127.0.0.1:${state.guiPort}${restPath}`, {
      method: init?.method ?? 'GET',
      headers: { 'x-api-key': state.apiKey, 'content-type': 'application/json' },
      body: init?.body,
      signal: AbortSignal.timeout(init?.timeoutMs ?? 5000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`同步引擎接口 ${restPath} 返回 ${response.status}${text === '' ? '' : `：${text.slice(0, 160)}`}`)
    return text === '' ? null : JSON.parse(text)
  }

  /** 实例是否已经应答：REST 通就算就绪（config 可能还没硬化）。 */
  async function syncReachable() {
    try {
      await syncApi('/rest/system/version', { timeoutMs: 1500 })
      return true
    } catch {
      return false
    }
  }

  let syncChild
  let syncBoot
  let syncEventsBusy = false

  /**
   * 起新实例前把指向同一个 home 的 Syncthing 全清掉。
   * 只认记录里的 pid 不够：旧实例可能已脱离父子关系（上次的 `taskkill /T` 就漏过），
   * 两个同设备 ID 的实例会互抢同一条连接，对端看到的就是设备反复上下线。
   */
  async function killSyncStrays() {
    if (process.platform === 'win32') {
      const script = `Get-CimInstance Win32_Process -Filter "Name='syncthing.exe'" | Where-Object { $_.CommandLine -like '*--home=${syncHomeDir}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
      await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 15000)
      return
    }
    await runCommand('pkill', ['-f', `--home=${syncHomeDir}`], 15000)
  }

  /** 起守护进程：接管上次留下的实例，否则 spawn 一个新的（stdio 落盘，无窗口）。 */
  async function startSyncDaemon() {
    const state = syncLoad()
    if (syncBoot !== undefined) return syncBoot
    // 子进程句柄在、实例已不应答：句柄是死实例留下的，清掉重来，别当成「已跑着」直接返回。
    if (syncChild !== undefined) {
      if (await syncReachable()) {
        syncSetPhase('ready')
        return
      }
      syncChild = undefined
    }
    // 阶段在第一个 await 之前就落到面板上：否则生成配置、清残实例这几十秒里界面只会停在「还没开始启动」。
    syncSetPhase('start', '准备启动')
    syncBoot = (async () => {
      syncLastError = ''
      const exe = await ensureSyncBinary()
      syncSetPhase('init', '生成配置与证书')
      await ensureSyncConfig(exe)
      mkdirSync(syncRootDir, { recursive: true })
      if (state.guiPort !== 0 && await syncReachable()) {
        state.listenPort = syncListenPortOf()
        syncSave()
        syncSetPhase('ready')
        void startSyncEvents()
        return
      }
      syncSetPhase('start', '启动实例')
      // 上次客户端崩掉留下的实例（v2 的 monitor 树）：先整棵清掉，再挑空闲口起新的。
      const stalePid = Number(state.pid ?? 0)
      if (pidAlive(stalePid)) {
        if (process.platform === 'win32') await runCommand('taskkill', ['/PID', String(stalePid), '/T', '/F'], 5000)
        else { try { process.kill(-stalePid) } catch { try { process.kill(stalePid) } catch { /* 已退出 */ } } }
      }
      await killSyncStrays()
      await new Promise((resolve) => setTimeout(resolve, 500))
      state.listenPort = syncListenPortOf()
      state.guiPort = GATEWAY.guiPort
      syncSave()
      const sink = createWriteStream(syncLogName, { flags: 'a' })
      await new Promise((resolve) => { sink.once('open', resolve); sink.once('error', resolve) })
      const child = spawn(exe, [
        'serve',
        `--home=${syncHomeDir}`,
        '--no-browser',
        '--no-console',
        '--no-restart',
        '--no-upgrade',
        '--no-port-probing',
        `--gui-address=127.0.0.1:${state.guiPort}`,
        `--gui-apikey=${state.apiKey}`,
      ], { windowsHide: true, stdio: ['ignore', sink, sink], detached: process.platform !== 'win32' })
      syncChild = child
      state.pid = child.pid ?? 0
      syncSave()
      child.on('exit', (code) => {
        if (syncChild !== child) return
        syncChild = undefined
        hostDiag(`syncthing exit ${String(code)}`)
      })
      const deadline = Date.now() + 20000
      while (Date.now() < deadline && !(await syncReachable())) await new Promise((resolve) => setTimeout(resolve, 400))
      if (!(await syncReachable())) throw new Error(`同步引擎 20 秒内没有就绪（详见同步日志）`)
      syncSetPhase('start', '读取设备 ID')
      await syncHarden()
      const status = await syncApi('/rest/system/status')
      state.deviceId = String(status?.myID ?? '')
      if (state.deviceId === '') throw new Error('同步引擎起来了但没有报出设备 ID')
      syncSave()
      syncSetPhase('ready')
      void startSyncEvents()
      void syncReconcileAll().catch((error) => hostDiag(`sync reconcile: ${String(error?.message ?? error)}`))
    })().finally(() => { syncBoot = undefined })
    return syncBoot
  }

  /**
   * 关掉全局发现/中继/自动升级/统计，并把监听到的口钉死。
   * 绑 `0.0.0.0` 而不是某个网卡地址：局域网直连和网关转发口都能落到这个口上，
   * 也不受「当前渠道的地址还没算出来」影响。
   */
  async function syncHarden() {
    const state = syncLoad()
    await syncApi('/rest/config/options', {
      method: 'PATCH',
      body: JSON.stringify({
        listenAddresses: [`tcp://0.0.0.0:${state.listenPort}`],
        globalAnnounceEnabled: false,
        localAnnounceEnabled: false,
        relaysEnabled: false,
        natEnabled: false,
        urAccepted: -1,
        autoUpgradeIntervalH: 0,
        crashReportingEnabled: false,
      }),
    })
  }

  /** 优雅关闭：先 REST shutdown，等不到退出就整棵进程树杀掉（v2 的 monitor 会留子进程）。 */
  async function stopSyncDaemon() {
    if (syncRecentTimer !== undefined) {
      clearTimeout(syncRecentTimer)
      syncRecentSave()
    }
    const state = syncLoad()
    const child = syncChild
    syncChild = undefined
    if (state.guiPort !== 0) {
      try { await syncApi('/rest/system/shutdown', { method: 'POST', body: '{}', timeoutMs: 3000 }) } catch { /* 已经不在 */ }
    }
    const pid = child?.pid ?? 0
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && pidAlive(pid)) await new Promise((resolve) => setTimeout(resolve, 200))
    if (pidAlive(pid)) {
      if (process.platform === 'win32') await runCommand('taskkill', ['/PID', String(pid), '/T', '/F'], 5000)
      else { try { process.kill(-pid) } catch { try { process.kill(pid) } catch { /* 已退出 */ } } }
    }
  }

  /** 只看目录第一层的条目数：建记录前判断「两边是否都非空」，不必递归。 */
  function syncDirProbe(target) {
    const text = String(target ?? '').trim()
    const rejection = syncPathRejection(text)
    if (rejection !== '') return { error: rejection }
    if (!existsSync(text)) return { path: text, exists: false, entries: 0, empty: true }
    if (!statSync(text).isDirectory()) return { error: '不是目录' }
    const entries = safeReaddir(text).length
    return { path: text, exists: true, entries, empty: entries === 0 }
  }

  /** Folder ID 直接取记录的 uuid：两端必然同名，路径各写各的。 */
  function syncFolderIdOf(record) {
    return `sync-${record.uuid}`
  }

  /** 对端当前的同步身份：deviceId 与同步口都由它的 `hello` 报上来，不靠推算。 */
  async function syncPeerInfo(peer) {
    const response = await fetch(`http://${peer.host}:${peer.port}/remote-peers/hello`, {
      headers: peerHeaders(peer),
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error(`对端 hello ${response.status}`)
    const body = await response.json()
    const info = body?.syncthing
    if (typeof info?.deviceId !== 'string' || info.deviceId === '') throw new Error('对端还没开启远端同步（或同步实例未就绪）')
    // 两端都启用才会真的同步：对端区块没开就先别建 folder，避免这边一直「未连接」。
    if (info.enabled !== true) throw new Error('对端还没在「远程同步」里打开总开关')
    // 端口按约定算，不用对端报；报了也只当作「同步已经跑起来」的证据。
    const syncPort = Number(info.syncPort ?? 0)
    if (syncPort <= 0) throw new Error('对端没报同步口（远程同步可能还没跑起来）')
    return { deviceId: info.deviceId, syncPort }
  }

  /** 已经开过的 Syncthing 转发：键是虚拟地址，避免重复加规则。 */
  const syncForwards = new Set()

  /**
   * 对端 Syncthing 的落点：虚拟地址在本机不可路由，走内核转发口；本地口与对端口都由 vip 末段算出。
   * @param peerEntry - 清单里的节点
   * @returns {Promise<{host: string, port: number}>} 本机可连的 host:port
   */
  async function syncDeviceAddressOf(peerEntry) {
    const vip = peerEntry.gateway?.vip
    if (typeof vip !== 'string' || vip === '') throw new Error('这个网关节点没有虚拟地址，同步连不上')
    const local = syncForwardPortOf(vip)
    const target = syncPortOf(vip)
    const key = vip
    if (!syncForwards.has(key)) {
      if (!(await addForwardRule(local, vip, target))) {
        throw new Error(`到 ${vip}:${target} 的转发口建不起来，详见网关日志`)
      }
      syncForwards.add(key)
    }
    return { host: '127.0.0.1', port: local }
  }

  /** 把对端设备加进信任列表：地址指向它真正的入口（网关节点是转发口），已存在就原地换址。 */
  async function ensureSyncDevice(peer, info) {
    const template = await syncApi('/rest/config/defaults/device')
    const target = await syncDeviceAddressOf(peer)
    const device = {
      ...template,
      deviceID: info.deviceId,
      name: nodeLabelOf(peer),
      addresses: [`tcp://${target.host}:${target.port}`],
      paused: false,
      introducedBy: '',
    }
    const path = `/rest/config/devices/${encodeURIComponent(info.deviceId)}`
    await syncApi(path, { method: 'PUT', body: JSON.stringify(device) })
      .catch(async () => {
        await syncApi('/rest/config/devices', { method: 'POST', body: JSON.stringify(device) })
      })
  }

  /**
   * 建（或刷新）一条 folder：一律 `sendreceive`（真双向，删改都双向传播）。
   * 「本机为准 / 对端为准」只决定启用前清哪边，不改变 folder 类型。冲突副本留 5 份、不要回收站版本。
   */
  async function ensureSyncFolder(record, info) {
    const state = syncLoad()
    const id = syncFolderIdOf(record)
    const template = await syncApi('/rest/config/defaults/folder')
    const folder = {
      ...template,
      id,
      label: `同步 ${basename(record.localPath)}`,
      path: record.localPath,
      type: 'sendreceive',
      devices: [{ deviceID: state.deviceId }, { deviceID: info.deviceId }],
      paused: false,
      versioning: {},
      maxConflicts: 5,
      fsWatcherEnabled: true,
      rescanIntervalS: 3600,
    }
    await syncApi('/rest/config/folders', { method: 'POST', body: JSON.stringify(folder) })
    await syncApi(`/rest/db/ignores?folder=${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({ ignore: record.ignores }),
    })
  }

  async function pauseSyncFolder(id, paused) {
    try {
      await syncApi(`/rest/config/folders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ paused }) })
    } catch { /* 这条 folder 已经不存在 */ }
  }

  /** 一条记录是否该真的同步：两端各自启用 + 本端区块总开关。 */
  function syncRecordActive(record) {
    return record.enabledLocal === true && record.enabledRemote === true && syncLoad().master === true
  }

  /**
   * 首次启用前清一次目标目录：本机为准清对端，对端为准清本机。
   * 「合并」不清；清过的记录写 `primed: true`，以后重启/断线都不会再清。
   * @param record - 同步记录
   * @param peer - 目标节点
   */
  async function syncPrime(record, peer) {
    if (record.mode === 'local') await syncClearPeerDir(peer, record.peerPath)
    if (record.mode === 'remote') syncClearLocalDir(record.localPath)
  }

  /** 清空本机目录：除了 Syncthing 自己的标记，全删（被忽略的文件也一起清）。 */
  function syncClearLocalDir(dir) {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      if (name === '.stfolder' || name === '.stignore') continue
      rmSync(join(dir, name), { recursive: true, force: true })
    }
  }

  /** 清空对端目录：走节点 SSH 执行一段 PowerShell，Windows 与 PowerShell 口径一致。 */
  async function syncClearPeerDir(peer, dir) {
    const path = String(dir ?? '').replace(/\\/gu, '/')
    if (path === '') return
    const sessionId = (await sshConnect({ id: peer.id })).sessionId
    const quoted = path.replace(/'/gu, "''")
    const script = `$p='${quoted}'; Get-ChildItem -LiteralPath $p -Force | Where-Object { $_.Name -ne '.stfolder' -and $_.Name -ne '.stignore' } | Remove-Item -Recurse -Force`
    const result = await sshExec({ sessionId, command: script, timeoutMs: 120000 })
    if (result?.ok !== true) throw new Error(`清空对端目录失败：${result?.stderr || '命令没有返回成功'}`)
  }

  function syncPatchRecord(uuid, patch) {
    const state = syncLoad()
    const record = state.records.find((item) => item.uuid === uuid)
    if (record === undefined) return undefined
    Object.assign(record, patch)
    syncSave()
    return record
  }

  async function syncApplyRecord(record) {
    const peer = peerById(record.peerId)
    const id = syncFolderIdOf(record)
    if (peer === undefined || !syncRecordActive(record)) {
      await pauseSyncFolder(id, true)
      return
    }
    if (!record.primed) {
      await syncPrime(record, peer)
      syncPatchRecord(record.uuid, { primed: true })
    }
    const info = await syncPeerInfo(peer)
    await ensureSyncDevice(peer, info)
    await ensureSyncFolder(record, info)
  }

  async function syncReconcileAll() {
    for (const record of syncLoad().records) {
      await syncApplyRecord(record).catch((error) => hostDiag(`sync apply ${record.uuid}: ${String(error?.message ?? error)}`))
    }
  }

  /** 同步记录里的绝对路径要挡住的系统位置：这是「整机权限」下唯一必须硬拦的地方。 */
  function syncPathRejection(target) {
    const text = String(target ?? '').trim()
    if (text === '' || !isAbsolute(text)) return '需要绝对路径'
    if (process.platform !== 'win32') return ''
    const upper = text.replace(/\\/gu, '/').toUpperCase()
    if (/^[A-Z]:$/u.test(upper)) return '不能是盘根'
    const blocked = ['/WINDOWS', '/PROGRAM FILES', '/PROGRAM FILES (X86)', '/PROGRAMDATA', '/APPDATA', '/LOCALAPPDATA']
    for (const part of blocked) if (upper.includes(part)) return `不能指向系统目录（${part}）`
    return ''
  }

  /** 一条记录的本地形态；`peerPath` 是对端目录，随记录镜像到对端后互换。 */
  function syncNormalizeRecord(input) {
    const localPath = String(input?.localPath ?? '').trim()
    const peerPath = String(input?.peerPath ?? '').trim()
    const rejection = syncPathRejection(localPath) || syncPathRejection(peerPath)
    if (rejection !== '') throw new Error(rejection)
    const uuid = String(input?.uuid ?? '') === '' ? randomUUID() : String(input.uuid)
    return {
      uuid,
      peerId: String(input?.peerId ?? ''),
      localPath,
      peerPath,
      enabledLocal: input?.enabledLocal === true,
      enabledRemote: input?.enabledRemote === true,
      mode: input?.mode === 'local' || input?.mode === 'remote' ? input.mode : 'merge',
      ignores: Array.isArray(input?.ignores) ? input.ignores.map((line) => String(line)) : [...SYNC.ignores],
      primed: input?.primed === true,
      updatedAt: Number(input?.updatedAt ?? Date.now()),
    }
  }

  /** 发给对端时把两端视角互换：我的 local 就是它的 peer，反之亦然，「谁准」也一起换边。 */
  function syncRecordForPeer(record) {
    return {
      uuid: record.uuid,
      peerId: record.peerId,
      localPath: record.peerPath,
      peerPath: record.localPath,
      enabledLocal: record.enabledRemote,
      enabledRemote: record.enabledLocal,
      mode: record.mode === 'local' ? 'remote' : record.mode === 'remote' ? 'local' : 'merge',
      ignores: record.ignores,
      primed: true,
      updatedAt: record.updatedAt,
    }
  }

  /**
   * 总开关只管本机：开了才起实例（下载与启动在后台跑，面板靠轮询看进度），关了先暂停 folder 再收实例。
   * 不发给对端——对端和其他节点之间可能还有自己的同步，本机停一下不该连带停掉别人。
   * 关掉时也不逐条改记录：实例没了记录自然不跑，再开时按记录原样继续。
   * @param {boolean} on - 目标状态
   * @returns {Promise<object>} 新的面板快照
   */
  async function syncSetMaster(on) {
    const state = syncLoad()
    state.master = on === true
    syncSave()
    if (state.master) {
      void startSyncDaemon()
        .then(() => syncReconcileAll())
        .catch((error) => {
          // 失败原因留在面板上：启动是一次性的，卡住不报错时用户只能看到「生成中…」。
          syncLastError = String(error?.message ?? error)
          syncSetPhase('error')
          hostDiag(`sync start: ${syncLastError}`)
        })
    } else {
      await syncReconcileAll()
      await stopSyncDaemon()
      syncLastError = ''
      syncSetPhase('idle')
    }
    return syncStatusOf()
  }

  /** 把这一个节点相关的记录与墓碑推过去（对端离线就攒着，下次上线补发）。 */
  async function syncPushRecords(peer) {
    const state = syncLoad()
    const deleted = Object.entries(state.tombstones)
      .map(([uuid, updatedAt]) => ({ uuid, updatedAt }))
    await peerJson(peer, '/remote-peers/sync/records', {
      fromAddress: syncAddressOf(),
      fromName: hostname(),
      records: state.records.filter((record) => record.peerId === peer.id).map(syncRecordForPeer),
      deleted,
    }, AbortSignal.timeout(15000))
  }

  /** 收到对端镜像过来的记录：按 uuid 以 updatedAt 后写胜，然后就地重放。 */
  async function syncReceiveRecords(payload) {
    const state = syncLoad()
    // 对端只会说「我是 10.126.126.1」这种地址：用地址或机器名反查本机清单里的节点，记录才能落到正确的 peerId 上。
    const fromAddress = String(payload?.fromAddress ?? '')
    const fromName = String(payload?.fromName ?? '')
    const sender = peers.find((item) => (fromAddress !== '' && item.host === fromAddress) || (fromName !== '' && item.name === fromName))
    let touched = false
    for (const incoming of Array.isArray(payload?.records) ? payload.records : []) {
      let record
      try {
        // 对端发来的已经按我的视角换过（它的 local 就是我的 peer），这里直接收下；再换一次会把两端对调回原样。
        record = syncNormalizeRecord(incoming)
        // 清理只由记录发起方做：镜像过来的记录永远算「已清理」。
        record.primed = true
      } catch (error) {
        hostDiag(`sync receive ${String(incoming?.uuid ?? '')}: ${String(error?.message ?? error)}`)
        continue
      }
      if (sender !== undefined) {
        record.peerId = sender.id
      } else {
        // 清单里没这个节点（比如对端刚换了地址）：把它的机器名存下来当显示名，别写成「已移除」。
        record.peerName = fromName !== '' ? fromName : fromAddress
      }
      const existing = state.records.find((item) => item.uuid === record.uuid)
      if (existing !== undefined && existing.updatedAt >= record.updatedAt) continue
      state.records = state.records.filter((item) => item.uuid !== record.uuid)
      state.records.push(record)
      touched = true
      await syncApplyRecord(record).catch((error) => hostDiag(`sync apply ${record.uuid}: ${String(error?.message ?? error)}`))
    }
    for (const gone of Array.isArray(payload?.deleted) ? payload.deleted : []) {
      const uuid = String(gone?.uuid ?? '')
      if (uuid === '') continue
      const existing = state.records.find((record) => record.uuid === uuid)
      state.records = state.records.filter((record) => record.uuid !== uuid)
      if (state.tombstones[uuid] === undefined) { state.tombstones[uuid] = Number(gone?.updatedAt ?? Date.now()); touched = true }
      if (existing !== undefined) await pauseSyncFolder(syncFolderIdOf(existing), true)
    }
    if (touched) syncSave()
    return { records: state.records.length }
  }

  /** 事件长轮询：只留 folder 状态、最近完成的文件与错误，前端读聚合结果。 */
  const syncFolderView = new Map()
  const syncRecentItems = []
  let syncRecentLoaded = false
  let syncRecentTimer

  /** 读回上一次落盘的最近同步；文件不在就从空开始。 */
  function syncRecentLoad() {
    if (syncRecentLoaded) return
    syncRecentLoaded = true
    let list
    try { list = JSON.parse(readFileSync(syncRecentFile, 'utf8')) } catch { return }
    if (Array.isArray(list)) syncRecentItems.push(...list.slice(-SYNC_RECENT_KEEP))
  }

  function syncRecentTrim() {
    if (syncRecentItems.length > SYNC_RECENT_KEEP) syncRecentItems.splice(0, syncRecentItems.length - SYNC_RECENT_KEEP)
  }

  function syncRecentSave() {
    syncRecentTimer = undefined
    try {
      mkdirSync(syncRootDir, { recursive: true })
      writeFileSync(syncRecentFile, `${JSON.stringify(syncRecentItems)}\n`)
    } catch { /* 落盘失败只影响这一栏，同步照旧 */ }
  }

  /** 一条完成的文件：攒半秒再落盘，批量同步时不至于每个文件都写一次盘。 */
  function syncRecentPush(item) {
    syncRecentLoad()
    syncRecentItems.push(item)
    syncRecentTrim()
    if (syncRecentTimer !== undefined) return
    syncRecentTimer = setTimeout(syncRecentSave, 500)
  }

  async function startSyncEvents() {
    if (syncEventsBusy) return
    syncEventsBusy = true
    let since = 0
    try {
      while (syncChild !== undefined) {
        let events
        try {
          events = await syncApi(`/rest/events?since=${since}&timeout=30&events=StateChanged,FolderErrors,ItemFinished,DeviceConnected,DeviceDisconnected`, { timeoutMs: 40000 })
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          continue
        }
        for (const event of Array.isArray(events) ? events : []) {
          since = Math.max(since, Number(event?.id ?? 0))
          const data = event?.data ?? {}
          const folderId = String(data?.folder ?? '')
          if (event.type === 'StateChanged' && folderId !== '') {
            const view = syncFolderView.get(folderId) ?? { id: folderId, state: 'unknown', errors: 0 }
            view.state = String(data?.to ?? view.state)
            view.at = Date.now()
            syncFolderView.set(folderId, view)
          }
          if (event.type === 'FolderErrors' && folderId !== '') {
            const view = syncFolderView.get(folderId) ?? { id: folderId, state: 'error', errors: 0 }
            const errors = Array.isArray(data?.errors) ? data.errors : []
            view.errors = errors.length
            view.lastError = String(errors[0]?.error ?? '')
            syncFolderView.set(folderId, view)
          }
          if (event.type === 'ItemFinished') {
            syncRecentPush({
              folder: folderId,
              path: String(data?.item ?? ''),
              action: String(data?.action ?? ''),
              error: data?.error === null || data?.error === undefined ? '' : String(data.error),
              at: Date.now(),
            })
          }
        }
      }
    } finally {
      syncEventsBusy = false
    }
  }

  /** 给面板与 hello 的一份聚合：身份、块开关、记录、folder 状态、最近事件。 */
  function syncStatusOf() {
    const state = syncLoad()
    syncRecentLoad()
    return {
      version: SYNC.version,
      ready: state.deviceId !== '' && syncChild !== undefined,
      phase: syncPhase,
      phaseDetail: syncPhaseDetail,
      download: { received: syncDownload.received, total: syncDownload.total },
      error: syncLastError,
      deviceId: state.deviceId,
      syncPort: state.listenPort,
      address: syncAddressOf(),
      master: state.master,
      records: state.records,
      folders: [...syncFolderView.values()],
      recent: syncRecentItems,
      ignores: SYNC.ignores,
    }
  }

  /** 每个节点最近一次远端任务的实时状态：会话里那张任务卡按它渲染过程，任务一结束就地显示终稿。 */
  const liveTaskOfPeer = new Map()

  /**
   * 在跑的 SFTP 传输：工具发起后立即返回，传输在本插件进程里后台跑完。
   * 进度按现读的 loaded 现算速度与 ETA，不起定时器、不轮询；
   * 传完标 done 暂留 10 秒，让传完立刻问也能读到最终值，之后自己清掉。
   */
  const activeTransfers = new Map()

  function beginTransfer(entry) {
    const record = { id: randomUUID(), loaded: 0, startedAt: Date.now(), done: false, error: '', result: null, ...entry }
    activeTransfers.set(record.id, record)
    return record
  }

  /** 源 → 目标之间的分块计数：每收一块累加一块，收尾由 pipeline 负责。 */
  async function* countTransferChunks(record, chunks) {
    for await (const chunk of chunks) {
      record.loaded += chunk.byteLength
      yield chunk
    }
  }

  /** 后台跑一条传输：job 返回最终结果字段，错误写进 record.error，不向外抛。 */
  function startTransfer(record, job) {
    void (async () => {
      try {
        record.result = await job()
      } catch (error) {
        record.error = error instanceof Error ? error.message : String(error)
      } finally {
        finishTransfer(record)
      }
    })()
  }

  function finishTransfer(record, error) {
    record.done = true
    record.finishedAt = Date.now()
    if (error instanceof Error) record.error = error.message
    setTimeout(() => activeTransfers.delete(record.id), 10_000).unref?.()
  }

  /** 查询当前传输：速度与 ETA 按平均口径现算，不存进表里。 */
  function transferStatus() {
    const now = Date.now()
    return [...activeTransfers.values()].map((record) => {
      const elapsedMs = (record.finishedAt ?? now) - record.startedAt
      const speed = elapsedMs > 0 ? record.loaded / (elapsedMs / 1000) : 0
      const remaining = Math.max(0, record.total - record.loaded)
      return {
        id: record.id,
        node: record.node,
        action: record.action,
        from: record.from,
        to: record.to,
        loaded: record.loaded,
        total: record.total,
        percent: record.total > 0 ? record.loaded / record.total : 0,
        speedBps: speed,
        elapsedMs,
        etaMs: record.done ? 0 : (speed > 0 ? (remaining / speed) * 1000 : 0),
        done: record.done,
        status: record.done ? (record.error === '' ? 'done' : 'failed') : 'running',
        error: record.error,
        result: record.result,
      }
    })
  }

  const remoteNodeApi = {
    list: () => peers.map((item) => ({
      id: item.id,
      label: nodeLabelOf(item),
      machine: String(item?.name ?? ''),
      note: String(item?.note ?? ''),
      kind: String(item?.kind ?? 'unknown'),
      vip: item?.gateway?.vip ?? '',
    })),
    /** 按节点名 / 备注 / 机器名 / id 定位一个节点，返回与 list 同口径的摘要。 */
    resolve(key) {
      const peer = nodeOf(key)
      return {
        id: peer.id,
        label: nodeLabelOf(peer),
        machine: String(peer?.name ?? ''),
        note: String(peer?.note ?? ''),
        kind: String(peer?.kind ?? 'unknown'),
        vip: peer?.gateway?.vip ?? '',
      }
    },
    /** 探一次对端可达性：复用面板的 hello 探测，不建 SSH 会话。 */
    async ping(key) {
      const peer = nodeOf(key)
      const result = await pingPeer(peer.id)
      return { label: nodeLabelOf(peer), ...result }
    },
    /** 当前在跑的 SFTP 传输进度：插话问进度时现读现算，不轮询。 */
    transferStatus,
    /** 一条命令；`timeoutMs` 缺省 10 秒，和面板的保活命令一致。 */
    async execute(key, command, timeoutMs) {
      const { peer, sessionId } = await nodeSessionOf(key)
      const result = await sshExec({ sessionId, command, timeoutMs })
      return { node: nodeLabelOf(peer), ...result }
    },
    async listDir(key, path) {
      const { peer, sessionId } = await nodeSessionOf(key)
      // 不给路径就列对端的根（虚拟根＝主目录或各工作区的公共父目录），和面板首屏一致。
      const target = path === undefined || String(path).trim() === ''
        ? '/'
        : toolSftpPath(path, await nodeHomeOf(sessionId))
      const result = await sshSftpList({ sessionId, path: target })
      return { node: nodeLabelOf(peer), ...result }
    },
    /** 本机 → 对端。校验通过后后台传，工具立即返回 transferId。 */
    async upload(key, localPath, remotePath) {
      const source = resolve(String(localPath ?? ''))
      if (!existsSync(source)) throw new Error(`本机没有这个文件：${source}`)
      const stats = statSync(source)
      if (stats.isDirectory()) throw new Error('上传只收单个文件；目录请先在远端建好、再逐个传')
      const { peer, sessionId, sftp } = await nodeSftpOf(key)
      const target = toolSftpPath(remotePath, await nodeHomeOf(sessionId))
      const record = beginTransfer({
        node: nodeLabelOf(peer), action: 'upload', from: source, to: target, total: stats.size,
      })
      startTransfer(record, async () => {
        try {
          await pipeline(
            createReadStream(source),
            (chunks) => countTransferChunks(record, chunks),
            sftp.createWriteStream(target),
          )
        } catch (error) {
          // 失败多半是越出权限档或目录不存在：把对端根目录一并报出来，进度卡上看得到。
          const root = await sftpRealPathOf(sftp, '/')
          throw Object.assign(new Error(`上传到 ${target} 失败：${error?.message ?? error}`
            + `。对端默认工作区是 ${root ?? '（拿不到）'}：不写盘符也不写开头斜杠的相对写法（如 x.exe、out/a.exe）会落在它下面；`
            + '写开头斜杠或盘符按绝对路径算，权限档「仅工作区」时必须是它登记的工作区目录。'), {
            code: 'ssh/sftp-upload-failed',
          })
        }
        invalidateSftpDir(sessionId, sftpParentOf(target))
        return { bytes: stats.size, realPath: await sftpRealPathOf(sftp, target) }
      })
      return { transferId: record.id, node: record.node, action: 'upload', from: source, to: target, total: stats.size, status: 'running' }
    },
    /** 对端 → 本机。校验通过后后台传，工具立即返回 transferId。 */
    async download(key, remotePath, localPath) {
      const target = resolve(String(localPath ?? ''))
      const { peer, sessionId, sftp } = await nodeSftpOf(key)
      const source = toolSftpPath(remotePath, await nodeHomeOf(sessionId))
      const stats = await sftpCall(sftp, 'lstat', [source])
      if (isDirMode(stats?.mode)) throw new Error('这是目录，不能当文件下载')
      mkdirSync(dirname(target), { recursive: true })
      const record = beginTransfer({
        node: nodeLabelOf(peer), action: 'download', from: source, to: target, total: Number(stats?.size ?? 0),
      })
      startTransfer(record, async () => {
        await pipeline(
          sftp.createReadStream(source, { highWaterMark: 64 * 1024 }),
          (chunks) => countTransferChunks(record, chunks),
          createWriteStream(target),
        )
        return { bytes: statSync(target).size, realPath: await sftpRealPathOf(sftp, source) }
      })
      return { transferId: record.id, node: record.node, action: 'download', from: source, to: target, total: record.total, status: 'running' }
    },
    async mkdir(key, path) {
      const { peer, sessionId, sftp } = await nodeSftpOf(key)
      const target = toolSftpPath(path, await nodeHomeOf(sessionId))
      await sftpCall(sftp, 'mkdir', [target])
      invalidateSftpDir(sessionId, sftpParentOf(target))
      return { node: nodeLabelOf(peer), path: target, realPath: await sftpRealPathOf(sftp, target), done: true }
    },
    async rename(key, from, to) {
      const { peer, sessionId, sftp } = await nodeSftpOf(key)
      const home = await nodeHomeOf(sessionId)
      const source = toolSftpPath(from, home)
      const target = toolSftpPath(to, home)
      await sftpCall(sftp, 'rename', [source, target])
      invalidateSftpDir(sessionId, sftpParentOf(source))
      invalidateSftpDir(sessionId, sftpParentOf(target))
      return { node: nodeLabelOf(peer), from: source, to: target, realPath: await sftpRealPathOf(sftp, target), done: true }
    },
    async remove(key, path, directory) {
      const { peer, sessionId, sftp } = await nodeSftpOf(key)
      const target = toolSftpPath(path, await nodeHomeOf(sessionId))
      // 先记下真实路径再删：删完 REALPATH 就解不出来了。
      const realPath = await sftpRealPathOf(sftp, target)
      await sftpCall(sftp, directory === true ? 'rmdir' : 'unlink', [target])
      invalidateSftpDir(sessionId, sftpParentOf(target))
      return { node: nodeLabelOf(peer), path: target, realPath, done: true }
    },
    /**
     * 把一件活交给对端自己的 agent，在对端自己的环境里做完再回话。
     * 本端只负责发起、等结果；过程帧另走 SSE，结果里带对端会话与工作目录。
     * @param key - 节点名、机器名或节点 id
     * @param options - `{ prompt, localFiles, sessionId, timeoutMs }`
     */
    async task(key, options) {
      const peer = nodeOf(key)
      if (peerModeOff(peer)) {
        throw new Error(modeOfPeer(peer) === 'gateway' ? '跨域网关未启用，这个节点暂不可访问' : '局域网连接方式未启用，这个节点暂不可访问')
      }
      const localSessionId = String(options?.sessionId ?? '')
      if (localSessionId === '') throw new Error('缺少本端会话 id：remote_task 只能从会话里调用')
      const prompt = String(options?.prompt ?? '').trim()
      if (prompt === '') throw new Error('prompt 不能为空：把要交给对端做的事写清楚')
      const timeoutMs = Math.min(Math.max(Number(options?.timeoutMs ?? 600000) || 600000), 3600000)
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), timeoutMs)
      const startedAt = Date.now()
      const rpId = remoteSessionIdOf(peer.id, localSessionId)
      const known = readPeerSessionId(peer.id, rpId)
      const live = { node: nodeLabelOf(peer), text: '', startedAt, done: false, reason: '' }
      liveTaskOfPeer.set(peer.id, live)
      try {
        const started = await peerJson(peer, '/remote-peers/task', {
          sessionId: rpId,
          ...(known === '' ? {} : { peerSessionId: known }),
          workspaceName: selfWorkspaceLabel(),
          prompt,
          files: taskFilesOf(options?.localFiles),
        }, abort.signal)
        if (typeof started?.error === 'string') throw new Error(started.error)
        const peerSessionId = String(started?.sessionId ?? '')
        if (peerSessionId !== '') writePeerSessionId(peer.id, rpId, peerSessionId)
        const text = await readTaskStream(peer, String(started.taskId ?? ''), abort.signal, (delta) => { live.text += delta })
        live.reason = 'completed'
        return {
          node: nodeLabelOf(peer),
          sessionId: started.sessionId,
          workspace: started.dir,
          files: started.files ?? [],
          text,
          elapsedMs: Date.now() - startedAt,
        }
      } catch (error) {
        live.reason = 'error'
        throw error
      } finally {
        live.done = true
        clearTimeout(timer)
      }
    },
  }

  /** 本端文件 → base64 上送：单文件 32MB 上限，够传压缩包，不至于把内存打爆。 */
  function taskFilesOf(localFiles) {
    const list = Array.isArray(localFiles) ? localFiles : []
    const files = []
    for (const item of list) {
      const source = resolve(String(item ?? ''))
      if (!existsSync(source)) throw new Error(`本机没有这个文件：${source}`)
      const stats = statSync(source)
      if (stats.isDirectory()) throw new Error(`localFiles 只收单个文件：${source}`)
      if (stats.size > 32 * 1024 * 1024) throw new Error(`超过 32MB 的文件请先用 remote_sftp 传到对端：${source}`)
      files.push({ name: basename(source), base64: readFileSync(source).toString('base64') })
    }
    return files
  }

  /**
   * 本端记的「本端会话 → 对端真实会话 id」映射，一个会话一个文件。
   * 放在本端 stateDir 下：这条映射只对本机会话有意义，本机会话没了它就该一起没。
   * @param peerId - 节点 id
   * @param rpId - 由本端 peerId + 本端会话 id 算出的稳定 id
   * @returns 映射文件路径
   */
  function peerSessionFile(peerId, rpId) {
    return join(settings.stateDir, 'sessions', safeDirName(peerId), `${safeDirName(rpId)}.id`)
  }

  /** 读映射；没记过就空串，交给对端按 `rp-` id 现建。 */
  function readPeerSessionId(peerId, rpId) {
    try {
      return readFileSync(peerSessionFile(peerId, rpId), 'utf8').trim()
    } catch { return '' }
  }

  /** 记下对端实际给的会话 id（通常与 `rp-` 相同，被对端改判时才会不同）。 */
  function writePeerSessionId(peerId, rpId, sessionId) {
    const path = peerSessionFile(peerId, rpId)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, sessionId)
  }

  try {
    ctx.provide('remoteNodes', remoteNodeApi)
  } catch (error) {
    mark(`remoteNodes provide throw ${error?.stack ?? error}`)
  }

  // 上次开着远端同步：客户端启动就把实例带起来（先接管残留实例，再补配对），不必等用户点开面板。
  if (syncLoad().master === true) {
    void startSyncDaemon().catch((error) => {
      syncLastError = String(error?.message ?? error)
      syncSetPhase('error')
      hostDiag(`sync boot: ${syncLastError}`)
    })
  }
  // 客户端退出 / 插件热重载：实例跟着停，不留后台进程。
  ctx.effect(() => () => { void stopSyncDaemon() })

  // 普通会话里也放这两枚工具：用户 `@node:[nvidia] 跑 echo hi` 时，当前 agent 自己就能做，
  // 不必显式说「用 subagent 选某个预设」。子 agent 那份由预设里的 `dsh-remote-peers/tools` 另注册。
  try {
    ctx.inject(['tools'], (scope) => {
      registerRemoteTools(scope, remoteNodeApi)
    })
  } catch (error) {
    mark(`remoteNodes tools inject throw ${error?.stack ?? error}`)
  }

  // 每轮组装 prompt 时现读 peers 渲染节点目录：模型认得出 nvidia 是节点，不会当本机显卡查。
  try {
    ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.context({
        name: 'remote-peers:catalog',
        order: 130,
        interpolate: false,
        text: () => renderPeerCatalog(),
      })
    })
  } catch (error) {
    mark(`remoteNodes catalog inject throw ${error?.stack ?? error}`)
  }

  /**
   * 「远程节点操作员」的 Agent Preset：只带这两枚远端工具，本地 bash / fs 一个都不给 ——
   * 子 agent 能动的就只有对端那台机器（否则它会在本机乱跑）。
   */
  try {
    ctx.inject(['agentPresets'], (scope) => {
      const presets = scope.get('agentPresets')
      if (presets === undefined || typeof presets.register !== 'function') {
        mark('agentPresets 服务不可用，跳过远程节点操作员预设')
        return
      }
      void presets.register({
        id: 'remote-node-operator',
        name: '远程节点操作员',
        description: '只带节点 SSH / SFTP 两个工具的远程执行预设',
        order: 200,
        plugins: [
          {
            id: 'persona',
            name: '@deepseek-ai/dsh-persona',
            config: {
              prefix: '你在一台远程节点上干活：命令只用 remote_ssh 执行，文件只用 remote_sftp 传输。'
                + '你访问不到调用方的本机磁盘，也不要假设本地工具可用。'
                + '拿不准对端平台时，先 remote_ssh 跑一条探路命令再看输出。'
                + '任务里出现 `@node:[显示名][节点id]` 时，第一个方括号是节点名、第二个是节点 id，'
                + '作为 node 参数传进来即可；不要整串照抄。',
              complete: true,
              includeRuntimeContext: false,
            },
          },
          { id: 'remote-peers-tools', name: 'dsh-remote-peers/tools' },
        ],
      }).catch((error) => {
        mark(`远程节点操作员预设注册失败 ${error?.stack ?? error}`)
      })
    })
  } catch (error) {
    mark(`agentPresets inject throw ${error?.stack ?? error}`)
  }

  try {
    ctx.effect(() => () => {
      // 插件热重载/卸载时把监听收干净：端口不释放的话下一次 start 会撞车。
      stopSshServer()
    }, 'remote-peers: ssh server')
  } catch (error) {
    mark(`ssh effect throw ${error?.stack ?? error}`)
  }

  sshServer.enabled = readSshEnabled()
  if (sshServer.enabled) {
    void startSshServer().catch((error) => {
      sshServer.error = `节点 SSH 启动失败：${error instanceof Error ? error.message : String(error)}`
      logger.warn('remote-peers: %s', sshServer.error)
    })
  }

  // 打开与下载共用同一份本机副本：对端文件只取一次，落在 `<stateDir>/files/<peerId>/<路径摘要>/<原名>`，
  // 之后「打开」「下载」都只认这份文件是否存在 —— 不再按版本号重复取字节。
  const copyRoot = join(settings.stateDir, 'files')

  /** 一个路径所在的目录（`reveal` 在非 Windows 平台需要目录本身）。 */
  function dirnameOf(path) {
    const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    return index <= 0 ? path : path.slice(0, index)
  }

  /** 本机副本路径：同一对端路径恒定落在同一处（路径摘要做目录，原名做文件名）。 */
  function localCopyPathOf(peerId, source) {
    const digest = createHash('sha1').update(source).digest('hex').slice(0, 12)
    return join(copyRoot, peerId, digest, safeNameOf(source))
  }

  /** 正式文件名出现即代表上次已写完（落盘用 `.part` + rename，不会留下半截正式文件）。 */
  function hasLocalCopy(local) {
    try {
      return existsSync(local) && statSync(local).size > 0
    } catch {
      return false
    }
  }

  /**
   * 保证本机有一份对端文件的完整副本；已有就直接复用，没有才分页取字节。
   * @param peerEntry - 目标他端
   * @param source - 对端绝对路径
   * @param sessionId - 文件作用域（`workspaceFiles/stat|readBytes` 需要）
   * @param signal - 取消信号
   * @param stats - 可选的任务对象，用来实时累加 `loaded/total`（下载进度）
   * @returns `{ path, reused }`
   */
  async function ensureLocalCopy(peerEntry, source, sessionId, signal, stats) {
    const local = localCopyPathOf(peerEntry.id, source)
    if (hasLocalCopy(local)) return { path: local, reused: true }
    const size = await remoteSizeOf(peerEntry, source, sessionId, signal)
    if (stats !== undefined) {
      stats.total = size ?? 0
      stats.localPath = local
    }
    const dir = dirnameOf(local)
    mkdirSync(dir, { recursive: true })
    // 浏览器式的「同位置临时占位文件」：写字节期间叫 `dsh-xxxxxxxx.crdownload`（纯 ASCII、无空格、
    // 无中文、固定小写扩展名），完成那一刻才 rename 成真正的原文件名 —— 改名前不碰任何可能
    // 在中文名/空格/大小写/特殊符号上出问题的路径。
    for (const name of safeReaddir(dir)) {
      if (!name.endsWith('.crdownload')) continue
      try { rmSync(join(dir, name), { force: true }) } catch { /* 上次崩溃留下的临时文件，删不掉就算了 */ }
    }
    const staging = join(dir, `dsh-${randomBytes(4).toString('hex')}.crdownload`)
    try {
      await writeRemoteToDisk(peerEntry, sessionId, source, size, staging, stats ?? { loaded: 0, total: 0 }, signal)
      // 完成才改成真名；目标若已存在（并发/旧副本）先删掉再改名，保证 rename 在同目录内原子。
      if (existsSync(local)) rmSync(local, { force: true })
      renameSync(staging, local)
    } catch (error) {
      try { rmSync(staging, { force: true }) } catch { /* 删不掉就留着，别盖住原始失败 */ }
      throw error
    }
    return { path: local, reused: false }
  }

  /** 读目录名；目录还没建 / 权限不足时返回空数组（调用方只拿它清临时文件）。 */
  function safeReaddir(dir) {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  }

  /**
   * 固定并发跑一批异步任务：批量取大小时用它在 Host 内部并发向阳端 stat，
   * 既不像串行那样把 N 个 RTT 叠起来，也不会一次打出几百个请求。
   */
  async function runPool(items, limit, worker) {
    let cursor = 0
    const lanes = []
    const laneCount = Math.max(1, Math.min(limit, items.length))
    for (let lane = 0; lane < laneCount; lane += 1) {
      lanes.push((async () => {
        while (cursor < items.length) {
          const at = cursor
          cursor += 1
          await worker(items[at], at)
        }
      })())
    }
    await Promise.all(lanes)
  }

  /**
   * 对端文件字节数。首选 `workspaceFiles/stat`：`/api/file` 的读取上限取自贴图的单图字节上限，
   * 超过的多媒体/压缩包直接 413（连 `v` 与 `content-length` 都不给），而 stat 只读元信息，
   * 任何大小都拿得到。没有会话 id（拿不到文件作用域）时再退回读 `/api/file` 的响应头：
   * 有 `v` 取版本串第三段（`<inode>:<…>:<size>:…`），否则用 `content-length`。
   */
  async function remoteSizeOf(peerEntry, source, sessionId, signal) {
    const probe = await remoteProbeOf(peerEntry, source, sessionId, signal)
    return probe.size
  }

  /**
   * 对端这份文件的「大小 / 是否已经不在了」。只有 `workspaceFiles/stat` 或 `/api/file`
   * 明确回 not-found / 404 才判 missing；超时或答不上来一律不下结论（免得误伤可下载的文件）。
   * @returns `{ size?: number, missing?: true }`
   */
  async function remoteProbeOf(peerEntry, source, sessionId, signal) {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const statUrl = upstreamUrl(peerEntry, '/api/workspaceFiles/stat')
      const stat = await fetch(statUrl, {
        method: 'POST',
        headers: { ...peerHeaders(peerEntry), 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: `size-${Math.random().toString(36).slice(2)}`,
          method: 'workspaceFiles/stat',
          payload: { args: { workspaceFileScopeId: sessionId, path: source } },
        }),
        signal,
      })
      if (stat.ok) {
        const body = await stat.json().catch(() => undefined)
        const result = body?.result
        if (String(result?.error?.code ?? '').includes('not-found')) return { missing: true }
        const value = result?.value
        if (result?.ok === true && typeof value?.bytes === 'number' && value.bytes > 0) return { size: value.bytes }
        // stat 成功但没有字节数（0 字节/目录）：交给 /api/file 兜底，别在这里猜。
      }
    }
    const upstream = upstreamUrl(peerEntry, '/api/file')
    upstream.searchParams.set('path', source)
    const response = await fetch(upstream, { headers: peerHeaders(peerEntry), redirect: 'manual', signal })
    await response.body?.cancel().catch(() => {})
    if (response.status === 404) return { missing: true }
    const token = /[?&]v=([^&]+)/u.exec(response.headers.get('location') ?? '')
    if (token !== null) {
      const fields = decodeURIComponent(token[1]).split(':')
      const size = Number(fields[2] ?? Number.NaN)
      if (Number.isFinite(size) && size > 0) return { size }
    }
    const length = Number(response.headers.get('content-length') ?? Number.NaN)
    return Number.isFinite(length) && length > 0 ? { size: length } : {}
  }

  /** 原名做目录里的文件名：去掉 Windows 不允许的字符，保留中文。 */
  function safeNameOf(source) {
    const base = basenameOf(source) || 'file'
    const clean = base.replace(/[\u0000-\u001f<>:"/\\|?*]/gu, '_').trim()
    return clean === '' ? 'file' : clean
  }

  /**
   * Windows 资源管理器要的目标：文件 URI，逗号和等号转义，连续的非 ASCII 转义还原成原字符
   * （照主体 `explorerTarget`：Explorer 对字面路径里的空格/中文/`,` 容易断，URI 更稳）。
   */
  function explorerTargetOf(target) {
    return pathToFileURL(target, { windows: true }).href
      .replace(/(?:%[89A-F][0-9A-F])+/gi, (escaped) => decodeURIComponent(escaped))
      .replaceAll(',', '%2C')
      .replaceAll('=', '%3D')
  }

  /**
   * 交给本机系统：`open` 走文件关联，`reveal` 在资源管理器里定位并选中。
   * `reveal` 必须**显式可见**——`windowsHide` 用的 SW_HIDE 会把 Explorer 的文件夹窗口一起藏起来，
   * 表现就是「点了显示文件位置什么也没发生」（主体源码同样是 `visible`）。
   */
  function launchLocal(target, action) {
    const platform = process.platform
    let program
    let args
    let verbatim = false
    let hide = true
    if (platform === 'win32') {
      if (action === 'reveal') {
        program = 'explorer.exe'
        // `/select,` 与目标分成两个 argv：目标整体是 `file:///` URI，绕开空格与中文。
        args = ['/select,', explorerTargetOf(target)]
        hide = false
      } else {
        // `start` 会按文件关联打开；`""` 是窗口标题占位，缺了它含空格的路径会被当成标题。
        program = process.env.ComSpec ?? 'cmd.exe'
        args = ['/d', '/s', '/c', `start "" "${target}"`]
        verbatim = true
      }
    } else if (platform === 'darwin') {
      program = 'open'
      args = action === 'reveal' ? ['-R', target] : [target]
      hide = action !== 'reveal'
    } else {
      program = 'xdg-open'
      args = [action === 'reveal' ? dirnameOf(target) : target]
      hide = action !== 'reveal'
    }
    const child = spawn(program, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: hide,
      windowsVerbatimArguments: verbatim,
    })
    child.on('error', (error) => logger.warn('remote-peers: 启动本机程序失败 %s', String(error)))
    // Explorer 把请求转交给已在运行的桌面进程后自身以 1 退出，那是成功而不是失败。
    child.on('exit', (code) => {
      if (hide || code === 0 || code === 1) return
      logger.warn('remote-peers: 定位文件失败，explorer 退出码 %s', String(code))
    })
    child.unref()
  }


  /**
   * 把对端的一个文件在本机打开（`zip`/`md`/目录皆同理）。
   * 复用「下载」那条链路：同一份本机副本，已有就直接开，没有则先取（取字节期间卡片会显示进度，可取消）。
   * @param payload - `{ id, path, action?, sessionId? }`；`action: 'reveal'` 只定位不打开
   * @param signal - 请求取消信号
   * @returns `{ path, action, reused?, pending? }`；`pending: true` 表示还在取字节，取完会自动打开
   */
  async function openLocal(payload, signal) {
    const startedAt = Date.now()
    const peerEntry = peerById(typeof payload?.id === 'string' ? payload.id : undefined)
    if (peerEntry === undefined) throw new Error('未找到该节点，请先在列表里登记')
    const source = typeof payload?.path === 'string' ? payload.path : ''
    if (source === '' || source.includes('\0') || !isAbsoluteFsPath(source)) throw new Error('需要绝对文件路径')
    const action = payload?.action === 'reveal' ? 'reveal' : 'open'
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    if (action === 'reveal' && !hasLocalCopy(localCopyPathOf(peerEntry.id, source))) {
      // 定位只对「已经在本机」的副本有意义：没有副本就不该为了定位去下载一份。
      throw new Error('还没有下载这份文件')
    }
    const started = startCopy(peerEntry, source, sessionId, '打开')
    if (started.reused) {
      const before = Date.now()
      launchLocal(started.local, action)
      // 「正在打开…」由前端固定显示 2 秒，Host 只负责把窗口叫起来并立即回执。
      hostDiag(`${action} local ${started.local} (rpc ${Date.now() - startedAt}ms, spawn ${Date.now() - before}ms)`)
      return { path: started.local, action, reused: true }
    }
    // 首次没有副本：请求先返回（别让 RPC 等完 766 MB），字节取完再交给系统打开。
    void started.promise
      .then(() => {
        launchLocal(started.local, action)
        hostDiag(`${action} local after copy ${started.local}`)
      })
      .catch(() => { /* 失败已经进了任务表，前端会弹提示 */ })
    return { path: started.local, action, pending: true }
  }

  // ── 观看：对端桌面的只读画面 ────────────────────────────────────────────
  // 插件 Host 是纯 Node 进程，拿不到 Electron 的采集接口，所以交给 ffmpeg：
  // `gdigrab` 按帧吐 JPEG，这里按 `multipart/x-mixed-replace` 直推浏览器 `<img>`。
  // 观看走 WebRTC：go2rtc 负责信令与 ICE，H.264 原样透传给浏览器，中间不做解码。
  // ffmpeg 是 go2rtc 的 exec 源 —— 有人看才由 go2rtc 拉起，最后一个观看者离开就被它停掉，
  // 插件这边不维护采集进程池，也不缓存帧。
  const SCREEN_PORTS = { api: 1984, rtsp: 8554, webrtc: 8555 }

  /**
   * 内置副本的来源：npmmirror 的 ffmpeg-static 镜像（国内直连，不走 GitHub）。
   * 只在「这台机器 PATH 里没有 ffmpeg」时才下载，落点是 `stateDir/ffmpeg/<版本>/`。
   */
  const SCREEN_FFMPEG = {
    version: 'b6.1.1',
    base: 'https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.1.1',
  }
  /** 内置副本的绝对路径；和网关内核一样按「组件/版本」分目录，换版本不覆盖旧文件。 */
  const screenBuiltinExe = () => join(
    settings.stateDir, 'ffmpeg', SCREEN_FFMPEG.version, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
  )
  /** 本平台对应的静态构建文件名；镜像里没有这个平台就回 `''`（例如 Windows ARM64）。 */
  const screenAssetName = () => ({
    'win32-x64': 'ffmpeg-win32-x64',
    'darwin-x64': 'ffmpeg-darwin-x64',
    'darwin-arm64': 'ffmpeg-darwin-arm64',
    'linux-x64': 'ffmpeg-linux-x64',
    'linux-arm64': 'ffmpeg-linux-arm64',
    'linux-arm': 'ffmpeg-linux-arm',
    'linux-ia32': 'ffmpeg-linux-ia32',
  })[`${process.platform}-${process.arch}`] ?? ''

  /** 跑一次 `<binary> <args>`：既验证能不能执行，也拿到第一行输出。 */
  const screenProbe = (binary, args = ['-version']) => new Promise((resolve) => {
    let output = ''
    let child
    try {
      child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      resolve({ ok: false, version: '' })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退出 */ }
      resolve({ ok: false, version: '' })
    }, 5000)
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ ok: false, version: '' })
    })
    child.stdout?.on('data', (chunk) => { output += String(chunk) })
    child.on('exit', (code) => {
      clearTimeout(timer)
      const line = String(output).split('\n')[0]?.trim() ?? ''
      resolve({ ok: code === 0 && line !== '', version: line })
    })
  })

  /**
   * 采集二进制：**系统 PATH 优先**。PATH 里没有 ffmpeg 才用内置副本
   * （有就先用，没有等用户点「一键安装」）。两处都没有时 `path` 为空。
   */
  let screenResolved = { path: '', source: '' }
  const screenBinary = () => (screenResolved.path === '' ? 'ffmpeg' : screenResolved.path)

  /** 内置副本的下载状态：前端轮询 status 就能看到进度。 */
  let screenInstall = { phase: 'idle', received: 0, total: 0, error: '' }

  /** `-version` 的结果按 60 秒缓一下：前端进「观看」页签时会先问一次。 */
  let screenToolCache = { at: 0, status: null }
  const screenToolStatus = async () => {
    const now = Date.now()
    // 安装进度在缓存里也要是活的：`install` 每次现读，其余探测结果才吃 60 秒的缓存。
    if (screenToolCache.status !== null && now - screenToolCache.at < 60_000) {
      return { ...screenToolCache.status, install: screenInstall, installGo2rtc: go2rtcInstall }
    }
    const platform = process.platform
    const base = { platform, builtin: screenBuiltinExe(), asset: screenAssetName() }
    const status = await (async () => {
      const first = await screenProbe('ffmpeg')
      if (first.ok) {
        screenResolved = { path: 'ffmpeg', source: 'path' }
        return { ...base, available: true, path: 'ffmpeg', version: first.version, source: 'path' }
      }
      const builtin = screenBuiltinExe()
      if (existsSync(builtin)) {
        const second = await screenProbe(builtin)
        if (second.ok) {
          screenResolved = { path: builtin, source: 'builtin' }
          return { ...base, available: true, path: builtin, version: second.version, source: 'builtin' }
        }
      }
      screenResolved = { path: '', source: '' }
      return { ...base, available: false, path: '', version: '', source: 'none' }
    })()
    const withInstall = { ...status, go2rtc: await go2rtcToolStatus(), install: screenInstall, installGo2rtc: go2rtcInstall }
    screenToolCache = { at: now, status: withInstall }
    return withInstall
  }

  /**
   * 一键安装：把平台的静态构建 gz 拉到 `stateDir/ffmpeg/<版本>/`，gunzip 后落成可执行文件。
   * 下载在后台跑（HTTP 立刻回），进度挂在 `screen/status` 上给前端轮询。
   * @returns 当前安装状态
   */
  const screenInstallStart = async () => {
    if (screenInstall.phase === 'downloading') return screenInstall
    const asset = screenAssetName()
    if (asset === '') {
      screenInstall = {
        phase: 'failed', received: 0, total: 0,
        error: `本平台（${process.platform}/${process.arch}）在镜像里没有静态构建，请在 PATH 里自行安装 ffmpeg。`,
      }
      screenToolCache = { at: 0, status: null }
      return screenInstall
    }
    screenInstall = { phase: 'downloading', received: 0, total: 0, error: '' }
    screenToolCache = { at: 0, status: null }
    mark(`screen install start ${asset}`)
    void (async () => {
      try {
        const response = await fetch(`${SCREEN_FFMPEG.base}/${asset}.gz`, { redirect: 'follow' })
        if (!response.ok || response.body === null) throw new Error(`下载失败 HTTP ${response.status}`)
        const total = Number(response.headers.get('content-length') ?? 0)
        if (Number.isFinite(total) && total > 0) screenInstall.total = total
        const chunks = []
        for await (const chunk of Readable.fromWeb(response.body)) {
          chunks.push(Buffer.from(chunk))
          screenInstall.received += chunk.length
        }
        const exe = gunzipSync(Buffer.concat(chunks))
        const target = screenBuiltinExe()
        mkdirSync(dirname(target), { recursive: true })
        const staging = `${target}.tmp`
        writeFileSync(staging, exe, { mode: 0o755 })
        renameSync(staging, target)
        const probe = await screenProbe(target)
        if (!probe.ok) throw new Error('内置副本已下载，但无法运行（可能被策略拦下）')
        screenResolved = { path: target, source: 'builtin' }
        screenInstall = { phase: 'done', received: screenInstall.received, total: screenInstall.total, error: '' }
        mark(`screen install done ${probe.version}`)
      } catch (error) {
        screenInstall = {
          phase: 'failed', received: screenInstall.received, total: screenInstall.total,
          error: String(error?.message ?? error),
        }
        mark(`screen install failed: ${String(error?.message ?? error)}`)
      } finally {
        screenToolCache = { at: 0, status: null }
      }
    })()
    return screenInstall
  }

  /**
   * go2rtc：WebRTC 服务端。单文件二进制，`-c` 直接吃配置字符串，不落文件、不读磁盘配置。
   * 只在本机回环开 api/rtsp；webrtc 开在所有网卡，但只对外宣告一个候选地址。
   */
  const GO2RTC = {
    version: 'v1.10.0',
    base: 'https://github.com/AlexxIT/go2rtc/releases/download',
    /**
     * 下载源按顺序试：两个国内镜像原样代理 release 资产，直连 GitHub 放最后。
     * 对端一般没代理，直连经常拉到一半断掉。
     */
    sources: (asset) => {
      const path = `${GO2RTC.base}/${GO2RTC.version}/${asset}`
      return [`https://ghfast.top/${path}`, `https://gh-proxy.com/${path}`, path]
    },
  }
  /** 各平台的发布包名；镜像里没有的组合回 `''`。 */
  const go2rtcAsset = () => ({
    'win32-x64': 'go2rtc_win64.zip',
    'win32-arm64': 'go2rtc_win_arm64.zip',
    'darwin-x64': 'go2rtc_mac_amd64.zip',
    'darwin-arm64': 'go2rtc_mac_arm64.zip',
    'linux-x64': 'go2rtc_linux_amd64.zip',
    'linux-arm64': 'go2rtc_linux_arm64.zip',
  })[`${process.platform}-${process.arch}`] ?? ''
  const go2rtcBuiltinExe = () => join(
    settings.stateDir, 'go2rtc', GO2RTC.version, process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc',
  )
  let go2rtcResolved = ''
  const go2rtcBinary = () => (go2rtcResolved === '' ? 'go2rtc' : go2rtcResolved)
  let go2rtcInstall = { phase: 'idle', received: 0, total: 0, error: '' }

  /** 从 zip 里取一个条目：只认 stored / deflate 两种，够读发布包。 */
  const unzipEntry = (buf, match) => {
    let end = -1
    for (let at = buf.length - 22; at >= 0; at--) {
      if (buf.readUInt32LE(at) === 0x06054b50) { end = at; break }
    }
    if (end === -1) throw new Error('zip 结构不完整')
    let pos = buf.readUInt32LE(end + 16)
    for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
      if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('zip 目录损坏')
      const method = buf.readUInt16LE(pos + 10)
      const compressed = buf.readUInt32LE(pos + 20)
      const nameLen = buf.readUInt16LE(pos + 28)
      const extraLen = buf.readUInt16LE(pos + 30)
      const commentLen = buf.readUInt16LE(pos + 32)
      const localAt = buf.readUInt32LE(pos + 42)
      const name = buf.toString('latin1', pos + 46, pos + 46 + nameLen)
      if (match(name)) {
        const dataAt = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28)
        const raw = buf.subarray(dataAt, dataAt + compressed)
        return method === 0 ? Buffer.from(raw) : inflateRawSync(raw)
      }
      pos += 46 + nameLen + extraLen + commentLen
    }
    throw new Error('zip 里没有可执行文件')
  }

  /** go2rtc 是否可用：PATH 优先，其次内置副本。`-v` 打一行版本。 */
  const go2rtcToolStatus = async () => {
    if (go2rtcResolved !== '') return { available: true, path: go2rtcResolved, version: '' }
    const first = await screenProbe('go2rtc', ['-v'])
    if (first.ok) {
      go2rtcResolved = 'go2rtc'
      return { available: true, path: 'go2rtc', version: first.version }
    }
    const builtin = go2rtcBuiltinExe()
    if (existsSync(builtin)) {
      const second = await screenProbe(builtin, ['-v'])
      if (second.ok) {
        go2rtcResolved = builtin
        return { available: true, path: builtin, version: second.version }
      }
    }
    return { available: false, path: '', version: '', asset: go2rtcAsset() }
  }

  /** 拉一个发布包到内存：进度写进安装状态，前端 1 秒一轮读得到。 */
  const go2rtcDownload = async (url) => {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180_000) })
    if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(total) && total > 0) go2rtcInstall.total = total
    const chunks = []
    for await (const chunk of Readable.fromWeb(response.body)) {
      chunks.push(Buffer.from(chunk))
      go2rtcInstall.received += chunk.length
    }
    if (chunks.length === 0) throw new Error('响应是空的')
    return Buffer.concat(chunks)
  }

  /** 一键安装 go2rtc：下 zip、取里面的可执行文件，落 `stateDir/go2rtc/<版本>/`。 */
  const go2rtcInstallStart = async () => {
    if (go2rtcInstall.phase === 'downloading') return go2rtcInstall
    const asset = go2rtcAsset()
    if (asset === '') {
      go2rtcInstall = {
        phase: 'failed', received: 0, total: 0,
        error: `本平台（${process.platform}/${process.arch}）没有 go2rtc 发布包。`,
      }
      return go2rtcInstall
    }
    go2rtcInstall = { phase: 'downloading', received: 0, total: 0, error: '' }
    screenToolCache = { at: 0, status: null }
    mark(`go2rtc install start ${asset}`)
    void (async () => {
      try {
        let zip = null
        let failure = ''
        for (const source of GO2RTC.sources(asset)) {
          try {
            zip = await go2rtcDownload(source)
            break
          } catch (error) {
            failure = String(error?.message ?? error)
            go2rtcInstall.received = 0
            go2rtcInstall.total = 0
            mark(`go2rtc source miss ${source}: ${failure}`)
          }
        }
        if (zip === null) throw new Error(failure)
        // 包里只有一个 `go2rtc_<平台>_<架构>.exe`（Linux/macOS 无扩展名），按扩展名挑。
        const exe = unzipEntry(zip, (name) => /go2rtc/iu.test(name)
          && (process.platform === 'win32' ? /\.exe$/iu.test(name) : !name.includes('.')))
        const target = go2rtcBuiltinExe()
        mkdirSync(dirname(target), { recursive: true })
        const staging = `${target}.tmp`
        writeFileSync(staging, exe, { mode: 0o755 })
        renameSync(staging, target)
        const probe = await screenProbe(target, ['-v'])
        if (!probe.ok) throw new Error('go2rtc 已下载，但无法运行（可能被策略拦下）')
        go2rtcResolved = target
        go2rtcInstall = { phase: 'done', received: go2rtcInstall.received, total: go2rtcInstall.total, error: '' }
        mark(`go2rtc install done ${probe.version}`)
      } catch (error) {
        go2rtcInstall = {
          phase: 'failed', received: go2rtcInstall.received, total: go2rtcInstall.total,
          error: String(error?.message ?? error),
        }
        mark(`go2rtc install failed: ${String(error?.message ?? error)}`)
      } finally {
        screenToolCache = { at: 0, status: null }
      }
    })()
    return go2rtcInstall
  }

  const ipToInt = (ip) => {
    const parts = String(ip).split('.')
    if (parts.length !== 4) return null
    let value = 0
    for (const part of parts) {
      const octet = Number(part)
      if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null
      value = value * 256 + octet
    }
    return value
  }

  /** 访问方要连回来的本机地址：网关内核以 `--no-tun` 跑，网卡上没有这张地址，所以对外一律报虚拟地址。 */
  const localIpFor = () => (gateway.vip === '' ? '127.0.0.1' : gateway.vip)

  const portOpen = (port) => new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(true) })
    socket.on('error', () => resolve(false))
    socket.setTimeout(500, () => { socket.destroy(); resolve(false) })
  })

  /** Windows 上先试 ddagrab（GPU 直采），被别的程序占着就退 gdigrab。结果进程内缓存。 */
  let screenGrab = ''
  const detectGrab = async () => {
    if (process.platform !== 'win32') return 'native'
    if (screenGrab !== '') return screenGrab
    const ok = await new Promise((resolve) => {
      const child = spawn(screenBinary(), ['-hide_banner', '-f', 'lavfi', '-i', 'ddagrab=0:framerate=5', '-t', '0.4', '-f', 'null', '-'], { windowsHide: true, stdio: 'ignore' })
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已退出 */ }
        resolve(false)
      }, 5000)
      child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0) })
      child.on('error', () => { clearTimeout(timer); resolve(false) })
    })
    screenGrab = ok ? 'ddagrab' : 'gdigrab'
    mark(`screen grab ${screenGrab}`)
    return screenGrab
  }

  /**
   * go2rtc 的 exec 源：25fps、原生分辨率、CRF 封顶码率。
   * `{output}` 由 go2rtc 替换成它自己的 RTSP 输入地址 —— 采集进程的起停归它管。
   */
  const screenExec = async () => {
    const ffmpeg = `"${screenBinary()}"`
    const head = ['-hide_banner', '-loglevel', 'error', '-nostdin']
    const enc = [
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high', '-level', '4.0',
      '-bf', '0', '-g', '15', '-keyint_min', '15', '-pix_fmt', 'yuv420p', '-crf', '20', '-maxrate', '8M', '-bufsize', '4M',
      '-x264-params', 'repeat-headers=1',
    ]
    const tail = ['-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1', '-rtsp_transport', 'tcp', '-f', 'rtsp', '{output}']
    // 观看端屏幕尺寸为上限：框宽高对齐偶数满足 yuv420p；force decrease 等比缩小、不裁不放大。
    const capped = screenLimits.vw > 0 && screenLimits.vh > 0
    const evenW = capped ? Math.floor(screenLimits.vw / 2) * 2 : 0
    const evenH = capped ? Math.floor(screenLimits.vh / 2) * 2 : 0
    const scalePart = capped
      ? `scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease:force_divisible_by=2:eval=frame`
      : ''
    const join = (parts) => `exec:${[ffmpeg, ...head, ...parts, ...enc, ...tail].join(' ')}`
    if (process.platform === 'win32') {
      const grab = await detectGrab()
      const ddagrabVf = scalePart === '' ? 'hwdownload,format=bgra' : `hwdownload,format=bgra,${scalePart}`
      const gdigrabParts = scalePart === ''
        ? ['-f', 'gdigrab', '-framerate', '25', '-draw_mouse', '1', '-i', 'desktop']
        : ['-f', 'gdigrab', '-framerate', '25', '-draw_mouse', '1', '-i', 'desktop', '-vf', scalePart]
      return join(grab === 'ddagrab'
        ? ['-f', 'lavfi', '-i', 'ddagrab=0:framerate=25:draw_mouse=1', '-vf', ddagrabVf]
        : gdigrabParts)
    }
    if (process.platform === 'darwin') {
      return join(['-f', 'avfoundation', '-framerate', '25', '-i', '1:none'])
    }
    return join(['-f', 'x11grab', '-framerate', '25', '-i', String(process.env.DISPLAY ?? ':0.0')])
  }

  let go2rtcProc = null
  let screenCandidate = ''
  /** 观看端整块屏幕物理像素上限；编码取 min(对端桌面, 观看端)，只降不升。源起后固化。 */
  const screenLimits = { vw: 0, vh: 0 }
  /** 确保 go2rtc 在跑，且对外宣告的候选就是本机虚拟地址。 */
  const screenEnsure = async () => {
    const candidate = localIpFor()
    if (go2rtcProc !== null && candidate === screenCandidate) return
    if (go2rtcProc !== null) {
      try { go2rtcProc.kill() } catch { /* 已退出 */ }
      go2rtcProc = null
    }
    // `-c` 吃的是 JSON（合法 YAML 的超集）：写成一行传参，避免多行 YAML 被折成一行后解析失败。
    const config = JSON.stringify({
      api: { listen: `127.0.0.1:${SCREEN_PORTS.api}` },
      rtsp: { listen: `127.0.0.1:${SCREEN_PORTS.rtsp}` },
      webrtc: { listen: `:${SCREEN_PORTS.webrtc}`, candidates: [`${candidate}:${SCREEN_PORTS.webrtc}`] },
      streams: { screen: await screenExec() },
    })
    const child = spawn(go2rtcBinary(), ['-c', config], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
    go2rtcProc = child
    screenCandidate = candidate
    child.on('exit', () => { if (go2rtcProc === child) go2rtcProc = null })
    // 端口起来再回：前端拿到 info 就发 offer，这里慢半拍它要白等一轮。
    for (let i = 0; i < 40; i++) {
      if (await portOpen(SCREEN_PORTS.api)) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('go2rtc 没有在 4 秒内起来')
  }

  const screenToolMissing = (status) => [
    status.available === false ? 'ffmpeg' : '',
    status.go2rtc?.available === false ? 'go2rtc' : '',
  ].filter((item) => item !== '')

  /** 观看入口：告诉前端「可以发 offer 了」，并保证 go2rtc 已按当前来源地址就绪。 */
  const screenInfo = async (req, res) => {
    // 记录观看端整块屏幕物理像素作为编码上限；多个观看端取最小，源起之后固化不再变。
    const infoUrl = new URL(req.url ?? '/', 'http://lan-peer.internal')
    const vw = Number(infoUrl.searchParams.get('vw'))
    const vh = Number(infoUrl.searchParams.get('vh'))
    if (Number.isInteger(vw) && vw > 0 && vw <= 7680 && Number.isInteger(vh) && vh > 0 && vh <= 4320) {
      screenLimits.vw = screenLimits.vw === 0 ? vw : Math.min(screenLimits.vw, vw)
      screenLimits.vh = screenLimits.vh === 0 ? vh : Math.min(screenLimits.vh, vh)
    }
    const status = await screenToolStatus()
    const missing = screenToolMissing(status)
    if (missing.length > 0) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/screen-error', code: 'screen/tool', message: `对端缺少 ${missing.join(' / ')}` }))
      return
    }
    try {
      await screenEnsure()
    } catch (error) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/screen-error', code: 'screen/webrtc', message: String(error?.message ?? error) }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ type: 'remote-peers/screen-info', ok: true, candidate: screenCandidate }))
  }

  const readBody = async (req) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    return Buffer.concat(chunks)
  }

  /** SDP 交换走网关转发（令牌不出对端），媒体本身是浏览器直连对端的 UDP。 */
  const screenWebrtc = async (req, res) => {
    const sdp = await readBody(req)
    const upstream = await fetch(`http://127.0.0.1:${SCREEN_PORTS.api}/api/webrtc?src=screen`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: sdp,
    })
    const answer = await upstream.text()
    res.writeHead(upstream.ok ? 200 : 502, { 'content-type': 'application/sdp', 'cache-control': 'no-store' })
    res.end(answer)
  }

  // 插件卸载时把 go2rtc 一起收掉（它自己会带走按需拉起的 ffmpeg）。
  try {
    ctx.effect(() => () => {
      if (go2rtcProc !== null) { try { go2rtcProc.kill() } catch { /* 已退出 */ } }
      go2rtcProc = null
    }, 'remote-peers: screen webrtc')
  } catch (error) {
    mark(`screen effect throw ${error?.stack ?? error}`)
  }

  /** 流式下行：把 `endpoint`（带 payload）开成 Remote 流，按 SSE 逐帧推给对端。 */
  async function streamOut(req, res, url) {
    const endpoint = url.searchParams.get('endpoint') ?? ''
    // 既接受 `namespace/method`，也接受 Gateway 自有端点（`$events` 这类单段名字）。
    if (!/^(\$?[A-Za-z0-9_-]+|[A-Za-z0-9_-]+\/[A-Za-z0-9_$.-]+)$/.test(endpoint)) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('invalid endpoint')
      req.destroy()
      return
    }
    let payload
    try {
      payload = JSON.parse(url.searchParams.get('payload') ?? '{"args":{}}')
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('invalid payload')
      req.destroy()
      return
    }

    const abort = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) abort.abort()
    })
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    // 先发一个注释帧，让对端立刻知道通道已建立。
    res.write(': remote-peers stream open\n\n')

    try {
      const items = await wireStream.open(endpoint, payload, EMPTY_UPLINK, peer, abort.signal)
      for await (const item of items) {
        if (abort.signal.aborted) break
        res.write(`data: ${JSON.stringify(item)}\n\n`)
      }
      if (!abort.signal.aborted) {
        res.write('event: end\ndata: {}\n\n')
      }
    } catch (error) {
      const failure = wireStream.failure(error)
      if (!abort.signal.aborted) {
        res.write(`event: error\ndata: ${JSON.stringify({ code: failure.code, message: failure.message })}\n\n`)
      }
    } finally {
      res.end()
    }
  }

  // 浏览器面：`/api/remote-peers/stream` 把本机面板的 EventSource 转发到对端的同名通道。
  // 浏览器始终只与本机通信，令牌留在 Host 侧。
  /**
   * 一次性调用转发（非流式）：给大页返回留一条不经浏览器 RPC 通道的出口，
   * 避免历史分页被通道体积上限截断。`payload` 与 RPC 的 `proxy` 同形。
   */
  const callRoute = {
    path: '/api/remote-peers/call',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const payload = url.searchParams.get('payload')
      if (payload === null) return new Response('missing payload', { status: 400 })
      let parsed
      try {
        parsed = JSON.parse(payload)
      } catch {
        return new Response('bad payload', { status: 400 })
      }
      const result = await forward(parsed, request.signal)
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    },
  }
  const streamRoute = peerPassRoute('/api/remote-peers/stream', '/remote-peers/stream',
    (url) => {
      const endpoint = url.searchParams.get('endpoint')
      const payload = url.searchParams.get('payload')
      if (endpoint === null || payload === null) return 'missing endpoint or payload'
      return { endpoint, payload }
    },
    () => ({ 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' }))
  // 观看入口：先让对端把 go2rtc 按「访问方这条路」的地址拉起来，拿到 200 才发 offer。
  const screenInfoRoute = peerPassRoute('/api/remote-peers/screenInfo', '/remote-peers/screen/info',
    (url) => {
      const id = url.searchParams.get('id')
      if (id === null || id === '') return 'missing id'
      const params = { id }
      const vw = Number(url.searchParams.get('vw'))
      const vh = Number(url.searchParams.get('vh'))
      if (Number.isInteger(vw) && vw > 0 && vw <= 7680) params.vw = vw
      if (Number.isInteger(vh) && vh > 0 && vh <= 4320) params.vh = vh
      return params
    },
    (response) => ({
      'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }))
  // 观看 offer 里的候选地址：Chromium 会抹成本机 `.local` 名，对端解析不了就不会主动发包，
  // 换回真实网卡地址后对端才打得进来，回程由 ICE 的反身候选自己学。
  const rewriteOfferCandidates = (sdp) => {
    const addresses = localCandidateAddresses()
    if (addresses.length === 0) return sdp
    return sdp.split(/\r\n/u).flatMap((line) => {
      if (!line.startsWith('a=candidate:')) return [line]
      const parts = line.split(' ')
      if (parts.length < 6 || !/\.local$/iu.test(parts[4])) return [line]
      return addresses.map((address) => {
        const copy = [...parts]
        copy[4] = address
        return copy.join(' ')
      })
    }).join('\r\n')
  }
  // SDP 交换：POST 原样转给对端网关，再由它交给本机回环上的 go2rtc。
  const screenWebrtcRoute = {
    path: '/api/remote-peers/webrtc',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      const upstream = upstreamUrl(peerEntry, '/remote-peers/webrtc')
      const offer = await request.text()
      const rewritten = rewriteOfferCandidates(offer)
      const response = await fetch(upstream, {
        method: 'POST',
        headers: { ...peerHeaders(peerEntry), 'content-type': 'application/sdp' },
        body: rewritten,
        signal: request.signal,
      })
      if (!response.ok) return new Response(`upstream ${response.status}`, { status: 502 })
      return new Response(response.body, {
        status: 200,
        headers: { 'content-type': 'application/sdp', 'cache-control': 'no-store' },
      })
    },
  }
  // 观看前置检查：先问对端「组件齐不齐」，不齐时前端只说「对端没开远程观看」，装组件由对端自己去做。
  const screenStatusRoute = peerPassRoute('/api/remote-peers/screenStatus', '/remote-peers/screen/status',
    (url) => {
      const id = url.searchParams.get('id')
      if (id === null || id === '') return 'missing id'
      return {}
    },
    (response) => ({
      'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }))
  // 本机自己的观看组件：这台机器是「被看」的那一方，装好的东西只由它自己用。
  // 浏览器只与本机通信，不带 `?id=` —— 带 id 的那条是「看别人」，走网关到对端。
  const screenLocalRoute = {
    path: '/api/remote-peers/screenLocal',
    methods: ['GET'],
    // 必须声明：网关按这条决定怎么读请求体，缺了会把无体 GET 当成流式带体请求，直接 500。
    requestBody: 'buffered',
    fetch: async () => new Response(JSON.stringify({
      type: 'remote-peers/screen-local',
      ...(await screenToolStatus()),
    }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    }),
  }
  // 本机补装：`kind=go2rtc` 装 WebRTC 服务端，缺省装 ffmpeg。装进本机 stateDir 的版本目录。
  const screenLocalInstallRoute = {
    path: '/api/remote-peers/screenLocalInstall',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const kind = new URL(request.url).searchParams.get('kind')
      const install = kind === 'go2rtc' ? await go2rtcInstallStart() : await screenInstallStart()
      return new Response(JSON.stringify({ type: 'remote-peers/screen-install', ...install }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    },
  }
  // 会话导出：把对端的 `GET /api/session.export` 原样转成本机的一条下载路由，
  // 浏览器只与本机通信，对端令牌不出 Host。

/** 他端按 id 查找：清单是唯一的权威来源。 */
function peerById(id) {
  return peers.find((item) => item.id === id)
}

/**
 * 从 typert 的 multipart 回包里取出第一个二进制片段（`bytes-0` 就是 PDF 本身）。
 * @param buffer - 整包字节
 * @param boundary - `content-type` 里的 boundary（已去引号）
 * @returns 片段字节；找不到分隔记号时返回 `undefined`
 */
function extractMultipartPart(buffer, boundary) {
  const bytes = new Uint8Array(buffer)
  const text = Buffer.from(bytes).toString('latin1')
  const headEnd = text.indexOf('\r\n\r\n')
  if (headEnd === -1) return undefined
  const start = headEnd + 4
  const tail = `\r\n--${boundary}`
  const end = text.indexOf(tail, start)
  if (end === -1) return undefined
  return bytes.slice(start, end)
}

/** 他端同一 API 的绝对地址（`path` 以 `/api` 开头）。 */
function upstreamUrl(peerEntry, path) {
  return new URL(`http://${peerEntry.host}:${peerEntry.port}${path}`)
}

/** 报给对端的本机 IPv4：跳过回环、内部与链路本地，其余都当候选。 */
function localCandidateAddresses() {
  const addresses = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (entry.address.startsWith('169.254.')) continue
      if (!addresses.includes(entry.address)) addresses.push(entry.address)
    }
  }
  return addresses
}

/** 转发用的请求头：口令只留在 Host 进程内，不下发给浏览器。 */
function peerHeaders(peerEntry) {
  // 口令由网络密钥派生，所有节点同一把；记录里的 token 字段已废弃。
  return activePeerKey === '' ? {} : { [TOKEN_HEADER]: activePeerKey }
}

/** 对端插件自己的 JSON 端点（`/remote-peers/...`），令牌与 hello 同源。 */
/** 对端插件自己的 `GET` 端点：只带令牌，不推数据。 */
async function peerGet(peerEntry, path, signal) {
  const response = await fetch(`http://${peerEntry.host}:${peerEntry.port}${path}`, {
    method: 'GET',
    headers: peerHeaders(peerEntry),
    signal,
  })
  if (response.status === 401) throw new Error('对端没认出本机：确认两台机器都在同一个网里')
  const text = await response.text()
  if (!response.ok) throw new Error(`对端返回 ${response.status}${text === '' ? '' : `：${text.slice(0, 200)}`}`)
  return text === '' ? null : JSON.parse(text)
}

async function peerJson(peerEntry, path, body, signal) {
  const response = await fetch(`http://${peerEntry.host}:${peerEntry.port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', ...peerHeaders(peerEntry) },
    body: JSON.stringify(body ?? {}),
    signal,
  })
  if (response.status === 401) throw new Error('对端没认出本机：确认两台机器都在同一个网里')
  const text = await response.text()
  if (!response.ok) throw new Error(`对端返回 ${response.status}${text === '' ? '' : `：${text.slice(0, 200)}`}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`对端响应不是 JSON：${text.slice(0, 200)}`)
  }
}

/** 对端会话 id：本端 peerId 与本端会话 id 的稳定摘要，同一本端会话永远命中对端同一会话。 */
function remoteSessionIdOf(peerId, sessionId) {
  return `rp-${createHash('sha256').update(`${peerId}|${sessionId}`).digest('hex').slice(0, 16)}`
}

/** 消费对端任务的 SSE：文本增量拼成终稿，`end` 或 `error` 收手；每来一段文本调一次 `onText`。 */
async function readTaskStream(peerEntry, taskId, signal, onText) {
  const url = `http://${peerEntry.host}:${peerEntry.port}/remote-peers/task/stream?taskId=${encodeURIComponent(taskId)}`
  const response = await fetch(url, { headers: { ...peerHeaders(peerEntry), accept: 'text/event-stream' }, signal })
  if (!response.ok) throw new Error(`对端返回 ${response.status}`)
  if (response.body === null) throw new Error('对端没有回流')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  while (true) {
    const chunk = await reader.read()
    if (chunk.done === true) break
    buffer += decoder.decode(chunk.value, { stream: true })
    let at = buffer.indexOf('\n\n')
    while (at !== -1) {
      const block = buffer.slice(0, at)
      buffer = buffer.slice(at + 2)
      for (const line of block.split('\n')) {
        if (!line.startsWith('data: ')) continue
        let frame
        try { frame = JSON.parse(line.slice(6)) } catch { continue }
        if (frame.t === 'text') {
          text += frame.d
          onText?.(frame.d)
        }
        if (frame.t === 'error') throw new Error(`对端任务失败：${frame.message}`)
        if (frame.t === 'end') {
          await reader.cancel().catch(() => { /* 已经结束，取消失败不影响终稿 */ })
          return text
        }
      }
      at = buffer.indexOf('\n\n')
    }
  }
  return text
}

/**
 * 对端 `GET <upstreamPath>?…` 的直通路由：查 peer → 组查询串 → 带令牌转发 → 回写指定响应头。
 * `paramsOf(url)` 返回要转发的查询参数，或返回一段文案表示参数不合法（回 400）。
 * 404/400/502 的口径与原各条路由一致。
 * @param path - 本机暴露的路由路径
 * @param upstreamPath - 对端路径（`/api/…`）
 * @param paramsOf - `(url) => Record<string,string> | string`
 * @param headersOf - `(response, params) => Record<string,string>`，写回浏览器的响应头
 * @returns 路由定义
 */
function peerPassRoute(path, upstreamPath, paramsOf, headersOf) {
  return {
    path,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      const params = paramsOf(url)
      if (typeof params === 'string') return new Response(params, { status: 400 })
      const upstream = upstreamUrl(peerEntry, upstreamPath)
      for (const [name, value] of Object.entries(params)) upstream.searchParams.set(name, value)
      const response = await fetch(upstream, { headers: peerHeaders(peerEntry), signal: request.signal })
      if (!response.ok) return new Response(`upstream ${response.status}`, { status: 502 })
      return new Response(response.body, { status: 200, headers: headersOf(response, params) })
    },
  }
}

  const exportRoute = peerPassRoute('/api/remote-peers/export', '/api/session.export',
    (url) => {
      const sessionId = url.searchParams.get('sessionId')
      if (sessionId === null || sessionId === '') return 'missing sessionId'
      return { sessionId, includeDescendants: url.searchParams.get('includeDescendants') ?? 'true' }
    },
    (response, params) => ({
      'content-type': response.headers.get('content-type') ?? 'application/zip',
      'content-disposition': response.headers.get('content-disposition')
        ?? `attachment; filename="dsh-session-${params.sessionId}.zip"`,
      'cache-control': 'no-store',
    }))

  // 复制会话为 Markdown：把对端的 `GET /api/session.markdown` 转成本机一条路由，
  // 对端 Host 自己按会话日志生成 Markdown（原生同一实现），令牌不出 Host。
  const markdownRoute = peerPassRoute('/api/remote-peers/markdown', '/api/session.markdown',
    (url) => {
      const sessionId = url.searchParams.get('sessionId')
      if (sessionId === null || sessionId === '') return 'missing sessionId'
      return { sessionId }
    },
    (response) => ({
      'content-type': response.headers.get('content-type') ?? 'text/markdown; charset=utf-8',
      'cache-control': 'no-store',
    }))

  // 预览 / 下载：把对端的 `GET|HEAD /api/file?path=` 转成本机一条路由。
  // 对端在缺 `v` 时 302 到带版本号的 URL；这里把重定向改写成指回本路由（保留 id），
  // 版本号因此进入浏览器地址，带 `v` 的响应沿用对端的 immutable 缓存语义。
  const FILE_PASS_HEADERS = [
    'content-type', 'content-length', 'cache-control',
    'x-content-type-options', 'content-security-policy',
  ]
  const fileRoute = {
    path: '/api/remote-peers/file',
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      const path = url.searchParams.get('path')
      if (path === null || path === '' || path.includes('\0') || !isAbsoluteFsPath(path)) {
        return new Response('absolute path required', { status: 400 })
      }
      const version = url.searchParams.get('v')
      const upstream = upstreamUrl(peerEntry, `/api/file`)
      upstream.searchParams.set('path', path)
      if (version !== null) upstream.searchParams.set('v', version)
      const response = await fetch(upstream, {
        method: request.method,
        headers: peerHeaders(peerEntry),
        redirect: 'manual',
        signal: request.signal,
      })
      if (response.status >= 300 && response.status < 400) {
        const params = new URLSearchParams()
        params.set('id', peerEntry.id)
        params.set('path', path)
        const nextVersion = /[?&]v=([^&]+)/u.exec(response.headers.get('location') ?? '')
        if (nextVersion !== null) params.set('v', decodeURIComponent(nextVersion[1]))
        // 刷新用的 nonce 必须跟着重定向走，否则最终 URL 与上一次完全相同，会被 immutable 缓存命中。
        const nonce = url.searchParams.get('_r')
        if (nonce !== null) params.set('_r', nonce)
        return new Response(null, {
          status: 302,
          headers: { location: `?${params.toString()}`, 'cache-control': 'private, no-store' },
        })
      }
      if (!response.ok) return new Response(`upstream ${response.status}`, { status: 502 })
      const headers = new Headers()
      for (const name of FILE_PASS_HEADERS) {
        const value = response.headers.get(name)
        if (value !== null) headers.set(name, value)
      }
      if (url.searchParams.get('download') === '1') {
        const name = basenameOf(path)
        headers.set('content-disposition',
          `attachment; filename="${name.replace(/"/gu, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
        headers.set('cache-control', 'private, no-store')
      }
      const body = request.method === 'HEAD' ? null : response.body
      return new Response(body, { status: 200, headers })
    },
  }

  // 大文件下载：`/api/file` 的读取上限取自「单图字节上限」，超大交付件直接 413，
  // 所以这里改走对端的 `workspaceFiles/readBytes` 分页（对端上限 2 MiB 一页），
  // 本机把各页拼成一条 `content-length` 已知的流：浏览器因此能显示原生进度，
  // 也不再受 `/api/file` 的字节上限约束。对端拿不到总长时退回 `/api/file` 一条流。
  const DOWNLOAD_CHUNK = 2 * 1024 * 1024
  /**
   * 落盘的下载任务：`<peerId>|<对端绝对路径>` → `{ phase, loaded, total, localPath, … }`。
   * 字节由 Host 自己写盘（渲染器只发一次 `download/save`），所以页面/插件重载后
   * 前端凭 `download/status` 就能把进度「长回来」，取消也由 Host 的 abort 直接生效。
   */
  const liveTransfers = new Map()
  const abortedError = () => Object.assign(new Error('已取消'), { name: 'AbortError' })
  const isAbortError = (error) => error?.name === 'AbortError'
  const dropTransfer = (key) => { liveTransfers.delete(key) }

  /** 把对端文件按 2 MiB 一页拉下来、直接写进本机目标文件（不经渲染器内存）。 */
  async function writeRemoteToDisk(peerEntry, sessionId, source, size, target, entry, signal) {
    const out = createWriteStream(target)
    // 写盘流的 error 必须在下一个 tick 之前就有人接：否则 Node 会把它当未捕获异常，
    // 直接把整个主进程带走（曾因中文用户名路径 ENOENT 崩掉一次）。
    const failed = new Promise((_, reject) => {
      out.once('error', reject)
    })
    failed.catch(() => {})
    const waitForFlush = (event) => Promise.race([once(out, event), failed])
    try {
      if (!(size > 0)) {
        // 拿不到总长（对端没给 stat）：退回 `/api/file` 一条流，照样由 Host 写盘。
        const upstream = upstreamUrl(peerEntry, '/api/file')
        upstream.searchParams.set('path', source)
        upstream.searchParams.set('download', '1')
        const response = await fetch(upstream, { headers: peerHeaders(peerEntry), signal })
        if (response.status === 404) throw new Error('对端上没有这份文件（可能已被清理或移动）')
        if (!response.ok) throw new Error(`对端返回 HTTP ${response.status}`)
        let written = 0
        await pipeline(Readable.fromWeb(response.body), async function* (chunks) {
          for await (const chunk of chunks) {
            written += chunk.byteLength
            entry.loaded = written
            entry.total = written
            yield chunk
          }
        }, out)
        return
      }
      let offset = 0
      let chunkSize = DOWNLOAD_CHUNK
      while (offset < size) {
        if (signal.aborted) throw abortedError()
        const want = Math.min(chunkSize, size - offset)
        let part = await remoteBytesOf(peerEntry, sessionId, source, offset, want, signal)
        if (part === undefined && want > 512 * 1024) {
          chunkSize = 512 * 1024
          part = await remoteBytesOf(peerEntry, sessionId, source, offset, Math.min(chunkSize, size - offset), signal)
        }
        if (part === undefined || part.byteLength === 0) throw new Error('对端没有返回字节')
        if (!out.write(Buffer.from(part))) await waitForFlush('drain')
        offset += part.byteLength
        entry.loaded = offset
      }
      out.end()
      await waitForFlush('finish')
    } catch (error) {
      out.destroy()
      throw error
    }
  }

  /** 同一份副本正在取字节时的飞行记录：`<peerId>|<路径>` → Promise，避免「打开」和「下载」各取一遍。 */
  const copyFlights = new Map()

  /**
   * 起一条「本机副本」任务：已有副本直接复用；正在取就并到同一条；都没有才开始取。
   * 「打开」与「下载」共用这一个入口，所以同一文件永远只有一份、也只会取一次。
   * @returns `{ key, local, reused, entry?, promise }`
   */
  function startCopy(peerEntry, source, sessionId, action = '下载') {
    const key = `${peerEntry.id}|${source}`
    const local = localCopyPathOf(peerEntry.id, source)
    if (hasLocalCopy(local)) return { key, local, reused: true, promise: Promise.resolve(local) }
    const running = copyFlights.get(key)
    if (running !== undefined) return { key, local, reused: false, entry: liveTransfers.get(key), promise: running }
    const controller = new AbortController()
    const entry = {
      key,
      peerId: peerEntry.id,
      path: source,
      name: basename(source),
      loaded: 0,
      total: 0,
      startedAt: Date.now(),
      phase: 'downloading',
      localPath: local,
      abort: () => controller.abort(),
    }
    liveTransfers.set(key, entry)
    const promise = ensureLocalCopy(peerEntry, source, sessionId, controller.signal, entry)
      .then((result) => {
        hostDiag(`${action} done ${result.path} ${String(entry.loaded)}`)
        dropTransfer(key)
        copyFlights.delete(key)
        return result.path
      })
      .catch((error) => {
        copyFlights.delete(key)
        dropTransfer(key)
        if (isAbortError(error)) {
          hostDiag(`${action} cancelled ${source}`)
        } else {
          hostDiag(`${action} failed ${source}: ${String(error?.message ?? error)}`)
          // 失败那条留 6 秒给前端弹提示，然后自行退场。
          entry.phase = 'failed'
          entry.failure = String(error?.message ?? error)
          entry.loaded = 0
          liveTransfers.set(key, entry)
          setTimeout(() => { if (entry.phase === 'failed') dropTransfer(key) }, 6000)
        }
        throw error
      })
    // 调用方可能只在 later 挂 then（「打开」是后台等），这里先兜住未处理拒绝。
    promise.catch(() => {})
    copyFlights.set(key, promise)
    hostDiag(`${action} start ${source} -> ${local}`)
    return { key, local, reused: false, entry, promise }
  }

  const downloadRoute = {
    path: '/api/remote-peers/download',
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const path = url.searchParams.get('path') ?? ''
      if (sessionId === '' || path === '' || path.includes('\0') || !isAbsoluteFsPath(path)) {
        return new Response('absolute path and sessionId required', { status: 400 })
      }
      const size = await remoteSizeOf(peerEntry, path, sessionId, request.signal)
      if (size === undefined) {
        const upstream = upstreamUrl(peerEntry, '/api/file')
        upstream.searchParams.set('path', path)
        upstream.searchParams.set('download', '1')
        const response = await fetch(upstream, { headers: peerHeaders(peerEntry), signal: request.signal })
        if (!response.ok) return new Response(`upstream ${response.status}`, { status: 502 })
        return new Response(response.body, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store' },
        })
      }
      const name = basenameOf(path)
      const headers = new Headers({
        'content-type': 'application/octet-stream',
        'cache-control': 'private, no-store',
        'content-disposition': `attachment; filename="${name.replace(/"/gu, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'content-length': String(size),
      })
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
      const transferKey = `${peerEntry.id}|${path}`
      const transfer = {
        key: transferKey,
        peerId: peerEntry.id,
        path,
        name,
        loaded: 0,
        total: size,
        startedAt: Date.now(),
        phase: 'downloading',
      }
      const transferAbort = new AbortController()
      transfer.abort = () => transferAbort.abort()
      const signal = AbortSignal.any([request.signal, transferAbort.signal])
      liveTransfers.set(transferKey, transfer)
      const finish = () => { liveTransfers.delete(transferKey) }
      let offset = 0
      let chunkSize = DOWNLOAD_CHUNK
      const body = new ReadableStream({
        async pull(controller) {
          try {
            if (offset >= size) { controller.close(); return }
            const want = Math.min(chunkSize, size - offset)
            let part = await remoteBytesOf(peerEntry, sessionId, path, offset, want, signal)
            // 对端的页上限可能比我们假设的小：把这一页降档再要一次，别整条下载失败。
            if (part === undefined && want > 512 * 1024) {
              chunkSize = 512 * 1024
              part = await remoteBytesOf(peerEntry, sessionId, path, offset, Math.min(chunkSize, size - offset), signal)
            }
            if (part === undefined || part.byteLength === 0) { controller.close(); finish(); return }
            controller.enqueue(new Uint8Array(part))
            offset += part.byteLength
            transfer.loaded = offset
            if (offset >= size) { controller.close(); finish() }
          } catch (error) {
            finish()
            controller.error(error)
          }
        },
        cancel() {
          finish()
          transferAbort.abort()
        },
      })
      return new Response(body, { status: 200, headers })
    },
  }

  /**
   * SFTP 单文件流：给渲染器直接用（预览 iframe / 原生下载都试得上）。
   * 与 `/download` 的区别只有数据来源：这边走同一条 SSH 连接上的 sftp 通道，
   * 范围因此跟着 SSH 的权限档走，不受 `workspaceFiles` 的会话工作区限制。
   */
  const sftpRoute = {
    path: '/api/remote-peers/sftp',
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const session = sshSessions.get(sessionId)
      if (session === undefined) return new Response('ssh session required', { status: 404 })
      let path
      try {
        path = sftpPathOf(url.searchParams.get('path') ?? '')
      } catch (error) {
        return new Response(String(error?.message ?? error), { status: 400 })
      }
      let stats
      try {
        const sftp = await sftpOf(session)
        stats = await sftpCall(sftp, 'stat', [path])
      } catch (error) {
        const status = error?.code === 'ssh/sftp-missing' ? 404 : 403
        return new Response(String(error?.message ?? error), { status })
      }
      if (isDirMode(stats?.mode)) {
        return new Response('这个路径是目录，不能当文件读', { status: 400 })
      }
      const size = Number(stats?.size ?? 0)
      const name = basenameOf(path)
      const headers = new Headers({
        'content-type': 'application/octet-stream',
        'cache-control': 'private, no-store',
        'content-length': String(size),
        'content-disposition': `attachment; filename="${name.replace(/"/gu, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      })
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
      const sftp = await sftpOf(session)
      return new Response(Readable.toWeb(sftp.createReadStream(path)), { status: 200, headers })
    },
  }

  /** 对端一页字节：`workspaceFiles/readBytes` 的 range 窗口，multipart 回包里取第一个二进制片段。 */
  async function remoteBytesOf(peerEntry, sessionId, source, offset, length, signal) {
    const upstream = upstreamUrl(peerEntry, '/api/workspaceFiles/readBytes')
    const response = await fetch(upstream, {
      method: 'POST',
      headers: { ...peerHeaders(peerEntry), 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `dl-${offset}-${Math.random().toString(36).slice(2)}`,
        method: 'workspaceFiles/readBytes',
        payload: { args: { workspaceFileScopeId: sessionId, path: source, options: { range: { offset, length } } } },
      }),
      signal,
    })
    if (!response.ok) throw new Error(`upstream ${response.status}`)
    const boundary = /boundary=([^;]+)/u.exec(response.headers.get('content-type') ?? '')
    if (boundary === null) {
      // 对端没给分区数据就是信封错误：`not-found` 说明文件已被清理，换成能读懂的文案。
      const body = await response.json().catch(() => undefined)
      const error = body?.result?.error
      if (String(error?.code ?? '').includes('not-found')) throw new Error('对端上没有这份文件（可能已被清理或移动）')
      if (typeof error?.message === 'string' && error.message !== '') throw new Error(error.message)
      return undefined
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    return extractMultipartPart(buffer, boundary[1].trim().replace(/^"|"$/gu, ''))
  }


  // 前端渲染库的路由：白名单与解析口径在模块顶层（`resolveVendorAsset`），便于单测。
  const vendorRoute = {
    path: '/api/remote-peers/asset',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const name = new URL(request.url).searchParams.get('name') ?? ''
      const asset = resolveVendorAsset(name)
      if (asset === undefined) return new Response('unknown asset', { status: 404 })
      const file = join(packageRoot, 'vendor', asset.relative)
      if (!existsSync(file)) return new Response('asset missing', { status: 404 })
      return new Response(readFileSync(file), {
        status: 200,
        // 渲染器会缓存模块（blob/URL 都可能命中），迭代期间一律不缓存，避免拿到旧版本。
        headers: { 'content-type': `${asset.type}; charset=utf-8`, 'cache-control': 'no-store' },
      })
    },
  }

  // TEMP-DIAG：渲染器没有控制台可看，用一条 GET 路由把排障信息追加到 stateDir/diag.log。
  const diagRoute = {
    path: '/api/remote-peers/diag',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const note = new URL(request.url).searchParams.get('note') ?? ''
      mkdirSync(settings.stateDir, { recursive: true })
      appendFileSync(join(settings.stateDir, 'diag.log'), `${new Date().toISOString()} ${note}\n`)
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    },
  }

  // Office 文档预览：对端 `officeKit/render` 把 doc/docx/xls/xlsx/ppt/pptx 转成 PDF 字节，
  // 这里是本机的一条只读路由，直接把这批 PDF 字节回给渲染器（iframe 用得上，JSON 也不经过）。
  const officeRoute = {
    path: '/api/remote-peers/office',
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      const sessionId = url.searchParams.get('sessionId')
      const path = url.searchParams.get('path')
      if (sessionId === null || sessionId === '' || path === null || path === '') {
        return new Response('missing sessionId or path', { status: 400 })
      }
      const upstream = upstreamUrl(peerEntry, '/api/officeKit/render')
      const response = await fetch(upstream, {
        method: 'POST',
        headers: { ...peerHeaders(peerEntry), 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: `office-${randomUUID()}`,
          method: 'officeKit/render',
          payload: { args: { workspaceFileScopeId: sessionId, path, priority: 'foreground' } },
        }),
        signal: request.signal,
      })
      if (response.status === 401) return new Response('对端没认出本机：确认两台机器都在同一个网里', { status: 403 })
      if (!response.ok) return new Response(`upstream ${response.status}`, { status: 502 })
      const boundary = /\bboundary=([^;]+)/u.exec(response.headers.get('content-type') ?? '')
      if (boundary === null) {
        // 出错时对端回的是 JSON 信封，原样转发便于在面板里读出原因。
        return new Response(await response.arrayBuffer(), {
          status: 200,
          headers: { 'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      }
      const bytes = await response.arrayBuffer()
      const pdf = extractMultipartPart(bytes, boundary[1].replace(/"/gu, ''))
      if (pdf === undefined) return new Response('office payload not found', { status: 502 })
      return new Response(request.method === 'HEAD' ? null : pdf, {
        status: 200,
        headers: { 'content-type': 'application/pdf', 'cache-control': 'no-store' },
      })
    },
  }

  // 文件动作：转发对端的 `POST /api/present.open`（在对端桌面上打开或定位文件）。
  const presentOpenRoute = {
    path: '/api/remote-peers/present-open',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      for (const name of ['sessionId', 'seq', 'index']) {
        if (url.searchParams.get(name) === null) return new Response(`missing ${name}`, { status: 400 })
      }
      const upstream = upstreamUrl(peerEntry, `/api/present.open`)
      for (const name of ['sessionId', 'seq', 'index', 'action']) {
        const value = url.searchParams.get(name)
        if (value !== null) upstream.searchParams.set(name, value)
      }
      const response = await fetch(upstream, {
        method: 'POST',
        headers: peerHeaders(peerEntry),
        signal: request.signal,
      })
      return new Response(response.body, {
        status: response.status,
        headers: {
          'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      })
    },
  }

  // 附件上行：浏览器把 `File` 的字节直接投给本机网关，网关原样流给节点自己的
  // `/api/session/uploadFileBinary`（原生 Client 同一条路由），不经过 JSON-RPC 的 base64 展开。
  const uploadRoute = {
    path: '/api/remote-peers/upload',
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      const sessionId = url.searchParams.get('sessionId')
      if (sessionId === null || sessionId === '') return new Response('missing sessionId', { status: 400 })
      const query = new URLSearchParams({ sessionId })
      // 带 `mediaType` 的按提示词图片存放；名字用于节点侧保留原始文件名。
      const name = url.searchParams.get('name')
      if (name !== null && name !== '') query.set('name', name)
      const mediaType = url.searchParams.get('mediaType')
      if (mediaType !== null && mediaType !== '') query.set('mediaType', mediaType)
      const response = await fetch(
        `http://${peerEntry.host}:${peerEntry.port}/api/session/uploadFileBinary?${query.toString()}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream', ...peerHeaders(peerEntry) },
          body: request.body,
          duplex: 'half',
          signal: request.signal,
        },
      )
      return new Response(response.body, {
        status: response.status,
        headers: {
          'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      })
    },
  }

  // 本轮改动摘要/对比：把对端的 `GET /api/changes.summary|changes.diff` 转成本机一条路由。
  const changesRoute = {
    path: '/api/remote-peers/changes',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const peerEntry = peerById(url.searchParams.get('id'))
      if (peerEntry === undefined) return new Response('unknown peer', { status: 404 })
      const sessionId = url.searchParams.get('sessionId')
      const seq = url.searchParams.get('seq')
      if (sessionId === null || sessionId === '' || seq === null || !/^\d+$/u.test(seq)) {
        return new Response('missing sessionId or seq', { status: 400 })
      }
      const kind = url.searchParams.get('kind') === 'diff' ? 'diff' : 'summary'
      const upstream = upstreamUrl(peerEntry, `/api/changes.${kind}`)
      upstream.searchParams.set('sessionId', sessionId)
      upstream.searchParams.set('seq', seq)
      if (kind === 'diff') {
        const index = url.searchParams.get('index')
        if (index === null || !/^\d+$/u.test(index)) return new Response('missing index', { status: 400 })
        upstream.searchParams.set('index', index)
      }
      const response = await fetch(upstream, {
        headers: peerHeaders(peerEntry),
        signal: request.signal,
      })
      if (!response.ok) {
        return new Response(`upstream ${response.status}`, { status: response.status === 404 ? 404 : 502 })
      }
      return new Response(response.body, {
        status: 200,
        headers: {
          'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      })
    },
  }

  // 与通道注册同理：重载瞬间旧实例可能还没释放这条精确路由。
  const fetchRoutes = [streamRoute, screenInfoRoute, screenWebrtcRoute, screenStatusRoute, screenLocalRoute, screenLocalInstallRoute, exportRoute, markdownRoute, fileRoute, downloadRoute, sftpRoute, vendorRoute, diagRoute, officeRoute, presentOpenRoute, changesRoute, uploadRoute, callRoute]
  const registerFetchRoute = (attempt = 0) => {
    try {
      for (const route of fetchRoutes) connection.fetch.register(route)
      mark(`fetch route registered (attempt ${attempt})`)
    } catch (error) {
      if (attempt < 12) {
        mark(`fetch retry ${attempt}: ${String(error)}`)
        setTimeout(() => registerFetchRoute(attempt + 1), 250)
        return
      }
      mark(`fetch register failed: ${error?.stack ?? error}`)
    }
  }
  registerFetchRoute()

  /** 一次请求：准入 → 路由。 */
  async function handle(req, res) {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', 'http://lan-peer.internal')
    /** 页面通道：既不是插件端点，也不是 `/api` 的请求，整体交给本机网页服务。 */
    const pagePath = !url.pathname.startsWith('/remote-peers/') && !url.pathname.startsWith('/api/')

    const remote = remoteAddressOf(req)
    if (!addressAllowed(remote, settings.allowedCidrs)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('source address not allowed')
      req.destroy()
      return
    }
    // 口令两种带法：机器间用请求头，浏览器用 cookie（首跳 `?token=` 换 cookie）。
    if (!peerKeyMatches(req.headers, peerKey())) {
      const supplied = pageKeyOf(req.headers, url)
      if (!secretEquals(supplied, peerKey())) {
        if (!pagePath) {
          res.writeHead(401, {
            'content-type': 'text/plain; charset=utf-8',
            'www-authenticate': 'Bearer realm="dsh-remote-peers"',
          })
          res.end('invalid or missing peer key')
          req.destroy()
          return
        }
        pageLogin(res)
        return
      }
      // 口令走了地址栏就先换 cookie 再回干净地址：口令不留在这台手机的浏览历史里。
      if (url.searchParams.get('token') !== null) {
        const clean = new URL(url)
        clean.searchParams.delete('token')
        res.writeHead(302, {
          location: `${clean.pathname}${clean.search}`,
          'set-cookie': `${PAGE_COOKIE}=${peerKey()}; Path=/; HttpOnly; SameSite=Strict`,
          'cache-control': 'no-store',
        })
        res.end()
        return
      }
    }

    // 页面通道：浏览器侧的插件 RPC 从这儿走。远程页面只放基础通道，`connection.rpc` 会被拒，
    // 于是整张方法表从网关这层按 cookie 口径开一个入口，不必再一条条补路由。
    if (url.pathname === '/remote-peers/page/rpc' && method === 'POST') {
      let body
      try {
        body = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('invalid payload')
        return
      }
      const answer = await handleRemotePeers(String(body?.endpoint ?? ''), body?.payload ?? {}, AbortSignal.timeout(120000))
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(answer))
      return
    }

    if (url.pathname === '/remote-peers/hello' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        type: 'remote-peers/hello',
        instanceId: state.instanceId,
        port: typeof server.address() === 'object' && server.address() !== null ? server.address().port : null,
        product: 'dsh-remote-peers',
        version: readOwnVersion(),
        /** 页面通道：`page` 为真表示这台节点能整页打开（手机上就是它的壳）。 */
        page: webServerPort() !== 0,
        /** 远端同步的身份与监听口：对端配对时读它，不靠推算。未启用时为空。 */
        syncthing: { deviceId: syncLoad().deviceId, syncPort: syncLoad().listenPort, enabled: syncLoad().master },
      }))
      return
    }

    if (url.pathname === '/remote-peers/fs/roots' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ platform: process.platform, roots: rootDirsOf() }))
      return
    }

    if (url.pathname === '/remote-peers/roots' && method === 'GET') {
      const dirs = workspaceDirsLocal()
      const sessionId = url.searchParams.get('sessionId') ?? ''
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({
        type: 'remote-peers/roots',
        /* 这些都是**对端进程**自己的答案：`$DSH_HOME` 自定义、会话挂在哪个工作区，都在源头算清。 */
        dshHome: dshHomeDir(),
        dirs,
        defaultDir: dirs[0] ?? '',
        sessionDirs: sessionRootsLocal(sessionId),
        platform: process.platform,
      }))
      return
    }

    /* 远端任务：本端把活交给对端 agent，对端在自己的工作区里跑。三条路由各自独立，
       流与任务分开 —— 断流不代表任务停了，停要走 cancel。 */
    if (url.pathname === '/remote-peers/task' && method === 'POST') {
      let payload
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('invalid payload')
        return
      }
      const answer = await peerTaskStart(payload).then(
        (result) => ({ type: 'remote-peers/task', ...result }),
        (error) => ({ type: 'remote-peers/task', error: String(error?.message ?? error) }),
      )
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(answer))
      return
    }

    if (url.pathname === '/remote-peers/task/stream' && method === 'GET') {
      const task = remoteTasks.get(url.searchParams.get('taskId') ?? '')
      if (task === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unknown task')
        return
      }
      serveTaskStream(req, res, task)
      return
    }

    if (url.pathname === '/remote-peers/task/cancel' && method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch { /* 空体按未知任务处理，下面会回 cancelled:false */ }
      const result = await peerTaskCancel(String(payload?.taskId ?? ''))
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/task-cancel', ...result }))
      return
    }

    if (url.pathname === '/remote-peers/sync/records' && method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch { /* 空体当作无事发生 */ }
      const result = await syncReceiveRecords(payload)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/sync-records', ...result }))
      return
    }

    // 总开关只归本机，没有「对端让我关」这条路径：老版本推过来会直接 404，被对端自己忽略掉。

    if (url.pathname === '/remote-peers/sync/probe' && method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch { /* 空体就按空路径拒绝 */ }
      const result = syncDirProbe(payload?.path)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/sync-probe', ...result }))
      return
    }

    if (url.pathname === '/remote-peers/ssh/status' && method === 'GET') {
      const snapshot = sshSnapshot()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/ssh-status', ...snapshot }))
      return
    }

    // 对端自己只有一档权限：SFTP 不分「谁在问」，要么工作区要么整机。
    // 要全机路径的功能（远程同步）只能申请一份临时凭据：只进内存、不写 access.json、过期自动失效，
    // 而且凭据绑在「口令里带 token」的那一条连接上，不影响别的窗口。
    if (url.pathname === '/remote-peers/ssh/elevate' && method === 'POST') {
      let payload = {}
      try {
        payload = JSON.parse((await readBody(req)).toString('utf8'))
      } catch { /* 空体按撤销处理 */ }
      const grant = sshSetElevation(String(payload?.mode ?? ''), payload?.ttlMs, String(payload?.token ?? ''))
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/ssh-elevate', ...grant }))
      return
    }

    // 凭据在不在：请求方连上之前先核对，过期的票不能算数。
    if (url.pathname === '/remote-peers/ssh/elevation' && method === 'GET') {
      const grant = sshElevationOf(url.searchParams.get('token') ?? '')
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/ssh-elevation', ...grant }))
      return
    }

    if (url.pathname.startsWith('/api/')) {
      await bridge(req, res)
      return
    }

    if (url.pathname === '/remote-peers/stream' && method === 'GET') {
      await streamOut(req, res, url)
      return
    }

    if (url.pathname === '/remote-peers/screen/status' && method === 'GET') {
      const status = await screenToolStatus()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/screen-status', ...status }))
      return
    }

    if (url.pathname === '/remote-peers/screen/install' && method === 'POST') {
      const install = await screenInstallStart()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/screen-install', ...install }))
      return
    }

    if (url.pathname === '/remote-peers/screen/install-go2rtc' && method === 'POST') {
      const install = await go2rtcInstallStart()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/screen-install', ...install }))
      return
    }

    if (url.pathname === '/remote-peers/screen/info' && method === 'GET') {
      await screenInfo(req, res)
      return
    }

    if (url.pathname === '/remote-peers/webrtc' && method === 'POST') {
      await screenWebrtc(req, res)
      return
    }

    if (url.pathname === '/remote-peers/mesh' && method === 'GET') {
      const port = webServerPort()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/mesh', page: port !== 0, webPort: port }))
      return
    }

    // 页面通道：剩下的路径都是本机网页服务自己的地址（`/`、`/plugins/*`、静态资源…）。
    if (pagePath) {
      pageForward(req, res)
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    req.destroy()
  }

  /** node:http ↔ fetch 桥：与 DSH 自己的 HTTP 载体同一套写法（背压 + 断开中止）。 */
  async function bridge(req, res) {
    const abort = new AbortController()
    // 断线检测挂在 response 上：IncomingMessage 的 close 在请求体读完就触发。
    res.on('close', () => {
      if (!res.writableEnded) abort.abort()
    })

    const url = new URL(req.url ?? '/', 'http://lan-peer.internal')
    const method = req.method ?? 'GET'
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([, value]) => typeof value === 'string'),
    )
    // 网关自己的密钥不进 DSH 的请求上下文。
    delete headers[TOKEN_HEADER]
    delete headers.authorization

    const bodyMode = api.requestBodyMode({ method, url })
    let request
    if (bodyMode === 'buffered') {
      const declaredLength = req.headers['content-length']
      if (declaredLength !== undefined && Number(declaredLength) > MAX_REQUEST_BODY_BYTES) {
        res.writeHead(413, { connection: 'close' })
        res.end()
        req.destroy()
        return
      }
      const chunks = []
      let received = 0
      for await (const chunk of req) {
        received += chunk.byteLength
        if (received > MAX_REQUEST_BODY_BYTES) {
          res.writeHead(413, { connection: 'close' })
          res.end()
          req.destroy()
          return
        }
        chunks.push(chunk)
      }
      request = new Request(url, {
        method,
        headers,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
        signal: abort.signal,
      })
    } else {
      request = new Request(url, {
        method,
        headers,
        body: Readable.toWeb(req),
        signal: abort.signal,
        duplex: 'half',
      })
    }

    const response = await api.fetch(request, peer)
    const requestUnread = bodyMode === 'streaming' && !req.readableEnded
    const responseHeaders = Object.fromEntries(response.headers.entries())
    res.writeHead(response.status, requestUnread ? { ...responseHeaders, connection: 'close' } : responseHeaders)
    if (response.body === null) {
      res.end()
      if (requestUnread) req.destroy()
      return
    }
    for await (const chunk of response.body) {
      if (abort.signal.aborted) continue
      if (!res.write(chunk) && !res.destroyed) {
        await new Promise((resolve) => {
          const done = () => {
            res.off('drain', done)
            res.off('close', done)
            resolve()
          }
          res.once('drain', done)
          res.once('close', done)
        })
      }
    }
    res.end()
    if (requestUnread) req.destroy()
  }
}


function parseJsonObject(text) {
  if (typeof text !== 'string') return undefined
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/** 归一化配置；缺省值只在这里出现，调用方永远拿到完整的一份。端口不在这里配：全部由虚拟地址推导。 */
function resolveSettings(config) {
  const listenHost = typeof config.listenHost === 'string' && config.listenHost !== '' ? config.listenHost : DEFAULTS.listenHost
  const allowedCidrs = Array.isArray(config.allowedCidrs) ? config.allowedCidrs.map(String) : DEFAULTS.allowedCidrs
  const configuredDir = typeof config.stateDir === 'string' && config.stateDir !== '' ? config.stateDir : undefined
  const sshWorkspace = typeof config.sshWorkspace === 'string' && config.sshWorkspace !== '' ? resolve(config.sshWorkspace) : undefined
  return {
    listenHost,
    allowedCidrs,
    sshWorkspace,
    stateDir: configuredDir ?? defaultStateDir(),
  }
}

/** 没有配置 stateDir 时退化到 DSH_HOME；两者都缺就报错，不静默写到别处。 */
function defaultStateDir() {
  const home = process.env.DSH_HOME
  if (home !== undefined && home !== '') return join(home, 'remote-peers')
  throw new Error('remote-peers: 需要配置 stateDir，或设置 DSH_HOME')
}

function statePath(stateDir) {
  return join(stateDir, 'state.json')
}

/** 清掉老版本留下的独立密钥文件：它已经没用了，留着只会让人以为还要管它。 */
function dropLegacyToken(stateDir) {
  try { rmSync(join(stateDir, 'token'), { force: true }) } catch { /* 删不掉就算了，反正不读它 */ }
}

/** 读实例状态：instanceId 一旦生成就固定，对端用它做 peer 身份。 */
function loadState(stateDir) {
  mkdirSync(stateDir, { recursive: true })
  dropLegacyToken(stateDir)
  const file = statePath(stateDir)
  let instanceId = randomUUID()
  let port = 0
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed?.instanceId === 'string' && parsed.instanceId !== '') instanceId = parsed.instanceId
      if (Number.isInteger(parsed?.port) && parsed.port > 0) port = parsed.port
    } catch {
      // 状态文件损坏不影响启动：instanceId 重新生成，端口照旧。
    }
  }
  return { instanceId, port }
}

function writeState(stateDir, snapshot) {
  const file = statePath(stateDir)
  const previous = existsSync(file) ? safeParse(readFileSync(file, 'utf8')) : undefined
  writeFileSync(file, `${JSON.stringify({ ...previous, ...snapshot }, null, 2)}\n`)
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** `/api/file` 只接受绝对路径：Windows 盘符或 POSIX 根路径。 */
function isAbsoluteFsPath(path) {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith('/')
}

/** 路径末段，用作下载文件名。 */
function basenameOf(path) {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return at === -1 ? path : path.slice(at + 1)
}

/** 两个字符串等值比较（固定时间，用于口令/密钥）；空值一律不等。 */
function secretEquals(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string') return false
  if (supplied === '' || expected === '') return false
  const left = Buffer.from(supplied)
  const right = Buffer.from(expected)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 固定时间比较，避免按字节提前返回；口令为空时一律不放行。 */
function peerKeyMatches(headers, key) {
  if (key === '') return false
  const supplied = headerKey(headers)
  if (supplied === undefined) return false
  return secretEquals(supplied, key)
}

function headerKey(headers) {
  const direct = headers[TOKEN_HEADER]
  if (typeof direct === 'string' && direct !== '') return direct.trim()
  const authorization = headers.authorization
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match !== null) return match[1].trim()
  }
  return undefined
}

function remoteAddressOf(req) {
  const address = req.socket.remoteAddress
  return typeof address === 'string' ? address : undefined
}

/** 来源准入：命中任一 CIDR 即允许；白名单为空时只放行回环。 */
function addressAllowed(address, cidrs) {
  const candidates = cidrs.length > 0 ? cidrs : ['127.0.0.0/8', '::1/128']
  const normalized = normalizeAddress(address)
  if (normalized === undefined) return false
  if (isLoopback(normalized)) return true
  return candidates.some((cidr) => cidrContains(cidr, normalized))
}

function normalizeAddress(address) {
  if (typeof address !== 'string' || address === '') return undefined
  // IPv4-mapped IPv6（::ffff:192.168.1.20）按 IPv4 判。
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped !== null) return mapped[1]
  return address.toLowerCase()
}

function isLoopback(address) {
  return address === '::1' || address.startsWith('127.')
}

/** 支持 IPv4（a.b.c.d/prefix）与 IPv6 回环字面量。 */
function cidrContains(cidr, address) {
  const text = String(cidr).trim().toLowerCase()
  if (text === '::1/128' || text === '::1') return address === '::1'
  const parts = text.split('/')
  if (parts.length !== 2) return false
  const prefix = Number(parts[1])
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  const base = ipv4ToInt(parts[0])
  const target = ipv4ToInt(address)
  if (base === undefined || target === undefined || prefix === 0) return base !== undefined && target !== undefined
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1)) >>> 0
  return (base & mask) === (target & mask)
}

function ipv4ToInt(text) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (match === null) return undefined
  const octets = match.slice(1).map(Number)
  if (octets.some((octet) => octet > 255)) return undefined
  const [a, b, c, d] = octets
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
}

function readOwnVersion() {
  return PACKAGE_VERSION
}

/** 成功结果，形状与 Connection 通道的 handler 结果一致。 */
function ok(value) {
  return { ok: true, value }
}

/** 失败结果；details 留空以匹配 envelope 校验。 */
function fail(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/** 读「他端」清单；文件损坏按空清单处理，不让启动失败。 */
function readPeers(file) {
  if (!existsSync(file)) return []
  const parsed = safeParse(readFileSync(file, 'utf8'))
  const items = Array.isArray(parsed?.peers) ? parsed.peers : []
  return items.flatMap((item) => {
    const normalized = normalizePeer(item)
    return normalized === undefined ? [] : [normalized]
  })
}

function writePeers(file, peers) {
  writeFileSync(file, `${JSON.stringify({ peers }, null, 2)}\n`)
}

function readPinned(file) {
  if (!existsSync(file)) return []
  const parsed = safeParse(readFileSync(file, 'utf8'))
  return Array.isArray(parsed?.pinned) ? parsed.pinned.filter((id) => typeof id === 'string') : []
}

function writePinned(file, pinned) {
  writeFileSync(file, `${JSON.stringify({ pinned }, null, 2)}\n`)
}

/** 校验并归一化一条他端记录：id 缺省即生成，name 缺省用 host:port，备注原样保留（空串表示没写）。 */
function normalizePeer(payload) {
  if (payload === null || typeof payload !== 'object') return undefined
  const host = typeof payload.host === 'string' ? payload.host.trim() : ''
  if (host === '' || host.includes('/') || host.includes(':')) return undefined
  const port = Number(payload.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const name = typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim() : `${host}:${port}`
  const note = typeof payload.note === 'string' ? payload.note.trim() : ''
  const id = typeof payload.id === 'string' && payload.id !== '' ? payload.id : randomUUID()
  // 跨域网关接入的节点多带两个标记：来源（列表角标）与它在虚拟网里的真实地址（列表展示用）。
  if (payload.via !== 'gateway') return { id, name, note, host, port }
  const vip = typeof payload.gateway?.vip === 'string' ? payload.gateway.vip : ''
  const remotePort = Number(payload.gateway?.port)
  return {
    id,
    name,
    note,
    host,
    port,
    via: 'gateway',
    gateway: { vip, port: Number.isInteger(remotePort) ? remotePort : 0 },
  }
}
