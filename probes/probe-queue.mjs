// 冒烟：排队栏（环境中原生 `QueueDock`）—— 运行中排队的提问只进 dock、不进正文；
// 单条直接露出、多条折叠成计数 header；✎ 编辑 / 🗑 删除 / ↑ 插话发送走 `session/updateQueue`；
// 空草稿 + 有排队时 placeholder 换成 chord 提示，Ctrl/Cmd+Enter 逐条 steer。
// 驱动方式与 probe-stop.mjs 相同（vm + 最小 React stub + 假 SSE）。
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

/** 两条 next-turn 排队消息：一条纯文本、一条带附件（原生按 content 块判定可否编辑）。 */
const queued = (id, text, extra = []) => ({ id, source: { kind: 'user' }, content: [...extra, ...(text === '' ? [] : [{ type: 'text', text }])] })
const snapshot = {
  type: 'snapshot',
  records: [
    { type: 'event', event: { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } } },
    {
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: 2,
        time: Date.now(),
        data: { target: 'next-turn', start: 0, inserted: [queued('q1', '再等30秒'), queued('q2', '再看看日志')] },
      },
    },
  ],
  hasMore: false,
}

const workspaceStream = streamOf([frame(baseline)])
const sessionStream = streamOf([frame(snapshot)])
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
              if (method === 'session/updateQueue') return { ok: true, value: { result: { ok: true, value: { ok: true } } } }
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
   两处共用同一套 hook 槽位，跑完把 effect 的依赖记录清掉，免得端面板的 effect 被误判为跑过。 */
await settle(() => (capturedMain === null ? null : capturedMain()))
cells = []
if (capturedMain === null) throw new Error('没有捕获到 main 面板渲染函数')
if (capturedPeerMain === null) throw new Error('没有捕获到端主面板渲染函数')

const fail = (message) => { console.log('失败:', message); process.exitCode = 1 }
const queueCalls = () => proxyCalls.filter((payload) => payload?.method === 'session/updateQueue')
const actionOf = (call) => call?.payload?.args?.request?.action?.kind
const itemOf = (call) => call?.payload?.args?.request?.itemId
const buttonOf = (tree, label) => nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === label)

/** 端主面板靠注入的 `focusPeer` 认定自己展示哪个端。 */
const settlePeer = (passes = 12) => settle(() => capturedPeerMain({ focusPeer: peers[0] }), passes)

// 排队栏只在会话正文里：进会话等于侧栏点一条会话（公开入口 `requestOpenSession`）。
// 先进这个端、等它的会话清单落地（`loadSessions` 会先清空当前会话），再打开会话。
await settlePeer()
await new Promise((resolve) => setTimeout(resolve, 200))
exportsObject.handlePeerRowClick({ target: { closest: () => ({ querySelector: (selector) => (selector === '[data-rp-peer-row]' ? { getAttribute: () => 'peer-1' } : null) }) } })
exportsObject.requestOpenSession(`${exportsObject.PANEL_ID}:peer-1`, 's1')
let peerTree = await settlePeer()
peerTree = await settlePeer()

const panels = () => nodesWhere(peerTree, (node) => node.props?.['data-rp-queue-panel'] !== undefined)
console.log('排队栏存在:', panels().length === 1)
if (panels().length !== 1) fail('运行中排队的消息没有出现在输入卡上方的排队栏')

// 排队消息不再进正文：transcript 里不该出现它的文本。
const transcriptHit = nodesWhere(peerTree, (node) => node.type === 'span' && textOf(node.props?.children).join('').includes('再等30秒')).length
console.log('排队消息不进正文:', transcriptHit === 0)
if (transcriptHit !== 0) fail('排队的提问仍被渲染成正文气泡')

const header = nodesWhere(peerTree, (node) => node.type === 'button' && textOf(node.props?.children).join('').includes('条排队消息'))[0]
console.log('多条折叠成计数 header:', header !== undefined, '| 文案 =', header === undefined ? '' : textOf(header.props?.children).join('').trim())
if (header === undefined) fail('多条排队消息应折叠成计数 header')

header.props.onClick()
peerTree = await settlePeer()
const previews = nodesWhere(peerTree, (node) => node.props?.style?.whiteSpace === 'nowrap' && textOf(node.props?.children).join('').includes('再等'))
console.log('展开后露出排队行:', previews.length === 1, '| 文案 =', previews.map((node) => textOf(node.props.children).join('')).join(','))
if (previews.length !== 1) fail('展开后应露出每一条排队消息')

