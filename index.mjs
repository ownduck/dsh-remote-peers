/** DeepSeek Harness 局域网互联 —— Host 面。 本插件在自己的监听器上暴露一个「带共享密钥的 HTTP 网关」，收到的请求以本机 操作者 Peer 的身份进入 DSH 自己的 `/api` 通道（`ctx.connection.createSharedFetchHandler`）， 因此对端看... */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, createWriteStream, existsSync, mkdirSync, promises as fsp, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { hostname, homedir, networkInterfaces } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

/** 插件在 loader 里的名字，同时也是 cordis.patch.yml 里 insert 的 id 来源。 */
export const name = 'remote-peers'

/** 宿主服务依赖：connection 提供 `/api` 通道、Peer 与 Fetch 路由；typertGateway 提供流式carrier。 */
export const inject = ['connection', 'typertGateway']

const DEFAULTS = Object.freeze({
  listenHost: '0.0.0.0',
  listenPort: 0,
  allowedCidrs: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1/128'],
  sshServerPort: 36400,
})

/** 单请求体上限，与 DSH 自己的 HTTP 载体一致（聚合图片 200 MiB 的 base64 余量）。 */
const MAX_REQUEST_BODY_BYTES = 300 * 1024 * 1024

/** 跨域网关（EasyTier）的固定口径：内核版本、默认中继、虚拟网段与本地端口池。 */
const GATEWAY = Object.freeze({
  version: '2.6.4',
  relay: 'tcp://easytier.weiai.org.cn:11010',
  ipv4Prefix: '10.126.126.',
  listenPort: 11010,
  rpcPort: 25890,
  forwardBase: 36001,
})

/** 空的 Client→Host 上行：普通 Remote 流不读它，只有 Gateway 自有端点才会消费。 */
const EMPTY_UPLINK = Object.freeze({
  async *[Symbol.asyncIterator]() {
    // 永不产出：本网关只承载服务端向客户端推送的流。
  },
})

/** 密钥请求头；`Authorization: Bearer` 也接受。 */
const TOKEN_HEADER = 'x-dsh-lan-token'

