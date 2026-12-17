/**
 * 观看相关的两块界面。
 *
 * 链路：先尝试 WebRTC UDP 直连（ICE 由浏览器和 go2rtc 协商，SDP 交换借网关转发，令牌不出
 * Host）；UDP 打洞不通时回退 MSE-over-WebSocket，fMP4 分片压进 EasyTier TCP 隧道播放。
 * WebRTC 没有输入通道，所以「只读」是结构性的，不是靠禁用按钮实现的。
 *
 * 分工：{@link ScreenPanel} 是「看别人」的画面页，只反映对端的状态，不在别人的机器上装东西；
 * {@link ScreenLocalCard} 是「我这边能不能被人看」的组件状态与补装入口，挂在「远程访问」卡片里。
 */
import { createElement, useEffect, useRef, useState } from 'react'
import { styles } from './theme.js'
import { MseViewer } from './screen-mse.js'

const h = createElement

/** 等画面超过这个时间就判超时：够慢的网络也能连上，又不至于让人一直盯着黑屏。 */
const SCREEN_TIMEOUT_MS = 5 * 60 * 1000

/** WebRTC 协商后超过这个时间还没连上，就主动降级隧道 MSE：ICE 可能一直挂在
 *  connecting/disconnected 而不落 `failed`，光等状态事件会一直黑屏。 */
const RTC_TIMEOUT_MS = 10 * 1000

/** 隧道 MSE 通道偶发断线后的重连间隔；重连只在隧道模式内进行，不回退 WebRTC。 */
const MSE_RETRY_DELAY_MS = 1500

/** 隧道 MSE 连续重连上限；超过才判失败，避免对端/网络短暂抖动直接黑屏。 */
const MAX_MSE_RETRIES = 5

/** 与通道胶囊同一个告警色：`SSH 异常` 那枚用的就是它。 */
const CHANNEL_ALARM_COLOR = '#c0392b'

/** 等本轮候选收集完；不带 STUN 时本机地址一两个就齐了，超时兜底 3 秒。 */
const gatherComplete = (pc, timeoutMs = 3000) => new Promise((resolve) => {
  if (pc.iceGatheringState === 'complete') return resolve()
  const done = () => {
    pc.removeEventListener('icegatheringstatechange', onChange)
    clearTimeout(timer)
    resolve()
  }
  const onChange = () => { if (pc.iceGatheringState === 'complete') done() }
  const timer = setTimeout(done, timeoutMs)
  pc.addEventListener('icegatheringstatechange', onChange)
})

/** 下载量按 MB 显示，一位小数。 */
const mb = (bytes) => `${((Number(bytes) || 0) / 1024 / 1024).toFixed(1)} MB`

/** 单个组件的下载进度一句话；不是下载中就给空串。 */
const downloadNote = (state, name) => (state?.phase === 'downloading'
  ? `正在下载${name}…${mb(state.received)}${Number(state.total) > 0 ? ` / ${mb(state.total)}` : ''}`
  : '')

/** 一个组件标签：与 SSH / SFTP 的胶囊同一套（正常灰、缺了红）。 */
const toolPill = (label, ready) => h('span', {
  key: label,
  style: ready ? styles.sshBadge : { ...styles.sshBadge, color: CHANNEL_ALARM_COLOR },
}, h('span', { style: styles.sshDot }), `${label} ${ready ? '已就绪' : '缺失'}`)

/**
 * 本机观看组件的状态与补装：这台机器是被看的一方，缺什么就要在自己这里补上。
 * @returns 「远程访问」卡片里的一节
 */