const editButtons = buttonOf(peerTree, '编辑排队消息')
const removeButtons = buttonOf(peerTree, '删除排队消息')
const steerButtons = buttonOf(peerTree, '插话发送')
console.log('三个动作钮:', editButtons.length, removeButtons.length, steerButtons.length)
if (editButtons.length !== 2 || removeButtons.length !== 2 || steerButtons.length !== 2) fail('每条排队行都应有 ✎ / 🗑 / ↑ 三钮')

// 🗑：删第一条。
removeButtons[0].props.onClick()
peerTree = await settlePeer()
const removes = queueCalls().filter((call) => actionOf(call) === 'remove')
console.log('删除发出 session/updateQueue(remove):', removes.length === 1, '| itemId =', itemOf(removes[0]))
if (removes.length !== 1 || itemOf(removes[0]) !== 'q1') fail('删除没有按行 id 请求对端')

// ✎：改第一条，Enter 保存。
buttonOf(peerTree, '编辑排队消息')[0].props.onClick()
peerTree = await settlePeer()
const editors = () => nodesWhere(peerTree, (node) => node.type === 'textarea' && node.props?.['data-rp-queue-editor'] !== undefined)
console.log('进入编辑态：行内 textarea =', editors().length)
if (editors().length !== 1) fail('点编辑应换成行内 textarea')

editors()[0].props.onChange({ target: { value: '再等50秒', style: {}, scrollHeight: 24 } })
peerTree = await settlePeer()
editors()[0].props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: () => {}, nativeEvent: { isComposing: false } })
peerTree = await settlePeer()
const edits = queueCalls().filter((call) => actionOf(call) === 'edit')
const editContent = edits[0]?.payload?.args?.request?.action?.content
console.log('Enter 保存发出 edit:', edits.length === 1, '| content =', JSON.stringify(editContent))
if (edits.length !== 1 || editContent?.[0]?.text !== '再等50秒') fail('编辑保存没有把新文本交给对端')

// ↑：插话发送第二条。
const steerNow = buttonOf(peerTree, '插话发送')
console.log('运行中插话钮可用:', steerNow.every((node) => node.props?.disabled === false))
steerNow[0].props.onClick()
peerTree = await settlePeer()
console.log('插话发出 session/updateQueue(steer):', queueCalls().filter((call) => actionOf(call) === 'steer').length === 1)
if (queueCalls().filter((call) => actionOf(call) === 'steer').length !== 1) fail('插话按钮没有请求对端')

// 空草稿 + 有排队：placeholder 换成 chord 提示，Ctrl/Cmd+Enter 逐条 steer。
const composer = nodesWhere(peerTree, (node) => node.type === 'textarea' && node.props?.className === 'rp-composer-input')[0]
console.log('placeholder =', composer?.props?.placeholder)
if (composer?.props?.placeholder !== 'Cmd/Ctrl+Enter 插话发送全部排队消息') fail('空草稿时 placeholder 应提示插话发送全部')

const before = queueCalls().filter((call) => actionOf(call) === 'steer').length
composer.props.onKeyDown({ key: 'Enter', shiftKey: false, ctrlKey: true, preventDefault: () => {}, nativeEvent: { isComposing: false } })
peerTree = await settlePeer()
const steered = queueCalls().filter((call) => actionOf(call) === 'steer').length - before
console.log('Ctrl+Enter 插话发送全部：新增 steer 请求 =', steered)
if (steered !== 2) fail('chord 应按队列顺序逐条 steer')

// 「+」菜单：目标 / 计划模式暂时隐藏，文件与指令仍在。
const plus = nodesWhere(peerTree, (node) => node.type === 'button' && node.props?.title === '添加文件，或执行指令')[0]
if (plus === undefined) throw new Error('没有找到「+」按钮')
plus.props.onClick({ stopPropagation: () => {} })
peerTree = await settlePeer()
const menuText = textOf(peerTree).join('|')
console.log('添加菜单仍含文件与指令:', ['文件', '压缩', '下载日志'].every((label) => menuText.includes(label)))
console.log('目标 / 计划已隐藏:', !menuText.includes('目标') && !menuText.includes('计划'))
if (menuText.includes('目标') || menuText.includes('计划')) fail('+ 菜单里仍露着目标/计划模式')

process.exit(process.exitCode ?? 0)