/**
 * 挂载局域网网关。
 * @param ctx - 插件 Context，需已注入 connection。
 * @param config - loader 传入的配置（listenHost / listenPort / stateDir / allowedCidrs）。
 */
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
  /** 连接方式（局域网 / 跨域网关）的落盘位置：同一时刻只启用一个，未启用时不监听。 */
  const modesFile = join(settings.stateDir, 'modes.json')
  const readMode = () => {
    try {
      const parsed = safeParse(readFileSync(modesFile, 'utf8'))
      return parsed !== undefined && parsed !== null && (parsed.active === 'lan' || parsed.active === 'gateway') ? parsed.active : ''
    } catch {
      return ''
    }
  }
  let activeMode = readMode()
  const connection = ctx.connection
  /** 当前共享密钥；重置时轮换，已连接的对端须重新填写。 */
  let currentToken = state.token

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

  server.on('error', (error) => {
    mark(`listen error ${String(error)}`)
    if (attemptedPort !== 0 && error?.code === 'EADDRINUSE') {
      logger.warn('remote-peers: 端口 %d 被占用，改用系统分配', attemptedPort)
      listen(0)
      return
    }
    logger.error('remote-peers: 监听失败 %s', String(error))
  })

  mark('before listen')
  // 端口优先沿用上次的：重载后对端填的地址仍然有效；被占用则退回系统分配。
  const preferredPort = settings.listenPort !== 0 ? settings.listenPort : state.port
  let attemptedPort = preferredPort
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
        addresses: lanAddresses(),
        tokenLength: currentToken.length,
        startedAt: new Date().toISOString(),
      }
      writeState(settings.stateDir, snapshot)
      logger.info('remote-peers: 网关已监听 %s:%d（密钥文件 %s）', settings.listenHost, actualPort, tokenPath(settings.stateDir))
      for (const item of snapshot.addresses) logger.info('remote-peers: 局域网地址 %s', item)
      if (settings.allowedCidrs.length === 0) logger.warn('remote-peers: allowedCidrs 为空，只接受 127.0.0.1')
    })
  }
  /** 某一种连接方式启用时才监听：没有启用任何方式的本机不对外开放端口。 */
  const listenerPort = () => (settings.listenPort !== 0 ? settings.listenPort : state.port)
  const startListener = () => {
    if (server.listening) return
    try {
      listen(listenerPort())
    } catch (error) {
      mark(`listen throw ${error?.stack ?? error}`)
    }
  }
  const stopListener = () => {
    if (!server.listening) return
    try { server.closeAllConnections() } catch { /* 老 Node 没有这个方法，close 之后连接也会自己断 */ }
    server.close()
  }
  const waitListening = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !server.listening) await new Promise((resolve) => setTimeout(resolve, 100))
    return server.listening
  }
  if (activeMode !== '') startListener()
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
        case 'token/reset':
          return ok(rotateToken())
        case 'peers/list':
          return ok({ peers })
        case 'peers/upsert': {
          const entry = normalizePeer(payload)
          if (entry === undefined) return fail('remote-peers/bad-peer', '需要 host、port、token，port 1–65535，token ≥16 字符')
          const existing = peerById(entry.id)
          peers = existing === undefined
            ? [...peers, entry]
            : peers.map((item) => (item.id === entry.id ? entry : item))
          writePeers(peersFile, peers)
          return ok({ peers, saved: entry.id })
        }
        case 'peers/remove': {
          const id = typeof payload?.id === 'string' ? payload.id : undefined
          if (id === undefined) return fail('remote-peers/bad-request', '需要 id')
          peers = peers.filter((item) => item.id !== id)
          writePeers(peersFile, peers)
          if (gateway.forwards[id] !== undefined) {
            delete gateway.forwards[id]
            saveGateway()
            if (gatewayPhase === 'running') void restartCore().catch((failure) => hostDiag(`gateway restart ${String(failure)}`))
          }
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
        case 'ssh/peerStatus':
          return ok(await sshPeerStatus(payload?.id))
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
        case 'ssh/close':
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
        case 'lan/enable':
          return ok(await enableLan())
        case 'lan/disable':
          return ok(await disableLan())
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
  // 内核以 `--no-tun` 运行：不建虚拟网卡、不请求提权，节点之间仍可用虚拟 IP 互相访问；
  // 本机再用 `--port-forward` 把每个网关节点的网关端口提到 127.0.0.1，既有 RPC 只认 host:port。
  const gatewayFile = join(settings.stateDir, 'gateway.json')
  const gatewayBin = join(settings.stateDir, 'easytier', GATEWAY.version)
  const gatewayLog = join(settings.stateDir, 'easytier-core.log')
  let gateway = loadGateway(gatewayFile)
  // 旧版只把开关存在 gateway.json 里：读到了就当成「跨域网关」已启用。
  if (gateway.enabled && activeMode !== 'gateway') activeMode = 'gateway'
  let gatewayChild = undefined
  let gatewayPhase = 'off'
  let gatewayError = ''
  let gatewayDownloading = false

  /** 切换连接方式的唯一入口：两种方式互斥，顺带把网关开关写回自己的文件。 */
  function settleMode(mode) {
    activeMode = mode
    gateway.enabled = mode === 'gateway'
    try {
      writeFileSync(modesFile, `${JSON.stringify({ active: mode }, null, 2)}\n`)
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
      vip: '',
      listenPort: GATEWAY.listenPort,
      rpcPort: GATEWAY.rpcPort,
      corePath: '',
      forwards: {},
      pid: 0,
    }
    const parsed = existsSync(file) ? safeParse(readFileSync(file, 'utf8')) : undefined
    if (parsed === null || typeof parsed !== 'object') return base
    return {
      ...base,
      enabled: parsed.enabled === true,
      role: parsed.role === 'joiner' ? 'joiner' : 'host',
      network: { name: String(parsed.network?.name ?? ''), secret: String(parsed.network?.secret ?? '') },
      relay: Array.isArray(parsed.relay) && parsed.relay.length > 0 ? parsed.relay.map(String) : base.relay,
      vip: typeof parsed.vip === 'string' ? parsed.vip : '',
      listenPort: Number(parsed.listenPort) || GATEWAY.listenPort,
      rpcPort: Number(parsed.rpcPort) || GATEWAY.rpcPort,
      corePath: typeof parsed.corePath === 'string' ? parsed.corePath : '',
      forwards: parsed.forwards !== null && typeof parsed.forwards === 'object' ? parsed.forwards : {},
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

  function allocateForward(peerId) {
    const existing = gateway.forwards[peerId]
    if (existing !== undefined && Number(existing.local) > 0) return Number(existing.local)
    const used = new Set(Object.values(gateway.forwards).map((forward) => Number(forward.local)))
    let port = GATEWAY.forwardBase
    while (used.has(port)) port += 1
    return port
  }

  function coreArgs() {
    const args = [
      '--no-tun',
      '-i', gateway.vip,
      '--network-name', gateway.network.name,
      '--network-secret', gateway.network.secret,
      '-l', String(gateway.listenPort),
      '--rpc-portal', `127.0.0.1:${gateway.rpcPort}`,
    ]
    for (const relay of gateway.relay) if (relay.trim() !== '') args.push('-p', relay.trim())
    for (const forward of Object.values(gateway.forwards)) {
      args.push('--port-forward', `tcp://127.0.0.1:${forward.local}/${forward.vip}:${forward.remote}`)
      // SSH 走第二条转发：插件端口之外再提一个本地口到对端的 sshd 端口。
      if (Number(forward.sshLocal) > 0 && Number(forward.sshRemote) > 0) {
        args.push('--port-forward', `tcp://127.0.0.1:${forward.sshLocal}/${forward.vip}:${forward.sshRemote}`)
      }
      // 内置通道再提一条：到对端插件的内置 SSH 端口。
      if (Number(forward.serverLocal) > 0 && Number(forward.serverRemote) > 0) {
        args.push('--port-forward', `tcp://127.0.0.1:${forward.serverLocal}/${forward.vip}:${forward.serverRemote}`)
      }
    }
    return args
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

  function releaseAssetOf() {
    const os = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'macos' : undefined
    const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x86_64' : undefined
    if (os === undefined || arch === undefined) return undefined
    const tag = `v${GATEWAY.version}`
    return `https://github.com/EasyTier/EasyTier/releases/download/${tag}/easytier-${os}-${arch}-${tag}.zip`
  }

  /** 内核缺失时就地下载并摊平解压（首次 33MB，之后直接用）。 */
  async function ensureCore() {
    const ready = corePathOf()
    if (ready !== undefined) return ready
    const asset = releaseAssetOf()
    if (asset === undefined) throw new Error(`本平台（${process.platform}/${process.arch}）没有可自动下载的 EasyTier 内核，请手动放一份 easytier-core 到 ${gatewayBin}`)
    logger.info('remote-peers: 首次启用跨域网关，下载 EasyTier 内核 %s', asset)
    mkdirSync(gatewayBin, { recursive: true })
    const zip = join(gatewayBin, 'easytier.zip')
    const response = await fetch(asset, { redirect: 'follow' })
    if (!response.ok) throw new Error(`下载 EasyTier 内核失败 HTTP ${response.status}`)
    await pipeline(Readable.fromWeb(response.body), createWriteStream(zip))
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

  /** 本机是否还空着这个端口：同一台机器跑两个网关（例如本机既建网又加入别的网）时不撞车。
      探测必须绑在本工具真实使用的地址上：EasyTier 监听 0.0.0.0，RPC 门户只绑回环。 */
  function freePort(preferred, span, host) {
    return new Promise((resolve) => {
      const probe = (port, left) => {
        const server = createTcpServer()
        server.once('error', () => {
          if (left <= 0) resolve(preferred)
          else probe(port + 1, left - 1)
        })
        server.once('listening', () => server.close(() => resolve(port)))
        server.listen(port, host)
      }
      probe(preferred, span)
    })
  }

  async function startCore() {
    if (gateway.network.name === '') {
      gateway.network = { name: `dsh-${randomBytes(4).toString('hex')}`, secret: randomBytes(24).toString('base64url') }
    }
    if (gateway.vip === '') gateway.vip = gateway.role === 'joiner' ? pickVip() : `${GATEWAY.ipv4Prefix}1`
    // 上次 apply 起的内核还活着：接管它，不起第二个进程。
    if (gatewayChild === undefined && pidAlive(gateway.pid)) {
      gatewayPhase = 'starting'
      if (await waitCoreReady(3000)) { gatewayPhase = 'running'; gatewayError = ''; return }
      await stopCore()
    }
    // 端口只有在自己起进程时挑：接管时沿用内核实际占用的那个。
    gateway.listenPort = await freePort(gateway.listenPort, 8, '0.0.0.0')
    gateway.rpcPort = await freePort(gateway.rpcPort, 8, '127.0.0.1')
    saveGateway()
    gatewayPhase = 'starting'
    gatewayError = ''
    const core = await ensureCore()
    mkdirSync(settings.stateDir, { recursive: true })
    const sink = createWriteStream(gatewayLog, { flags: 'a' })
    // spawn 需要已经打开的文件描述符：等流 open 之后再交给它。
    await new Promise((resolve) => { sink.once('open', resolve); sink.once('error', resolve) })
    const child = spawn(core, coreArgs(), { windowsHide: true, stdio: ['ignore', sink, sink] })
    gatewayChild = child
    gateway.pid = child.pid ?? 0
    saveGateway()
    child.on('exit', (code) => {
      if (gatewayChild !== child) return
      gatewayChild = undefined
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
    saveGateway()
  }

  async function restartCore() {
    await stopCore()
    await startCore()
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

  function buildCode() {
    const address = server.address()
    const payload = {
      v: 1,
      net: gateway.network.name,
      secret: gateway.network.secret,
      relay: gateway.relay,
      me: {
        id: state.instanceId,
        name: hostname(),
        vip: gateway.vip,
        port: typeof address === 'object' && address !== null ? address.port : Number(state.port) || settings.listenPort,
        token: currentToken,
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
    const port = Number(parsed.me?.port)
    const token = typeof parsed.me?.token === 'string' ? parsed.me.token : ''
    if (net === '' || secret === '' || vip === '' || token.length < 16) return undefined
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
    return {
      net,
      secret,
      vip,
      port,
      token,
      relay: Array.isArray(parsed.relay) ? parsed.relay.map(String) : [],
      me: { id: String(parsed.me?.id ?? ''), name: String(parsed.me?.name ?? '') },
    }
  }

  async function gatewayStatusOf() {
    const cli = cliPathOf()
    const rows = cli === undefined || gatewayPhase !== 'running'
      ? []
      : parseCliTable((await runCommand(cli, ['--rpc-portal', `127.0.0.1:${gateway.rpcPort}`, 'peer'], 6000)).stdout)
    const online = rows
      .filter((row) => String(row.cost ?? '').toLowerCase() !== 'local' && String(row.ipv4 ?? '').trim() !== '')
      .map((row) => ({ vip: String(row.ipv4 ?? ''), host: String(row.hostname ?? ''), latency: String(row['lat(ms)'] ?? ''), tunnel: String(row.tunnel ?? '') }))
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
      relay: gateway.relay,
      coreReady: corePathOf() !== undefined,
      coreVersion: GATEWAY.version,
      online,
      code: gateway.enabled ? buildCode() : '',
      forwards: Object.entries(gateway.forwards).map(([id, forward]) => ({ id, local: forward.local, vip: forward.vip, remote: forward.remote })),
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
    // 隧道要把对端的请求落到本机这个监听口上，所以网关模式也要监听；只是局域网那一侧不再算作启用。
    if (!server.listening) {
      startListener()
      await waitListening(3000)
    }
    settleMode('gateway')
    if (gatewayPhase !== 'running') await startCore()
    await warmGatewayPeers(6000)
    return await gatewayStatusOf()
  }

  async function disableGateway() {
    settleMode(activeMode === 'gateway' ? '' : activeMode)
    await stopCore()
    gatewayPhase = 'off'
    if (activeMode === '') stopListener()
    return await gatewayStatusOf()
  }

  /** 局域网连接方式：启用才监听，关闭就真的关掉端口。 */
  async function enableLan() {
    if (gateway.enabled) await disableGateway()
    settleMode('lan')
    startListener()
    await waitListening(3000)
    return statusOf()
  }

  async function disableLan() {
    if (activeMode === 'lan') {
      settleMode('')
      stopListener()
    }
    return statusOf()
  }

  /** 把一条连接码接进来：同网络只补对端，换了网络就连内核一起换凭证重启。 */
  async function joinGateway(text) {
    requireCore()
    const code = parseCode(text)
    if (code === undefined) throw new Error('连接码无法识别，请整段复制对方「跨域网关」里的连接码')
    if (!server.listening) {
      startListener()
      await waitListening(3000)
    }
    const sameNetwork = code.net === gateway.network.name && code.secret === gateway.network.secret
    if (!sameNetwork) await stopCore()
    settleMode('gateway')
    if (!sameNetwork) {
      gateway.network = { name: code.net, secret: code.secret }
      gateway.role = 'joiner'
      if (gateway.relay.length === 0 && code.relay.length > 0) gateway.relay = code.relay
      // 本机虚拟 IP 不能和对方撞：撞了就重新散列一个。
      if (gateway.vip === '' || gateway.vip === code.vip) gateway.vip = pickVip()
    }
    const local = allocateForward(code.me.id)
    gateway.forwards[code.me.id] = { local, vip: code.vip, remote: code.port }
    peers = upsertGatewayPeer(code, local)
    writePeers(peersFile, peers)
    saveGateway()
    await restartCore()
    await warmGatewayPeers(8000)
    // 先把自己公告给建网方：对方的节点表里随即出现本机，而不是只有本机认得对方。
    void syncGatewayPresence()
    logger.info('remote-peers: 跨域网关接入 %s（127.0.0.1:%d → %s:%d）', code.me.name === '' ? code.vip : code.me.name, local, code.vip, code.port)
    return await gatewayStatusOf()
  }

  /** 本机在网关里的身份：公告给对方之后，对方才拿得到地址与口令，才能列进节点表。 */
  function selfIdentity() {
    const address = server.address()
    return {
      id: state.instanceId,
      name: hostname(),
      vip: gateway.vip,
      port: typeof address === 'object' && address !== null ? address.port : Number(state.port) || settings.listenPort,
      token: currentToken,
    }
  }

  /** 网关里所有可访问本机的节点（含本机自己）：公告响应与节点表都以此为准。 */
  function gatewayRoster() {
    const others = peers
      .filter((item) => item.via === 'gateway' && item.gateway !== undefined && item.gateway.vip !== '')
      .map((item) => ({ id: item.id, name: item.name, vip: item.gateway.vip, port: item.gateway.port, token: item.token }))
    return [selfIdentity(), ...others]
  }

  /** 公告里的一条节点：没有虚拟地址、端口或口令的，列出来也连不上，一律不收。 */
  function announceEntry(payload) {
    if (payload === null || typeof payload !== 'object') return undefined
    const vip = typeof payload.vip === 'string' ? payload.vip.trim() : ''
    const port = Number(payload.port)
    const token = typeof payload.token === 'string' ? payload.token.trim() : ''
    if (vip === '' || !Number.isInteger(port) || port < 1 || port > 65535 || token.length < 16) return undefined
    const self = selfIdentity()
    if (vip === self.vip && port === self.port) return undefined
    const id = typeof payload.id === 'string' && payload.id !== '' ? payload.id : randomUUID()
    const name = typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim() : `${vip}:${port}`
    return { id, name, vip, port, token }
  }

  /** 动态加一条内核转发口：不重启内核，已连的节点不受影响。 */
  async function addForwardRule(local, vip, remote) {
    const cli = cliPathOf()
    if (cli === undefined) return
    const result = await runCommand(cli, ['--rpc-portal', `127.0.0.1:${gateway.rpcPort}`, 'port-forward', 'add', 'tcp', `127.0.0.1:${local}`, `${vip}:${remote}`], 6000)
    if (result.code !== 0 && !/exist|already/iu.test(`${result.stdout}${result.stderr}`)) {
      mark(`forward add failed ${local}->${vip}:${remote} ${result.stderr.trim()}`)
    }
  }

  /**
   * 把名单里的一条节点做成能用的对端记录。内核以 `--no-tun` 运行，虚拟地址不可直接连，
   * 一律落在 `127.0.0.1:<本地转发口>`：没有转发口就现开一个，内核在跑就动态加上、不必重启。
   */
  async function ensureGatewayPeer(node) {
    const previous = peers.find((item) => item.id === node.id)
    const forward = gateway.forwards[node.id]
    const sameTarget = forward !== undefined && String(forward.vip ?? '') === node.vip && Number(forward.remote ?? 0) === node.port
    if (previous !== undefined && sameTarget && Number(forward.local) > 0) {
      if (previous.name !== node.name || previous.token !== node.token) {
        peers = peers.map((item) => (item.id === node.id ? { ...item, name: node.name, token: node.token } : item))
        writePeers(peersFile, peers)
      }
      return
    }
    const local = allocateForward(node.id)
    gateway.forwards[node.id] = { local, vip: node.vip, remote: node.port }
    saveGateway()
    if (gatewayPhase === 'running') await addForwardRule(local, node.vip, node.port)
    const entry = {
      id: node.id,
      name: node.name,
      host: '127.0.0.1',
      port: local,
      token: node.token,
      via: 'gateway',
      gateway: { vip: node.vip, port: node.port },
    }
    peers = previous === undefined ? [...peers, entry] : peers.map((item) => (item.id === node.id ? entry : item))
    writePeers(peersFile, peers)
  }

  /**
   * 向已知网关节点公告本机身份，并把对方回的名单扩成节点。
   * 只喊建网方（虚拟地址固定 `.1`）：其余节点从建网方的名单里拿，避免 N 个节点互喊成 N²。
   * 建网方自己不用喊，它靠收公告与推送把名单发给别人。
   */
  async function syncGatewayPresence() {
    if (activeMode !== 'gateway' || gatewayPhase !== 'running') return
    const hub = `${GATEWAY.ipv4Prefix}1`
    if (gateway.vip === hub) return
    const self = selfIdentity()
    const targets = peers.filter((item) => item.via === 'gateway' && item.gateway.vip === hub)
    if (targets.length === 0) return
    for (const target of targets) {
      try {
        // 走本地转发口，别用虚拟地址：内核没开 TUN，虚拟地址在本机不可路由。
        const response = await fetch(`http://127.0.0.1:${target.port}/remote-peers/announce`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [TOKEN_HEADER]: target.token },
          body: JSON.stringify(self),
          signal: AbortSignal.timeout(6000),
        })
        if (!response.ok) continue
        const body = await response.json()
        const nodes = Array.isArray(body?.nodes) ? body.nodes.map(announceEntry).filter((node) => node !== undefined) : []
        for (const node of nodes) await ensureGatewayPeer(node)
      } catch {
        // 对端暂时不可达（重启中/未启动）：名单留给下一轮，不刷日志。
      }
    }
  }

  /**
   * 名单有变化时主动推给其他节点：新节点加入只需建网方推一遍，
   * 别人不用等下一轮公告，也不必彼此直呼。
   */
  async function pushRoster(excludeId) {
    if (activeMode !== 'gateway' || gatewayPhase !== 'running') return
    const nodes = gatewayRoster()
    for (const target of peers) {
      if (target.id === excludeId || target.via !== 'gateway') continue
      try {
        await fetch(`http://127.0.0.1:${target.port}/remote-peers/roster`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [TOKEN_HEADER]: target.token },
          body: JSON.stringify({ nodes }),
          signal: AbortSignal.timeout(6000),
        })
      } catch {
        // 对端离线：它下次公告时自然补齐。
      }
    }
  }

  /** 网关节点就是一条普通对端记录：host 落在本机转发口，另带来源标记供列表展示。 */
  function upsertGatewayPeer(code, local) {
    const entry = {
      id: code.me.id === '' ? randomUUID() : code.me.id,
      name: code.me.name === '' ? `${code.vip}:${code.port}` : code.me.name,
      host: '127.0.0.1',
      port: local,
      token: code.token,
      via: 'gateway',
      gateway: { vip: code.vip, port: code.port },
    }
    const existing = peers.find((item) => item.id === entry.id)
    return existing === undefined ? [...peers, entry] : peers.map((item) => (item.id === entry.id ? entry : item))
  }

  if (activeMode === 'gateway') {
    void startCore().catch((error) => { gatewayPhase = 'error'; gatewayError = String(error?.message ?? error) })
  }

  /** 每 20 秒互相公告一次：节点进出、对方重启都能自己对齐，不必手动刷新。 */
  try {
    ctx.effect(() => {
      const timer = setInterval(() => { void syncGatewayPresence() }, 20000)
      void syncGatewayPresence()
      return () => clearInterval(timer)
    }, 'remote-peers: gateway presence')
  } catch (error) {
    mark(`gateway presence effect throw ${error?.stack ?? error}`)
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
      active: activeMode,
      listening: server.listening,
      host: settings.listenHost,
      port: typeof address === 'object' && address !== null ? address.port : Number(state.port) || settings.listenPort,
      addresses: lanAddresses(),
      allowedCidrs: settings.allowedCidrs,
      token: currentToken,
      peers: peers.length,
    }
  }

  /** 轮换密钥：写盘并让运行中的监听器立刻只用新密钥。 */
  function rotateToken() {
    currentToken = randomBytes(32).toString('base64url')
    writeFileSync(tokenPath(settings.stateDir), `${currentToken}\n`, { mode: 0o600 })
    logger.warn('remote-peers: 共享密钥已重置，已连接的对端需要重新填写')
    return statusOf()
  }

  /** 两种连接方式互斥：不属于当前启用方式的对端一律不发起请求。 */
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
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: peerEntry.token },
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
    if (response.status === 401) throw new Error('对端拒绝了共享密钥')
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
  const sshSessions = new Map()

  /** 带错误码的失败：RPC 用例据此回 `ssh/*` 而不是笼统的内部错误。 */
  const sshError = (code, message) => Object.assign(new Error(message), { code })

  /** 内置通道的运行态；`enabled` 是用户开关（会落盘，重载后自动恢复）。 */
  const sshServer = { running: false, enabled: false, port: 0, error: '', server: null }
  /** 文件访问范围：`readonly` / `workspace` / `full`，启动时由 `ssh/access.json` 填入。 */
  let sshAccess = 'readonly'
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

  function readSshEnabled() {
    try {
      return parseJsonObject(readFileSync(sshEnabledPath(), 'utf8'))?.enabled === true
    } catch {
      // 没有开关文件：默认关着，第一次点「开启」会写出来。
      return false
    }
  }

  function writeSshEnabled(enabled) {
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(sshEnabledPath(), `${JSON.stringify({ enabled })}\n`)
  }

  /** 面板与对端共用的一份状态：开关、是否在监听、端口、失败原因、文件权限。 */
  function sshSnapshot() {
    return {
      enabled: sshServer.enabled,
      running: sshServer.running,
      port: sshServer.port > 0 ? sshServer.port : settings.sshServerPort,
      error: sshServer.error,
      access: sshAccess,
      root: sshHomeDir(),
      addresses: lanAddresses(),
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
  const normalizeSshAccess = (mode) => (SSH_ACCESS_ORDER.includes(mode) ? mode : 'readonly')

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

  function readSshAccess() {
    try {
      return normalizeSshAccess(parseJsonObject(readFileSync(sshAccessPath(), 'utf8'))?.mode)
    } catch {
      // 没有权限文件：默认最保守的一档。
      return 'readonly'
    }
  }

  function writeSshAccess(mode) {
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(sshAccessPath(), `${JSON.stringify({ mode })}\n`)
  }

  /** 正在连着的 SFTP 会话在下一次请求时就按新一档走，不需要断开重连。 */
  sshAccess = readSshAccess()

  function sshSetAccess(mode) {
    sshAccess = normalizeSshAccess(typeof mode === 'string' ? mode : '')
    writeSshAccess(sshAccess)
    return sshSnapshot()
  }

  /** 客户端给的路径 → 真实路径，并在前两档挡住越界（含 `..` 绕出主目录）。 */
  function sftpRealPath(raw) {
    const text = String(raw ?? '').replace(/\\/gu, '/')
    let full
    if (/^[A-Za-z]:\//u.test(text)) full = text
    else if (text.startsWith('/')) {
      const rest = text.replace(/^\/+/u, '')
      full = /^[A-Za-z]:/u.test(rest) ? rest : join(sshHomeDir(), rest)
    } else full = join(sshHomeDir(), text)
    const target = resolve(full)
    if (sshAccess !== 'full') {
      const home = resolve(sshHomeDir())
      const lowered = target.toLowerCase()
      const homeLowered = home.toLowerCase()
      if (lowered !== homeLowered && !lowered.startsWith(`${homeLowered}${sep}`)) {
        throw sshError('sftp/denied', '这个路径不在允许范围内')
      }
    }
    return target
  }

  /** 回给客户端的路径：主目录显示成 `/`，边界外才给完整路径。 */
  function sftpVirtualPath(real) {
    const home = resolve(sshHomeDir())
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

  /** 一条 SFTP 会话：句柄表留在插件进程里，每个请求都落到真实 fs。 */
  function startSftpSession(sftp) {
    const handles = new Map()
    let seq = 0
    const writable = () => sshAccess !== 'readonly'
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

    sftp.on('OPEN', (reqid, filename, pflags) => {
      if (wantsWrite(pflags) && !writable()) { sftp.status(reqid, DENIED); return }
      let path
      try {
        path = sftpRealPath(filename)
      } catch {
        sftp.status(reqid, DENIED)
        return
      }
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
      let path
      try {
        path = sftpRealPath(filename)
      } catch {
        sftp.status(reqid, DENIED)
        return
      }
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
      let path
      try {
        path = sftpRealPath(filename)
      } catch {
        sftp.status(reqid, DENIED)
        return
      }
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
      let path
      try {
        path = sftpRealPath(filename)
      } catch {
        sftp.status(reqid, DENIED)
        return
      }
      const virtual = sftpVirtualPath(path)
      sftp.name(reqid, [{ filename: virtual, longname: virtual, attrs: {} }])
    })

    sftp.on('REMOVE', (reqid, filename) => {
      if (!writable()) { sftp.status(reqid, DENIED); return }
      try {
        fsp.unlink(sftpRealPath(filename)).then(() => sftp.status(reqid, 0)).catch((error) => sftp.status(reqid, error?.code === 'ENOENT' ? MISSING : FAILURE))
      } catch {
        sftp.status(reqid, DENIED)
      }
    })

    sftp.on('RMDIR', (reqid, filename) => {
      if (!writable()) { sftp.status(reqid, DENIED); return }
      try {
        fsp.rmdir(sftpRealPath(filename)).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
      } catch {
        sftp.status(reqid, DENIED)
      }
    })

    sftp.on('MKDIR', (reqid, filename) => {
      if (!writable()) { sftp.status(reqid, DENIED); return }
      try {
        fsp.mkdir(sftpRealPath(filename)).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
      } catch {
        sftp.status(reqid, DENIED)
      }
    })

    sftp.on('RENAME', (reqid, from, to) => {
      if (!writable()) { sftp.status(reqid, DENIED); return }
      try {
        const source = sftpRealPath(from)
        const target = sftpRealPath(to)
        fsp.rename(source, target).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
      } catch {
        sftp.status(reqid, DENIED)
      }
    })

    sftp.on('SETSTAT', (reqid, filename, attrs) => {
      if (!writable()) { sftp.status(reqid, DENIED); return }
      let path
      try {
        path = sftpRealPath(filename)
      } catch {
        sftp.status(reqid, DENIED)
        return
      }
      const steps = []
      if (attrs?.mode !== undefined) steps.push(fsp.chmod(path, attrs.mode))
      if (attrs?.size !== undefined) steps.push(fsp.truncate(path, attrs.size))
      if (attrs?.atime !== undefined || attrs?.mtime !== undefined) {
        steps.push(fsp.utimes(path, attrs.atime ?? attrs.mtime ?? 0, attrs.mtime ?? attrs.atime ?? 0))
      }
      Promise.all(steps).then(() => sftp.status(reqid, 0)).catch(() => sftp.status(reqid, FAILURE))
    })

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
        // 口令 = 本机共享密钥；也认 `ssh/authorized_keys` 里的公钥（免输口令，避开终端不回显的坑）。
        const accepted = auth.method === 'password' && secretEquals(String(auth.password ?? ''), currentToken)
        if (accepted) {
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
            startSftpSession(sftp)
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
      server.listen(settings.sshServerPort, '0.0.0.0')
      await once(server, 'listening')
    } catch (error) {
      sshServer.error = error instanceof Error ? error.message : String(error)
      try { server.close() } catch { /* 没起来就没有要关的 */ }
      throw error
    }
    sshServer.server = server
    sshServer.port = settings.sshServerPort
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

  /** 问对端要一份状态：走同一把共享密钥，插件端口而不是 sshd 端口。 */
  async function sshPeerStatus(id) {
    const peerEntry = typeof id === 'string' ? peerById(id) : undefined
    if (peerEntry === undefined) return { reachable: false, reason: '对端记录不存在' }
    if (peerModeOff(peerEntry)) {
      return { reachable: false, reason: modeOfPeer(peerEntry) === 'gateway' ? '跨域网关未启用，这个节点暂不可访问' : '局域网连接方式未启用，这个节点暂不可访问' }
    }
    const url = upstreamUrl(peerEntry, '/remote-peers/ssh/status')
    try {
      const response = await fetch(url, { headers: peerHeaders(peerEntry), signal: AbortSignal.timeout(6000) })
      if (response.status === 401) return { reachable: false, reason: '对端拒绝了共享密钥' }
      if (response.status === 404) return { reachable: true, outdated: true, running: false, reason: '对端插件版本较旧，没有节点 SSH 接口' }
      if (!response.ok) return { reachable: false, reason: `对端返回 ${response.status}` }
      const body = await response.json()
      return {
        reachable: true,
        outdated: false,
        running: body?.running === true,
        port: Number(body?.port) > 0 ? Number(body.port) : settings.sshServerPort,
        access: SSH_ACCESS_ORDER.includes(body?.access) ? body.access : 'readonly',
      }
    } catch (error) {
      return { reachable: false, reason: String(error instanceof Error ? error.message : error) }
    }
  }

  /**
   * 网关节点没有直达端口的虚拟路由（内核以 `--no-tun` 运行），
   * 这里给它补一条 `127.0.0.1:<本地口> → <对端 vip>:<远端口>` 转发，再重启内核一次。
   */
  async function ensurePortForward(peerEntry, remotePort) {
    const forward = gateway.forwards[peerEntry.id]
    if (forward === undefined) throw sshError('ssh/gateway-no-forward', '这个网关节点没有转发记录，无法建立通道')
    if (Number(forward.serverLocal) > 0 && Number(forward.serverRemote) === Number(remotePort) && gatewayPhase === 'running') {
      return { host: '127.0.0.1', port: Number(forward.serverLocal) }
    }
    const used = new Set(Object.values(gateway.forwards).flatMap((item) => [Number(item.local), Number(item.serverLocal)].filter((value) => value > 0)))
    let local = GATEWAY.forwardBase + 300
    while (used.has(local)) local += 1
    forward.serverLocal = local
    forward.serverRemote = Number(remotePort)
    saveGateway()
    try {
      await restartCore()
    } catch (error) {
      delete forward.serverLocal
      delete forward.serverRemote
      saveGateway()
      throw sshError('ssh/gateway-forward-failed', `跨域隧道重建失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return { host: '127.0.0.1', port: local }
  }

  /** 建立一条 SSH 会话，成功后由 Host 常驻持有（面板随后用它发保活命令）。 */
  async function sshConnect(payload) {
    const peerEntry = typeof payload?.id === 'string' ? peerById(payload.id) : undefined
    if (peerEntry === undefined) throw sshError('ssh/unknown-peer', '对端记录不存在')
    if (peerModeOff(peerEntry)) {
      throw sshError('ssh/mode-off', modeOfPeer(peerEntry) === 'gateway' ? '跨域网关未启用，这个节点暂不可访问' : '局域网连接方式未启用，这个节点暂不可访问')
    }
    const reported = await sshPeerStatus(peerEntry.id)
    if (reported.reachable !== true) throw sshError('ssh/peer-unreachable', String(reported.reason ?? '对端不可达'))
    if (reported.outdated === true) throw sshError('ssh/peer-outdated', '对端插件版本较旧，请升级后再连')
    if (reported.running !== true) throw sshError('ssh/peer-off', '对端没有开启节点 SSH：请在那边打开开关，这边就能直接连上')

    const target = peerEntry.via === 'gateway'
      ? await ensurePortForward(peerEntry, reported.port)
      : { host: peerEntry.host, port: reported.port }

    // 口令就是对端的局域网密钥：它本来就在节点记录里，不需要用户复制或填写。
    const authSecret = String(peerEntry.token ?? '')
    const { Client } = await loadSsh2()
    const client = new Client()
    let fingerprint = ''
    const ready = new Promise((resolve, reject) => {
      client.once('ready', resolve)
      client.once('error', reject)
      client.on('keyboard-interactive', (_name, _instructions, _lang, _prompts, finish) => finish([authSecret]))
      client.connect({
        host: target.host,
        port: target.port,
        username: 'dsh',
        password: authSecret,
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
    sshSessions.set(sessionId, { client, peerId: peerEntry.id, startedAt: Date.now(), fingerprint })
    client.on('close', () => sshSessions.delete(sessionId))
    logger.info('remote-peers: SSH 会话已建立 %s → %s:%d', peerEntry.id, target.host, target.port)
    return {
      sessionId,
      peerId: peerEntry.id,
      host: target.host,
      port: target.port,
      fingerprint,
      startedAt: Date.now(),
    }
  }

  /** 保活命令：默认 `echo dsh-alive`，走 exec 通道，带回输出与耗时。 */
  async function sshExec(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const session = sshSessions.get(sessionId)
    if (session === undefined) throw sshError('ssh/no-session', '这个 SSH 会话已经断开，请重新连接')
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
      timer = setTimeout(() => finish(undefined, sshError('ssh/exec-timeout', '命令 10 秒内没有返回')), 10000)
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
   * 明确回 not-found / 404 才判 missing，超时、旧版本端点缺失一律不下结论（免得误伤可下载的文件）。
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

/** 转发用的请求头：令牌只留在 Host 进程内，不下发给浏览器。 */
function peerHeaders(peerEntry) {
  return { [TOKEN_HEADER]: peerEntry.token }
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


  // 前端渲染库：插件自带 pdfjs（与主体同一版本 6.3.289）与 SheetJS（主体 Excel 预览同源方案），
  // 按名字按需回给渲染器。
  const VENDOR_ASSETS = Object.freeze({
    'pdf.worker.min.mjs': 'pdfjs/pdf.worker.min.mjs',
  })
  // pdf.js 的二进制资源（cMap / 标准字体 / wasm）按文件名取，路径前缀固定，只允许这三类目录。
  const VENDOR_DIRS = Object.freeze({
    'pdfjs/cmaps/': 'pdfjs/cmaps/',
    'pdfjs/standard_fonts/': 'pdfjs/standard_fonts/',
    'pdfjs/wasm/': 'pdfjs/wasm/',
  })
  const resolveVendorAsset = (name) => {
    if (Object.hasOwn(VENDOR_ASSETS, name)) return { relative: VENDOR_ASSETS[name], type: 'text/javascript' }
    for (const prefix of Object.keys(VENDOR_DIRS)) {
      if (!name.startsWith(prefix)) continue
      const base = name.slice(prefix.length)
      if (!/^[A-Za-z0-9_.-]+$/u.test(base)) return undefined
      return { relative: `${VENDOR_DIRS[prefix]}${base}`, type: base.endsWith('.wasm') ? 'application/wasm' : base.endsWith('.ttf') ? 'font/ttf' : 'application/octet-stream' }
    }
    return undefined
  }
  const vendorRoute = {
    path: '/api/remote-peers/asset',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const name = new URL(request.url).searchParams.get('name') ?? ''
      const asset = resolveVendorAsset(name)
      if (asset === undefined) return new Response('unknown asset', { status: 404 })
      const file = join(vendorRoot, asset.relative)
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
      if (response.status === 401) return new Response('对端拒绝了共享密钥', { status: 403 })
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
          headers: { 'content-type': 'application/octet-stream', [TOKEN_HEADER]: peerEntry.token },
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
  const fetchRoutes = [streamRoute, exportRoute, markdownRoute, fileRoute, downloadRoute, vendorRoute, diagRoute, officeRoute, presentOpenRoute, changesRoute, uploadRoute, callRoute]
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
  /** 小体量的 JSON 请求体（公告用）；超过上限直接拒绝，不读进内存。 */
  async function readJsonBody(req) {
    const chunks = []
    let received = 0
    for await (const chunk of req) {
      received += chunk.byteLength
      if (received > MAX_REQUEST_BODY_BYTES) throw new Error('request body too large')
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  async function handle(req, res) {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', 'http://lan-peer.internal')

    const remote = remoteAddressOf(req)
    if (!addressAllowed(remote, settings.allowedCidrs)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('source address not allowed')
      req.destroy()
      return
    }
    if (!tokenMatches(req.headers, currentToken)) {
      res.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'www-authenticate': 'Bearer realm="dsh-remote-peers"',
      })
      res.end('invalid or missing lan token')
      req.destroy()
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
      }))
      return
    }

    if (url.pathname === '/remote-peers/announce' && method === 'POST') {
      const body = await readJsonBody(req).catch(() => undefined)
      const entry = announceEntry(body)
      if (entry === undefined) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: '需要 id、vip、port 与 ≥16 字符的 token' }))
        return
      }
      await ensureGatewayPeer(entry)
      logger.info('remote-peers: 网关节点接入 %s（%s:%d）', entry.name, entry.vip, entry.port)
      // 名单变了：立刻推给其他节点，别让他们等到下一轮。
      void pushRoster(entry.id)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/roster', nodes: gatewayRoster() }))
      return
    }

    if (url.pathname === '/remote-peers/roster' && method === 'POST') {
      const body = await readJsonBody(req).catch(() => undefined)
      const nodes = Array.isArray(body?.nodes) ? body.nodes.map(announceEntry).filter((node) => node !== undefined) : []
      for (const node of nodes) await ensureGatewayPeer(node)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/roster-ack', count: nodes.length }))
      return
    }

    if (url.pathname === '/remote-peers/roster' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/roster', nodes: gatewayRoster() }))
      return
    }

    if (url.pathname === '/remote-peers/ssh/status' && method === 'GET') {
      const snapshot = sshSnapshot()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'remote-peers/ssh-status', ...snapshot }))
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

/** 归一化配置；缺省值只在这里出现，调用方永远拿到完整的一份。 */
function resolveSettings(config) {
  const listenHost = typeof config.listenHost === 'string' && config.listenHost !== '' ? config.listenHost : DEFAULTS.listenHost
  const listenPort = Number.isInteger(config.listenPort) ? config.listenPort : DEFAULTS.listenPort
  const allowedCidrs = Array.isArray(config.allowedCidrs) ? config.allowedCidrs.map(String) : DEFAULTS.allowedCidrs
  const configuredDir = typeof config.stateDir === 'string' && config.stateDir !== '' ? config.stateDir : undefined
  const sshServerPort = Number.isInteger(config.sshServerPort) && config.sshServerPort > 0 ? config.sshServerPort : DEFAULTS.sshServerPort
  const sshWorkspace = typeof config.sshWorkspace === 'string' && config.sshWorkspace !== '' ? resolve(config.sshWorkspace) : undefined
  return {
    listenHost,
    listenPort,
    allowedCidrs,
    sshServerPort,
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

function tokenPath(stateDir) {
  return join(stateDir, 'token')
}

function statePath(stateDir) {
  return join(stateDir, 'state.json')
}

/** 读令牌：没有就生成一个 43 字符（32 字节 base64url），并落盘。 */
function ensureToken(stateDir) {
  const file = tokenPath(stateDir)
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing.length >= 32) return existing
  }
  const token = randomBytes(32).toString('base64url')
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  return token
}

/** 读实例状态：instanceId 一旦生成就固定，对端用它做 peer 身份。 */
function loadState(stateDir) {
  mkdirSync(stateDir, { recursive: true })
  const file = statePath(stateDir)
  let instanceId = randomUUID()
  let port = 0
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed?.instanceId === 'string' && parsed.instanceId !== '') instanceId = parsed.instanceId
      if (Number.isInteger(parsed?.port) && parsed.port > 0) port = parsed.port
    } catch {
      // 状态文件损坏不影响启动：instanceId 重新生成，端口与密钥照旧。
    }
  }
  return { instanceId, token: ensureToken(stateDir), port }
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

/** 固定时间比较，避免按字节提前返回。 */
function tokenMatches(headers, token) {
  const supplied = headerToken(headers)
  if (supplied === undefined) return false
  const left = Buffer.from(supplied)
  const right = Buffer.from(token)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function headerToken(headers) {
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

/** 本机所有非回环 IPv4，供 GUI 直接显示可填地址。 */
function lanAddresses() {
  const result = []
  for (const [nic, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      if (entry.family !== 4 && entry.family !== 'IPv4') continue
      result.push(`${entry.address} (${nic})`)
    }
  }
  return result
}

function readOwnVersion() {
  try {
    const raw = readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed?.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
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

/** 校验并归一化一条他端记录：id 缺省即生成，name 缺省用 host:port。 */
function normalizePeer(payload) {
  if (payload === null || typeof payload !== 'object') return undefined
  const host = typeof payload.host === 'string' ? payload.host.trim() : ''
  if (host === '' || host.includes('/') || host.includes(':')) return undefined
  const port = Number(payload.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const token = typeof payload.token === 'string' ? payload.token.trim() : ''
  if (token.length < 16) return undefined
  const name = typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim() : `${host}:${port}`
  const id = typeof payload.id === 'string' && payload.id !== '' ? payload.id : randomUUID()
  // 跨域网关接入的节点多带两个标记：来源（列表角标）与它在虚拟网里的真实地址（列表展示用）。
  if (payload.via !== 'gateway') return { id, name, host, port, token }
  const vip = typeof payload.gateway?.vip === 'string' ? payload.gateway.vip : ''
  const remotePort = Number(payload.gateway?.port)
  return {
    id,
    name,
    host,
    port,
    token,
    via: 'gateway',
    gateway: { vip, port: Number.isInteger(remotePort) ? remotePort : 0 },
  }
}