export function ScreenLocalCard() {
  /** 本机组件的探测结果；`null` 表示还没问过。 */
  const [tool, setTool] = useState(null)
  /** 只用来刷新探测结果与下载进度。 */
  const [tick, setTick] = useState(0)
  const [starting, setStarting] = useState('')

  useEffect(() => {
    let dropped = false
    fetch('/api/remote-peers/screenLocal', { headers: { accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`status ${response.status}`))))
      .then((data) => { if (!dropped) setTool({ ...data, probeError: false }) })
      .catch(() => { if (!dropped) setTool({ probeError: true }) })
    return () => { dropped = true }
  }, [tick])

  /** 下载期间每秒刷新一次：Host 那边的安装状态是唯一权威。 */
  const downloading = tool?.install?.phase === 'downloading' || tool?.installGo2rtc?.phase === 'downloading'
  useEffect(() => {
    if (!downloading) return undefined
    const timer = setInterval(() => setTick((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [downloading])

  const install = (kind) => {
    if (starting !== '') return
    setStarting(kind)
    fetch(`/api/remote-peers/screenLocalInstall?kind=${kind}`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (data === null) return
        setTool((value) => ({ ...(value ?? {}), ...(kind === 'go2rtc' ? { installGo2rtc: data } : { install: data }) }))
      })
      .catch(() => { /* 下一轮状态会带上真实进度 */ })
      .finally(() => setStarting(''))
  }

  const probed = tool !== null && tool.probeError !== true
  const missingFfmpeg = probed && tool.available === false
  const missingGo2rtc = probed && tool.go2rtc?.available === false
  const missing = missingFfmpeg || missingGo2rtc
  const busy = downloading
  const note = downloadNote(tool?.install, ' ffmpeg') || downloadNote(tool?.installGo2rtc, ' go2rtc')

  const installButton = (kind, visible, refuse) => (visible && !refuse
    ? h('button', {
        key: kind,
        type: 'button',
        style: styles.screenAction,
        onClick: () => install(kind),
        disabled: starting !== '' || busy,
      }, kind === 'go2rtc' ? '安装 go2rtc' : '安装 ffmpeg')
    : null)

  const status = tool === null
    ? '正在检查…'
    : tool.probeError === true
      ? '读不到本机组件状态'
      : missing
        ? (note === '' ? '缺组件，别人看不到这台机器' : note)
        : '两个组件都就绪，别人可以观看到这台机器'

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
    h('div', { style: { ...styles.row, alignItems: 'center' } },
      h('span', { style: styles.muted }, '远程观看'),
      probed
        ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            toolPill('go2rtc', tool.go2rtc?.available === true),
            toolPill('ffmpeg', tool.available === true))
        : null,
    ),
    // 状态与补装按钮同一行，按钮紧跟文案（不推到行尾）。
    h('div', { style: { ...styles.row, alignItems: 'center', flexWrap: 'wrap' } },
      h('span', { style: styles.muted }, status),
      installButton('go2rtc', missingGo2rtc, tool !== null && tool.go2rtc?.asset === ''),
      installButton('ffmpeg', missingFfmpeg, tool !== null && String(tool.asset ?? '') === ''),
      // 两个都在就不用再检查了；只有缺组件或读不到状态时才给这枚钮。
      missing || tool?.probeError === true
        ? h('button', {
            type: 'button',
            style: styles.screenAction,
            onClick: () => setTick((value) => value + 1),
          }, '重新检查')
        : null,
    ),
  )
}

/**
 * 只读屏幕面板（看别人那台机器）。
 * @param props - `{ peerId, peerName }`：节点身份与显示名
 * @returns 面板节点
 */
