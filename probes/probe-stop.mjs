// 冒烟：对端一轮还在跑时，输入卡右下角出现的「停止」圆钮 —— 草稿为空时它就是主钮，
// 有草稿时另挂一个同款钮；点击走 `session/cancel`（不是本地假停）。
// 用与 probe-session-menu.mjs 相同的最小 React 驱动 lib/client.js，只换数据与断言。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

const textOf = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) textOf(child, out); return out }
  textOf(node.props?.children, out)
  return out
}

const nodesWhere = (node, predicate, out = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) nodesWhere(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  nodesWhere(node.props?.children, predicate, out)
  return out
}

const workspacePath = 'C:\\Users\\Administrator\\Documents\\vertax-work\\default-workspace'
const sessionsPayload = {
  items: [{ sessionId: 's1', cwd: workspacePath, updatedAt: 100, projections: { values: { title: '会话1' } } }],
}

let cells = []
let cursor = 0
let pendingEffects = []
let dirty = false

const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => Object.is(item, right[index]))

const reactStub = {
  Component: class { constructor(props) { this.props = props } },
  createElement: (type, props, ...children) => {
    const merged = children.length === 0 ? props?.children : (children.length === 1 ? children[0] : children)
    const finalProps = { ...(props ?? {}), children: merged }
    if (typeof type === 'function') {
      if (type.prototype?.isReactComponent === true || type.isReactComponent === true) {
        const instance = new type(finalProps)
        instance.props = finalProps
        instance.state = instance.state ?? null
        return instance.render()
      }
      return type(finalProps)
    }
    return { type, props: finalProps }
  },
  Fragment: 'fragment',
  useState: (initial) => {
    const index = cursor++
    if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
    const set = (value) => {
      const next = typeof value === 'function' ? value(cells[index]) : value
      if (Object.is(next, cells[index])) return
      cells[index] = next
      dirty = true
    }
    return [cells[index], set]
  },
  useEffect: (fn, deps) => {
    const index = cursor++
    const previous = cells[`deps-${index}`]
    if (Array.isArray(deps) && sameDeps(previous, deps)) return
    cells[`deps-${index}`] = deps
    pendingEffects.push(fn)
  },
  // 和 React 一样按依赖比较：引用稳定，effect 才不会每轮重跑（`loadSessions` 型回调依赖这一点）。
  useCallback: (fn, deps) => {
    const index = cursor++
    const previous = cells[`cb-${index}`]
    if (Array.isArray(deps) && previous !== undefined && sameDeps(previous.deps, deps)) return previous.fn
    cells[`cb-${index}`] = { fn, deps }
    return fn
  },
  useRef: (value) => {
    const index = cursor++
    if (!(index in cells)) cells[index] = { current: value }
    return cells[index]
  },
}

let captured = null
const domStub = {
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, setAttribute: () => {} }),
  head: { appendChild: () => {} },
  body: { appendChild: () => {} },
  documentElement: { style: {} },
}

const frame = (entry) => `data: ${JSON.stringify(entry)}\n\n`
/** 一帧就结束的流：`frames` 依次吐出，然后 done。 */
const streamOf = (frames) => async () => {
  let index = 0
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => (index >= frames.length
          ? { done: true, value: undefined }
          : { done: false, value: new TextEncoder().encode(frames[index++]) }),
      }),
    },
  }
}

const baseline = {
  type: 'baseline',
  value: {
    items: [{ workspaceId: 'w1', path: workspacePath, title: 'default-workspace', sessionIds: ['s1'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  },
}
// 快照里「有 turn/start 没有 turn/end」= 对端这一轮仍在跑（client 的 runningTurnOf 口径）。
const runningSnapshot = {
  type: 'snapshot',
  records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } } }],
  hasMore: false,
}

const workspaceStream = streamOf([frame(baseline)])
const sessionStream = streamOf([frame(runningSnapshot)])
const sseFetch = async (url) => (String(url).includes('session%2Ffollow') ? sessionStream() : workspaceStream())

const proxyCalls = []
const sandbox = {
  fetch: sseFetch,
  window: { __ModuleLoader__: { load: (entry) => { captured = entry } }, addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 800, fetch: sseFetch },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  setInterval: () => 0,
  clearInterval: () => {},
  Promise,
  URL,
  TextEncoder,
  TextDecoder,
  fetch: sseFetch,
  document: domStub,
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  AbortController: class { constructor() { this.signal = { aborted: false, addEventListener: () => {}, removeEventListener: () => {} } } abort() { this.signal.aborted = true } },
  require: (name) => (name === 'react' ? reactStub : undefined),
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'lib/client.js' })

