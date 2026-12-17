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

    this.appendBuffer = this.appendBuffer.bind(this)
  }

  /** 打开到网关 MSE 代理的 WebSocket。 */
  connect(url) {
    const ws = this.ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('open', () => this.handleOpen())
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => { if (!this.closed) this.onClose() })
    ws.addEventListener('error', () => this.onError('媒体通道断开'))
  }

  handleOpen() {
    const MediaSourceCtor = window.ManagedMediaSource ?? window.MediaSource
    if (MediaSourceCtor === undefined) {
      this.onError('浏览器不支持 MSE')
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
      else if (message.type === 'error') this.onError(String(message.value ?? '媒体流错误'))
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
      this.onError(`MSE 不支持该编码：${String(error?.message ?? error)}`)
      return
    }
    sourceBuffer.mode = 'segments'
    this.sourceBuffer = sourceBuffer
    sourceBuffer.addEventListener('error', () => this.onError('MSE 解码错误'))
    sourceBuffer.addEventListener('updateend', () => this.handleUpdateEnd())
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
        this.onError(String(error?.message ?? error))
      }
      return
    }

    if (this.pendingBytes + data.byteLength > MAX_PENDING_BYTES) {
      this.onError('MSE 待追加分片超限')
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
      // 缓冲满：清掉 15 秒前的历史，清尾是异步的，在 updateend 里重试。
      const ranges = sourceBuffer.buffered
      const cutoff = this.video.currentTime - 15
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

      this.trimPlayback()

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
      this.onError(String(error?.message ?? error))
    }
  }

  /** 裁掉距播放头 15 秒之前、距直播边缘约 30 秒之外的历史分片。 */
  trimPlayback() {
    const sourceBuffer = this.sourceBuffer
    if (sourceBuffer === null) return
    const ranges = sourceBuffer.buffered
    if (ranges.length === 0) return
    const start = ranges.start(0)
    const end = ranges.end(ranges.length - 1)
    const cutoff = Math.max(end - 30, Math.min(end, this.video.currentTime) - 15)
    if (cutoff > start + 5) sourceBuffer.remove(0, cutoff)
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
