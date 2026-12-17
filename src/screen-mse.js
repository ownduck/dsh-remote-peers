/**
 * MSE-over-WebSocket 观看兜底：媒体分片全程走一条 WebSocket（TCP），不经过 ICE/UDP。
 *
 * 与 WebRTC 直连互为兜底：UDP 打洞失败的节点，把 fMP4 分片压进已验证可用的
 * EasyTier TCP 隧道，由浏览器 MSE 播放。握手协议对齐 go2rtc 内置播放器：
 *   1. WS 打开、MediaSource sourceopen 后发 `{type:'mse', value: codecs}`；
 *   2. 服务端回 `{type:'mse', value: 'video/mp4; codecs="..."'}`，据此建 SourceBuffer；
 *   3. 之后二进制分片逐帧 appendBuffer；`{type:'error', value}` 为失败说明。
 *
 * 缓冲队列、清尾与回放定位的写法移植自 go2rtc `VideoMSE`，只保留视频所需路径。
 */

/** 给服务端协商的视频编码候选；实际 MIME 以服务端 `mse` 消息为准。 */
const VIDEO_CODECS = ['avc1.640029', 'avc1.64002A', 'avc1.640033', 'hvc1.1.6.L153.B0']

/** 待追加分片上限：超出即判定缓冲爆掉，交外层重连，不在内存里无限堆帧。 */
const MAX_PENDING_BYTES = 8 * 1024 * 1024

/**
 * @param {HTMLVideoElement} video - 复用面板里的 `<video>`，MSE 把 `src` 指到 MediaSource。
 * @param {{ onOpen?: () => void, onError?: (message: string) => void, onClose?: () => void }} callbacks
 */
export class MseViewer {
  constructor(video, { onOpen, onError, onClose } = {}) {
    this.video = video
    this.onOpen = onOpen ?? (() => {})
    this.onError = onError ?? (() => {})
    this.onClose = onClose ?? (() => {})

    /** @type {WebSocket|null} */
    this.ws = null
    /** @type {MediaSource|null} */
    this.mediaSource = null
    /** @type {SourceBuffer|null} */
    this.sourceBuffer = null

    /** @type {ArrayBuffer[]} */
    this.pending = []
    this.pendingBytes = 0
    /** QuotaExceeded 清尾后待重试的分片。 */
    this.retry = null
    this.closed = false
    /** 已进入不可恢复失败：error 后紧随的 close 不再触发外层重连。 */
    this.failed = false
    /** 播放看门狗定时器：stall 后不再产生 updateend，需要定时主动拉回 live 边。 */
    this.watchTimer = null
    this.lastTime = -1
    this.stallTicks = 0
  }

