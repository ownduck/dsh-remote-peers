/**
 * 「观看」标签页：对端桌面的只读画面。
 *
 * Host 把对端屏幕按 `multipart/x-mixed-replace` 一帧一帧推过来，这里只挂一个 `<img>`——
 * 浏览器原生支持这种响应：收到新的一段就把画面换掉，不需要解码器、不需要 WebSocket，
 * 协议本身也没有任何输入通道，所以「只读」是结构性的，不是靠禁用按钮实现的。
 *
 * 省带宽靠「撤掉 src 即断开」：离开页签（组件卸载）、窗口切到后台（`visibilitychange`）
 * 或手动暂停时都不再持有连接，对端最后一个观看者离开就立即杀掉采集进程。
 *
 * 采集依赖对端机器上的 ffmpeg，查找顺序是「系统 PATH 优先，PATH 没有才用内置副本」。
 * 两处都没有时这里提供「一键安装」：对端把静态构建下到它自己的 stateDir，进度由
 * `/api/remote-peers/screenStatus` 轮询回来，装完自动接着出画面。
 */
import { createElement, useEffect, useState } from 'react'
import { styles } from './theme.js'

const h = createElement

/** 三档规格：看字、看流程、省流量。 */
const SCREEN_TIERS = [
  { label: '流畅', width: 640, fps: 2, quality: 6 },
  { label: '标准', width: 960, fps: 3, quality: 5 },
  { label: '清晰', width: 1280, fps: 5, quality: 4 },
]

/** 平台各一句兜底说明：一键安装不可用时（平台没产物）才用得上。 */
const INSTALL_HINT = {
  win32: 'Windows 也可以在对端执行 winget install Gyan.FFmpeg，让 ffmpeg 进 PATH 后点「重新检查」。',
  darwin: 'macOS 也可以在对端执行 brew install ffmpeg 后点「重新检查」，并确保已授予「屏幕录制」权限。',
  linux: 'Linux 也可以在对端执行 sudo apt install ffmpeg（X11 会话），Wayland 暂不支持抓屏。',
}

/** 下载量按 MB 显示，一位小数。 */
const mb = (bytes) => `${((Number(bytes) || 0) / 1024 / 1024).toFixed(1)} MB`

/**
 * 只读屏幕面板。
 * @param props - `{ peerId, peerName }`：节点身份与显示名
 * @returns 面板节点
 */