export function ScreenPanel({ peerId, peerName, token, gatewayPort }) {
  const videoRef = useRef(null)
  const [paused, setPaused] = useState(false)
  /** `loading` 协商中、`live` 已出画面、`failed` 失败、`idle` 主动停掉。 */
  const [phase, setPhase] = useState('idle')
  const [error, setError] = useState('')
  /** 当前出画面的链路：`webrtc` UDP 直连、`mse` 经隧道 TCP 兜底；空串为协商中。 */
  const [mode, setMode] = useState('')
  /** 换节点/点重连时加一，用来重建连接。 */
  const [attempt, setAttempt] = useState(0)
  /** 对端组件能力；`null` 表示还没问过。 */
  const [tool, setTool] = useState(null)

  useEffect(() => {
    if (peerId === '') return undefined
    let dropped = false
    fetch(`/api/remote-peers/screenStatus?id=${encodeURIComponent(peerId)}`, { headers: { accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`status ${response.status}`))))
      .then((data) => { if (!dropped) setTool({ ...data, probeError: false }) })
      .catch(() => { if (!dropped) setTool({ probeError: true }) })
    return () => { dropped = true }
  }, [peerId, attempt])

  // 桌面端是前台应用，不像手机浏览器那样需要在后台断流；WebView2 的可见性判定在壳内
  // 并不稳定，曾因页面被判 hidden 把已出画面的流拆掉又重连，因此不按 visibility 拆连接。
  const running = peerId !== '' && paused === false

  /* 迟迟不出画面就别无限等：一直在等（还没失败）超过 5 分钟，就在提示区说超时。 */
  useEffect(() => {
    if (!running) return undefined
    if (phase !== 'loading' && phase !== 'idle') return undefined
    const timer = setTimeout(() => setPhase('timeout'), SCREEN_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [running, phase, attempt])

  useEffect(() => {
    if (!running) {
      setPhase('idle')
      return undefined
    }
    let stopped = false
    /** @type {RTCPeerConnection|null} */
    let pc = null
    /** @type {MseViewer|null} */
    let mse = null
    let rtcTimer = null
    let rtcConnected = false
    let mseRetries = 0
    /** 隧道 MSE 断线重连定时器；重连在隧道模式内进行，不回退 WebRTC。 */
    let mseRetryTimer = null
    setPhase('loading')
    setError('')
    setMode('')

    const failBoth = (message) => {
      if (stopped) return
      setError(message)
      setPhase('failed')
    }

    const clearRtcTimer = () => {
      if (rtcTimer !== null) { clearTimeout(rtcTimer); rtcTimer = null }
    }

    const clearMseRetryTimer = () => {
      if (mseRetryTimer !== null) { clearTimeout(mseRetryTimer); mseRetryTimer = null }
    }

    // 隧道 WS 被偶发抖动关掉时，在隧道模式内重建一次 MseViewer；达到上限才判失败。
    const scheduleMseRetry = () => {
      if (stopped) return
      clearMseRetryTimer()
      if (mseRetries >= MAX_MSE_RETRIES) { failBoth('媒体通道反复断开'); return }
      mseRetries += 1
      mseRetryTimer = setTimeout(() => {
        if (stopped) return
        mse?.close()
        mse = null
        startMse()
      }, MSE_RETRY_DELAY_MS)
    }

    // MSE 兜底：UDP 打洞失败时，fMP4 分片经 WebSocket 压进已通的 TCP 隧道。
    const startMse = () => {
      if (stopped || mse !== null) return
      clearRtcTimer()
      // 关掉还挂在协商中的 WebRTC，避免 ICE 一直占着资源。
      pc?.close()
      const video = videoRef.current
      if (video === null) return
      setMode('mse')
      mse = new MseViewer(video, {
        onOpen: () => {
          if (stopped) return
          mseRetries = 0
          setMode('mse')
          setPhase('live')
        },
        onError: (message) => failBoth(message),
        onClose: () => scheduleMseRetry(),
      })
      try {
        // WS 不能带 Authorization 头，口令走 `?token=` query（与页面 cookie 同一口径）。
        // 壳内页面是自定义 scheme（dsh-app://），相对路径的 WS 会被拼成非法 scheme；
        // 显式走回环网关绝对地址，拿不到端口才退回相对路径。
        const wsQuery = new URLSearchParams({ id: peerId })
        if (token !== '') wsQuery.set('token', token)
        const prefix = Number(gatewayPort) > 0 ? `ws://127.0.0.1:${gatewayPort}` : ''
        mse.connect(`${prefix}/api/remote-peers/screen.ws?${wsQuery.toString()}`)
      } catch (cause) {
        failBoth(String(cause?.message ?? cause))
      }
    }

    pc = new RTCPeerConnection({ iceServers: [] })
    pc.ontrack = (event) => {
      if (videoRef.current !== null) videoRef.current.srcObject = event.streams[0]
    }
    const onConnected = () => {
      rtcConnected = true
      clearRtcTimer()
      if (!stopped) { setMode('webrtc'); setPhase('live') }
    }
    pc.onconnectionstatechange = () => {
      if (pc === null) return
      if (pc.connectionState === 'connected') onConnected()
      // UDP 直连没打通就降级隧道 MSE，而不是直接判死。
      if (pc.connectionState === 'failed') startMse()
    }
    pc.oniceconnectionstatechange = () => {
      if (pc === null) return
      if (pc.iceConnectionState === 'failed') startMse()
    }
    // 从协商一开始就计时：fetch 挂起、offer/answer 卡住或 ICE 一直 pending，
    // 任何阶段超时未连上都降级隧道 MSE，不必等到 setRemoteDescription 之后。
    rtcTimer = setTimeout(() => { if (!rtcConnected) startMse() }, RTC_TIMEOUT_MS)

    // 本机整块屏幕物理像素（CSS 尺寸 × DPR）作为编码上限，对端取 min(对端桌面, 本机) 只降不升。
    const dpr = window.devicePixelRatio || 1
    const screenW = Math.round(window.screen.width * dpr)
    const screenH = Math.round(window.screen.height * dpr)
    const query = `id=${encodeURIComponent(peerId)}&vw=${screenW}&vh=${screenH}`
    void (async () => {
      try {
        // 先让对端把 go2rtc 按「本机这条路」的地址拉起来，拿到 200 才发 offer。
        const info = await fetch(`/api/remote-peers/screenInfo?${query}`)
        if (!info.ok) {
          const body = await info.json().catch(() => null)
          failBoth(String(body?.message ?? `对端返回 ${info.status}`))
          return
        }
        if (pc === null) return
        pc.addTransceiver('video', { direction: 'recvonly' })
        await pc.setLocalDescription(await pc.createOffer())
        // 没有单独的候选交换通道，必须等本轮候选收集完再发：`createOffer()` 的 SDP 里一个地址都没有，
        // 对端拿到后既打不回来、也学不到我们被映射成什么地址。
        await gatherComplete(pc)
        const answer = await fetch(`/api/remote-peers/webrtc?${query}`, {
          method: 'POST',
          headers: { 'content-type': 'application/sdp' },
          body: pc.localDescription.sdp,
        })
        if (!answer.ok) { startMse(); return }
        await pc.setRemoteDescription({ type: 'answer', sdp: await answer.text() })
      } catch (cause) {
        startMse()
      }
    })()

    return () => {
      stopped = true
      clearRtcTimer()
      clearMseRetryTimer()
      pc?.close()
      mse?.close()
      if (videoRef.current !== null) videoRef.current.srcObject = null
    }
  }, [running, peerId, attempt])

  const probed = tool !== null && tool.probeError !== true
  const missing = probed && (tool.available === false || tool.go2rtc?.available === false)

  const notice = tool === null
    ? '正在检查对端组件…'
    : tool.probeError === true
      ? '无法检查对端组件'
      : paused
        ? '已暂停，对端采集已停止'
        : missing
            ? '对端没有开启远程观看'
            : phase === 'timeout'
              ? '连接超时'
              : phase === 'failed'
                ? '无法获取对端画面'
                : mode === 'mse'
                  ? '正在通过隧道加载画面…'
                  : '正在建立 WebRTC 连接…'

  const detail = tool !== null && tool.probeError === true
    ? h('div', { style: styles.screenNoticeText }, '本机连不上对端，点「重连」再试。')
    : missing
      ? h('div', { style: styles.screenNoticeText },
          `${tool.available === false ? '对端缺 ffmpeg（抓屏编码）。' : ''}${tool.go2rtc?.available === false ? '对端缺 go2rtc（WebRTC 服务端）。' : ''}`,
          h('div', { style: { marginTop: 6 } }, '装在对端自己的「远程访问」卡片里：那台机器是提供画面的一方，组件只在它本机生效。装完回到这里点「重连」。'),
        )
      : phase === 'timeout'
        ? h('div', { style: styles.screenNoticeText },
            '5 分钟没有出画面。',
            h('div', { style: { marginTop: 6 } }, '对端防火墙没放行 go2rtc 的 1984/8555，或者那台机器锁屏、没有可见桌面时，都会一直停在这里。处理好后点「重连」。'),
          )
        : phase === 'failed'
          ? h('div', { style: styles.screenNoticeText },
              `${error}。`,
              h('div', { style: { marginTop: 6 } }, '锁屏、未登录或当前会话没有可见桌面时也抓不到画面，处理好后点「重连」。'),
            )
          : null

  return h('div', { style: styles.screenPane },
    h('div', { style: styles.screenBar },
      h('span', { style: styles.screenTag }, '只读'),
      h('span', { style: styles.screenHint }, '观看不会向对端发送任何输入'),
      mode === 'webrtc' || mode === 'mse'
        ? h('span', { style: styles.screenTag }, mode === 'mse' ? '隧道' : '直连')
        : null,
      h('div', { style: { flex: 1 } }),
      h('button', {
        type: 'button',
        style: styles.screenAction,
        onClick: () => setPaused((value) => !value),
        disabled: missing || tool === null || tool.probeError === true,
      }, paused ? '继续观看' : '暂停'),
      h('button', {
        type: 'button',
        style: styles.screenAction,
        onClick: () => setAttempt((value) => value + 1),
      }, missing ? '重新检查' : '重连'),
    ),
    h('div', { style: styles.screenStage },
      h('video', {
        ref: videoRef,
        autoPlay: true,
        playsInline: true,
        muted: true,
        style: styles.screenImg,
        'aria-label': `${peerName === '' ? '对端' : peerName} 屏幕（只读）`,
      }),
      phase === 'live'
        ? null
        : h('div', { style: styles.screenNotice },
            h('div', { style: styles.screenNoticeTitle }, notice),
            detail,
          ),
    ),
  )
}