  /** 打开到网关 MSE 代理的 WebSocket。 */
  connect(url) {
    const ws = this.ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('open', () => this.handleOpen())
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => { if (!this.closed && !this.failed) this.onClose() })
    ws.addEventListener('error', () => { this.failed = true; this.onError('媒体通道断开') })
  }

  handleOpen() {
    const MediaSourceCtor = window.ManagedMediaSource ?? window.MediaSource
    if (MediaSourceCtor === undefined) {
      this.fail('浏览器不支持 MSE')
      return
    }
    const mediaSource = this.mediaSource = new MediaSourceCtor()
    const objectUrl = URL.createObjectURL(mediaSource)
    this.video.src = objectUrl
    this.video.srcObject = null
    mediaSource.addEventListener('sourceopen', () => {
      if (this.closed) return
      const codecs = VIDEO_CODECS
        .filter((codec) => MediaSourceCtor.isTypeSupported(`video/mp4; codecs="${codec}"`))
        .join()
      this.send({ type: 'mse', value: codecs })
    }, { once: true })
  }

  /** @param {MessageEvent} event */
  handleMessage(event) {
    if (typeof event.data === 'string') {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.type === 'mse') this.addSourceBuffer(message.value)
      else if (message.type === 'error') this.fail(String(message.value ?? '媒体流错误'))
      return
    }
    if (this.sourceBuffer !== null) this.appendBuffer(event.data)
  }

  /** @param {string} mimeType - 服务端协商好的 MP4 MIME 与编码。 */
  addSourceBuffer(mimeType) {
    if (this.mediaSource === null) return
    let sourceBuffer
    try {
      sourceBuffer = this.mediaSource.addSourceBuffer(mimeType)
    } catch (error) {
      this.fail(`MSE 不支持该编码：${String(error?.message ?? error)}`)
      return
    }
    sourceBuffer.mode = 'segments'
    this.sourceBuffer = sourceBuffer
    sourceBuffer.addEventListener('error', () => this.fail('MSE 解码错误'))
    sourceBuffer.addEventListener('updateend', () => this.handleUpdateEnd())
    // MSE 绑定后 autoplay 不一定自动起播，显式调用一次；被浏览器拦掉也不影响后续。
    this.video.playbackRate = 1
    this.video.play().catch(() => {})
    this.startWatch()
    // SourceBuffer 建好、通道真正可播放时再通知外层翻到 live。
    this.onOpen()
  }

  /** @param {ArrayBuffer|Uint8Array} data */
  appendBuffer(data) {
    const sourceBuffer = this.sourceBuffer
    if (sourceBuffer === null) throw new Error('MSE SourceBuffer is not set')
    if (this.closed || data.byteLength === 0) return

    // SourceBuffer 操作异步且不能重叠；空闲时直接追加，否则排队。
    if (!sourceBuffer.updating && this.retry === null && this.pending.length === 0) {
      try {
        this.append(data)
      } catch (error) {
        this.fail(String(error?.message ?? error))
      }
      return
    }

    if (this.pendingBytes + data.byteLength > MAX_PENDING_BYTES) {
      this.fail('MSE 待追加分片超限')
      return
    }
    this.pending.push(data)
    this.pendingBytes += data.byteLength
  }

  /** @param {ArrayBuffer|Uint8Array} data */
  append(data) {
    const sourceBuffer = this.sourceBuffer
    if (sourceBuffer === null) return
    try {
      sourceBuffer.appendBuffer(data)
    } catch (error) {
      if (error.name !== 'QuotaExceededError') throw error
      // 缓冲满：清掉 3 秒前的历史，清尾是异步的，在 updateend 里重试。
      const ranges = sourceBuffer.buffered
      const cutoff = this.video.currentTime - 3
      if (ranges.length === 0 || cutoff <= ranges.start(0)) throw error
      sourceBuffer.remove(0, cutoff)
      this.retry = data
    }
  }

  handleUpdateEnd() {
    const sourceBuffer = this.sourceBuffer
    if (this.closed || sourceBuffer === null || sourceBuffer.updating) return

    try {
      if (this.retry !== null) {
        const retry = this.retry
        this.retry = null
        sourceBuffer.appendBuffer(retry)
        return
      }

      this.updatePlayback()

      if (sourceBuffer.updating || this.pending.length === 0) return

      // 多帧合并成一次追加，只有一帧时复用原 WebSocket 缓冲。
      let data = this.pending[0]
      if (this.pending.length > 1) {
        data = new Uint8Array(this.pendingBytes)
        let offset = 0
        for (const fragment of this.pending) {
          data.set(new Uint8Array(fragment), offset)
          offset += fragment.byteLength
        }
      }
      this.pending = []
      this.pendingBytes = 0
      this.append(data)
    } catch (error) {
      this.fail(String(error?.message ?? error))
    }
  }

  /** 跟随直播边缘：清历史、把播放头拉回有效缓冲区间，落后则提速追帧。 */
  updatePlayback() {
    const sourceBuffer = this.sourceBuffer
    if (sourceBuffer === null) return
    const ranges = sourceBuffer.buffered
    if (ranges.length === 0) return
    const video = this.video
    const start = ranges.start(0)
    const end = ranges.end(ranges.length - 1)
    // 实时优先：缓冲只留最近一小段（距播放头 3s、距 live 边 4s），宁可抖动时卡一下，也要贴近最新画面。
    const cutoff = Math.max(end - 4, Math.min(end, video.currentTime) - 3)
    if (cutoff > start + 1) {
      sourceBuffer.remove(0, cutoff)
      return
    }

    this.mediaSource?.setLiveSeekableRange(start, end)
    if (video.paused || video.seeking) return

    // 时间戳出现 gap、播放头落进空洞（含首帧时间戳不从 0 起）时，恢复到下一个有效缓冲区间。
    for (let i = 0; i < ranges.length; i += 1) {
      if (video.currentTime < ranges.start(i)) {
        video.currentTime = ranges.start(i)
        break
      }
      if (video.currentTime < ranges.end(i)) break
    }

    const gap = end - video.currentTime
    if (gap > 1) {
      // 积压超过 1 秒就直接跳帧追最新，不留旧画面。
      video.currentTime = Math.max(start, end - 0.1)
    } else if (gap > 0.4) {
      video.playbackRate = 1.15
    } else if (gap < 0.2) {
      video.playbackRate = 1
    }
  }

  /** 进入不可恢复失败：error 后紧随的 close 不再触发外层重连。 */
  /** @param {string} message */
  fail(message) {
    this.failed = true
    this.onError(message)
  }

  /** 启动 stalled 看门狗：缓冲在长但播放头不推进时，定时拉回 live 边。 */
  startWatch() {
    if (this.watchTimer !== null) return
    this.lastTime = -1
    this.stallTicks = 0
    this.watchTimer = setInterval(() => this.watch(), 500)
  }

  watch() {
    if (this.closed || this.failed || this.sourceBuffer === null) return
    const video = this.video
    if (video.paused || video.seeking) return
    const ranges = this.sourceBuffer.buffered
    if (ranges.length === 0) return
    const start = ranges.start(0)
    const end = ranges.end(ranges.length - 1)
    if (Math.abs(video.currentTime - this.lastTime) < 0.05) this.stallTicks += 1
    else this.stallTicks = 0
    this.lastTime = video.currentTime
    if (this.stallTicks >= 2 && end - video.currentTime > 0.3) {
      video.currentTime = Math.max(start, end - 0.1)
      this.stallTicks = 0
    }
  }

  /** @param {object} value */
  send(value) {
    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(value))
    }
  }

  /** 关闭 WS、释放 SourceBuffer 与 MediaSource；重复调用安全。 */
  close() {
    this.closed = true
    if (this.watchTimer !== null) { clearInterval(this.watchTimer); this.watchTimer = null }
    if (this.ws !== null) {
      this.ws.close()
      this.ws = null
    }
    this.sourceBuffer = null
    this.mediaSource = null
    this.pending = []
    this.pendingBytes = 0
    this.retry = null
    this.video.removeAttribute('src')
    this.video.srcObject = null
  }
}