const exportsObject = captured.factory((name) => {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require: ${name}`)
})

let capturedMain = null
let capturedPeerMain = null
const peers = [{ id: 'peer-1', name: 'tudou-doubao', host: '127.0.0.1', port: 20009, via: 'gateway', gateway: { vip: '10.126.126.9', port: 20009 }, token: '' }]
const ctx = {
  get: (name) => (name === 'connection'
    ? {
        rpc: {
          call: async (_scope, endpoint, payload) => {
            if (endpoint === 'peers/list') return { ok: true, value: { peers } }
            // 左栏行只有钉住的端才注册：固定这一个，才拿得到该端自己的 main 面板。
            if (endpoint === 'pin/list') return { ok: true, value: { pinned: ['peer-1'] } }
            if (endpoint === 'status') return { ok: true, value: { active: 'gateway', version: '0.3.324', listening: true, host: '0.0.0.0', port: 20101, listenError: '', addresses: ['10.126.126.1'], token: 't'.repeat(43), allowedCidrs: [] } }
            if (endpoint === 'gateway/status') return { ok: true, value: { enabled: true, downloaded: true, phase: 'running', vip: '10.126.126.1', networkName: 'dsh-remote-probe', online: [], code: '' } }
            if (endpoint === 'proxy' && payload?.method === 'session/list') return { ok: true, value: { result: { ok: true, value: sessionsPayload } } }
            if (endpoint === 'proxy') {
              proxyCalls.push(payload)
              const method = payload?.method
              if (method === 'session/events') return { ok: true, value: { result: { ok: true, value: { records: [] } } } }
              if (method === 'session/projections') return { ok: true, value: { result: { ok: true, value: { values: {} } } } }
              if (method === 'session/modelCatalog') return { ok: true, value: { result: { ok: true, value: { groups: [] } } } }
              if (method === 'permissionPresets/catalog') return { ok: true, value: { result: { ok: true, value: { presets: [], defaultPreset: 'default' } } } }
              return { ok: true, value: { result: { ok: true, value: {} } } }
            }
            return { ok: true, value: {} }
          },
        },
      }
    : undefined),
  slots: {
    /* 注入的可能是 generator：那种情况下 `fn()` 只返回没跑过的迭代器，这里一路驱动到结束。 */
    inject: (name, fn) => {
      const result = typeof fn === 'function' ? fn() : null
      if (typeof result?.next === 'function') {
        let step = result.next()
        while (step.done !== true) step = result.next(step.value)
      }
      return () => {}
    },
    register: (descriptor, renderFn) => {
      if (descriptor.name === 'main' && descriptor.key === exportsObject.PANEL_ID) capturedMain = renderFn
      if (descriptor.name === 'main' && typeof descriptor.key === 'string' && descriptor.key.startsWith(`${exportsObject.PANEL_ID}:`)) capturedPeerMain = renderFn
      return () => {}
    },
  },
  effect: () => () => {},
  on: () => () => {},
  logger: console,
}

exportsObject.apply(ctx)

async function settle(renderFn, passes = 16) {
  let tree = null
  for (let index = 0; index < passes; index += 1) {
    dirty = false
    cursor = 0
    pendingEffects = []
    tree = renderFn()
    for (const effect of pendingEffects) effect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!dirty) break
  }
  return tree
}

/* 端面板的 key 是渲染管理页时按固定名单注册出来的，所以先跑一轮管理页；之后只用端面板。
   两处共用同一套 hook 槽位，跑完把它清空，免得端面板的状态与 effect 依赖被判成管理页的值。 */
await settle(() => (capturedMain === null ? null : capturedMain()))
cells = []
if (capturedMain === null) throw new Error('没有捕获到 main 面板渲染函数')
if (capturedPeerMain === null) throw new Error('没有捕获到端主面板渲染函数')

const fail = (message) => { console.log('失败:', message); process.exitCode = 1 }

/** 端主面板靠注入的 `focusPeer` 认定自己展示哪个端。 */
const settlePeer = (passes = 12) => settle(() => capturedPeerMain({ focusPeer: peers[0] }), passes)

// 停止钮只在会话正文里：进会话等于侧栏点一条会话（公开入口 `requestOpenSession`）。
await settlePeer()
await new Promise((resolve) => setTimeout(resolve, 20))
exportsObject.requestOpenSession(`${exportsObject.PANEL_ID}:peer-1`, 's1')
let peerTree = await settlePeer()
peerTree = await settlePeer()

const stopButtons = () => nodesWhere(peerTree, (node) => node.type === 'button' && node.props?.title === '停止')
const sendButtons = () => nodesWhere(peerTree, (node) => node.type === 'button' && node.props?.title === '发送')
const stops = stopButtons()
console.log('运行中草稿为空：停止钮数量 =', stops.length, '| 发送钮数量 =', sendButtons().length)
if (stops.length !== 1) fail('草稿为空时主钮应该是唯一的停止钮')

const squareGlyph = stops[0] === undefined ? 0 : nodesWhere(stops[0], (node) => node.type === 'rect' && node.props?.width === 10 && node.props?.height === 10).length
console.log('停止钮内是实心方块（rect 10×10, rx 3）:', squareGlyph === 1)
if (squareGlyph !== 1) fail('停止图标不是原生的方块字形')

const cancelCallsBefore = proxyCalls.filter((payload) => payload?.method === 'session/cancel').length
stops[0]?.props.onClick()
peerTree = await settlePeer()
const cancelCalls = proxyCalls.filter((payload) => payload?.method === 'session/cancel')
console.log('点击后发出 session/cancel:', cancelCalls.length === cancelCallsBefore + 1,
  '| sessionId =', cancelCalls[0]?.payload?.args?.request?.sessionId)
if (cancelCalls.length !== cancelCallsBefore + 1) fail('停止没有真正请求对端')
if (cancelCalls[0]?.payload?.args?.request?.sessionId !== 's1') fail('session/cancel 的 sessionId 不对')

// 有草稿时：发送保留，停止另挂一个（原生 interruptible 的两钮形态）。
const editor = nodesWhere(peerTree, (node) => node.type === 'textarea' && node.props?.className === 'rp-composer-input')[0]
if (editor === undefined) throw new Error('没有找到输入框')
editor.props.onChange({ target: { value: '再来一段', style: {}, scrollHeight: 24 } })
peerTree = await settlePeer()
console.log('有草稿时：停止钮数量 =', stopButtons().length, '| 发送钮数量 =', sendButtons().length)
if (stopButtons().length !== 1 || sendButtons().length !== 1) fail('有草稿时应是「停止 + 发送」两钮')

process.exit(process.exitCode ?? 0)