export function ScreenPanel({ peerId, peerName }) {
  /** 默认「标准」档：960@3fps 能看清界面文字，带宽约 1 Mbps。 */
  const [tier, setTier] = useState(1)
  const [paused, setPaused] = useState(false)
  /** `loading` 连接中、`live` 已在出帧、`failed` 失败、`idle` 主动停掉。 */
  const [phase, setPhase] = useState('loading')
  const [foreground, setForeground] = useState(true)
  const [attempt, setAttempt] = useState(0)
  /** 对端采集能力与安装进度；`null` 表示还没问过。 */
  const [tool, setTool] = useState(null)
  const [starting, setStarting] = useState(false)

  // 窗口/页签不在前台就断开：隐藏的页面会继续收字节，白白占带宽。
  useEffect(() => {
    const sync = () => setForeground(document.visibilityState !== 'hidden')
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])

  // 换节点、「重连」或安装推进时重问一次：装完 ffmpeg 不必退出面板。
  useEffect(() => {
    if (peerId === '') return undefined
    let dropped = false
    fetch(`/api/remote-peers/screenStatus?id=${encodeURIComponent(peerId)}`, { headers: { accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (dropped) return
        if (data === null) setTool({ available: false, probeError: true, platform: '', asset: '', install: null })
        else setTool({ ...data, probeError: false })
      })
      .catch(() => {
        if (!dropped) setTool({ available: false, probeError: true, platform: '', asset: '', install: null })
      })
    return () => { dropped = true }
  }, [peerId, attempt])

  /** 下载期间每秒刷新一次进度：Host 那边的安装状态是唯一权威。 */
  const installPhase = tool?.install?.phase ?? 'idle'
  useEffect(() => {
    if (installPhase !== 'downloading') return undefined
    const timer = setInterval(() => setAttempt((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [installPhase])

  const install = () => {
    if (starting || peerId === '') return
    setStarting(true)
    fetch(`/api/remote-peers/screenInstall?id=${encodeURIComponent(peerId)}`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (data !== null) setTool((value) => ({ ...(value ?? {}), install: data })) })
      .catch(() => { /* 下一轮 status 会带上真实状态 */ })
      .finally(() => setStarting(false))
  }

  const spec = SCREEN_TIERS[tier] ?? SCREEN_TIERS[1]
  const missing = tool !== null && tool.available === false && tool.probeError !== true
  const canInstall = missing && String(tool.asset ?? '') !== ''
  const running = peerId !== '' && paused === false && foreground && missing === false && tool !== null && tool.probeError !== true
  const src = running
    ? `/api/remote-peers/screen?id=${encodeURIComponent(peerId)}&width=${spec.width}&fps=${spec.fps}&quality=${spec.quality}&n=${attempt}`
    : ''

  useEffect(() => {
    setPhase(src === '' ? 'idle' : 'loading')
  }, [src])

  const installNote = installPhase === 'downloading'
    ? `正在下载内置 ffmpeg…${mb(tool.install.received)}${Number(tool.install.total) > 0 ? ` / ${mb(tool.install.total)}` : ''}`
    : installPhase === 'failed'
      ? '内置 ffmpeg 没装上'
      : installPhase === 'done'
        ? '内置 ffmpeg 已就绪，正在连接…'
        : ''

  const notice = tool === null
    ? '正在检查对端采集能力…'
    : tool.probeError === true
      ? '无法检查对端采集能力'
      : paused
        ? '已暂停，对端采集已停止'
        : foreground === false
          ? '窗口不在前台，画面已停止'
          : missing
            ? (installNote === '' ? '对端没有可用的 ffmpeg' : installNote)
            : phase === 'failed'
              ? '无法获取对端画面'
              : '正在连接对端屏幕…'

  const detail = tool !== null && tool.probeError === true
    ? h('div', { style: styles.screenNoticeText }, '本机连不上对端，点「重新检查」再试。')
    : missing
      ? h('div', { style: styles.screenNoticeText },
          installPhase === 'failed'
            ? `${String(tool.install?.error ?? '下载失败')}`
            : '安装位置是对端 stateDir 下的 ffmpeg/ 版本目录，不占用 PATH。',
          h('div', { style: { marginTop: 6 } }, `${INSTALL_HINT[tool.platform] ?? INSTALL_HINT.win32}`),
        )
      : phase === 'failed' && running
        ? h('div', { style: styles.screenNoticeText }, '常见原因：锁屏、未登录，或当前会话没有可见桌面。处理好后点「重连」。')
        : null

  return h('div', { style: styles.screenPane },
    h('div', { style: styles.screenBar },
      h('span', { style: styles.screenTag }, '只读'),
      h('span', { style: styles.screenHint }, '观看看不到键鼠操作，也不会向对端发送任何输入'),
      h('div', { style: { flex: 1 } }),
      h('div', { style: styles.screenTiers },
        SCREEN_TIERS.map((item, index) => h('button', {
          key: item.label,
          type: 'button',
          style: index === tier ? styles.screenTierOn : styles.screenTierOff,
          onClick: () => { if (index !== tier) setTier(index) },
        }, item.label)),
      ),
      h('button', {
        type: 'button',
        style: styles.screenAction,
        onClick: () => setPaused((value) => !value),
        disabled: missing || tool === null || tool.probeError === true,
      }, paused ? '继续观看' : '暂停'),
      canInstall && installPhase !== 'downloading' && installPhase !== 'done'
        ? h('button', {
            type: 'button',
            style: styles.screenAction,
            onClick: install,
            disabled: starting,
          }, installPhase === 'failed' ? '重试安装' : '一键安装')
        : null,
      h('button', {
        type: 'button',
        style: styles.screenAction,
        onClick: () => setAttempt((value) => value + 1),
      }, missing ? '重新检查' : '重连'),
    ),
    h('div', { style: styles.screenStage },
      src === ''
        ? null
        : h('img', {
            key: src,
            src,
            alt: `${peerName === '' ? '对端' : peerName} 屏幕（只读）`,
            style: styles.screenImg,
            onLoad: () => setPhase('live'),
            onError: () => setPhase('failed'),
          }),
      phase === 'live' && running
        ? null
        : h('div', { style: styles.screenNotice },
            h('div', { style: styles.screenNoticeTitle }, notice),
            detail,
          ),
    ),
  )
}
