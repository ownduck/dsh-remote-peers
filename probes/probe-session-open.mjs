// 冒烟：打开对端会话时正文由 `session/follow` 快照出，不被 `session/events` 元数据调用拖死；
// 同时 `origin: 'subagent'` 的会话不进会话树（原生 `sessionVisible` 口径）。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { check, equal, finish } from './_check.mjs'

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

const workspacePath = 'C:\\work\\demo'
const sessionsPayload = {
  items: [
    { sessionId: 's1', cwd: workspacePath, updatedAt: 300, origin: 'user', projections: { values: { title: '你好' } } },
    { sessionId: 's2', cwd: workspacePath, updatedAt: 200, origin: 'subagent', projections: { values: { title: 'You are the skill expert' } } },
  ],
}

/** 真实形状的会话快照：一轮里一条 user + 一条 assistant。 */
const snapshot = {
  type: 'snapshot',
  hasMore: false,
  records: [
    { type: 'event', event: { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } } },
    { type: 'event', event: { type: 'user/message', seq: 2, time: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } } },
    { type: 'event', event: { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '我是你的编码助手' }] } } } },
  ],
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
  useCallback: (fn) => fn,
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
const baseline = {
  type: 'baseline',
  value: {
    items: [{ workspaceId: 'w1', path: workspacePath, title: 'default-workspace', sessionIds: ['s1'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  },
}
/** 同一台替身：工作区流吐 baseline，`session/follow` 吐会话快照。 */
const sseFetch = async (url) => {
  const frame = String(url).includes('session%2Ffollow') ? snapshot : baseline
  let sent = false
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined }
          sent = true
          return { done: false, value: new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`) }
        },
      }),
    },
  }
}

const sandbox = {
  window: { __ModuleLoader__: { load: (entry) => { captured = entry } }, addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 800 },
  console,
  setTimeout,
  clearTimeout,
  setInterval: () => ({ unref: () => {} }),
  clearInterval: () => {},
  Promise,
  AbortController,
  URL,
  TextEncoder,
  TextDecoder,
  fetch: sseFetch,
  document: domStub,
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  require: (name) => (name === 'react' ? reactStub : undefined),
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'lib/client.js' })

const exportsObject = captured.factory((name) => {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require: ${name}`)
})

let capturedMain = null
const peers = [{ id: 'peer-1', name: 'tudou-doubao', host: '192.168.130.24', port: 62907 }]
const metadataCalls = []
const ctx = {
  get: (name) => (name === 'connection'
    ? {
        rpc: {
          call: async (_scope, endpoint, payload) => {
            if (endpoint === 'peers/list') return { ok: true, value: { peers } }
            if (endpoint === 'status') return { ok: true, value: { active: 'lan', listening: true, host: '0.0.0.0', port: 35776, addresses: ['192.168.130.45'], token: 't'.repeat(43), allowedCidrs: [] } }
            if (endpoint === 'gateway/status') return { ok: true, value: { enabled: false, downloaded: true, phase: 'off' } }
            if (endpoint === 'pin/list') return { ok: true, value: { pinned: [] } }
            if (endpoint === 'proxy' && payload?.method === 'session/list') return { ok: true, value: { result: { ok: true, value: sessionsPayload } } }
            if (endpoint === 'proxy' && payload?.method === 'session/projections') {
              return { ok: true, value: { result: { ok: true, value: { values: { title: '你好' } } } } }
            }
            // 元数据那一页在重会话上体积可达数 MB，代理通道会超时/超限 —— 这里直接抛错，正文不许受影响。
            if (endpoint === 'proxy' && payload?.method === 'session/events') {
              metadataCalls.push(payload)
              throw new Error('对端请求超时')
            }
            if (endpoint === 'diag') return { ok: true, value: {} }
            return { ok: true, value: {} }
          },
        },
      }
    : undefined),
  slots: {
    inject: (name, fn) => { fn(); return () => {} },
    register: (descriptor, renderFn) => {
      if (descriptor.name === 'main' && descriptor.key === exportsObject.PANEL_ID) capturedMain = renderFn
      return () => {}
    },
  },
  effect: () => () => {},
  on: () => () => {},
  logger: console,
}

exportsObject.apply(ctx)

async function settle(renderFn, passes = 24) {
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

if (capturedMain === null) throw new Error('没有捕获到 main 面板渲染函数')
await settle(() => capturedMain())

let tree = await settle(capturedMain)
const enterButton = nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === '会话')[0]
if (enterButton === undefined) throw new Error('管理页没有找到「会话」按钮')
enterButton.props.onClick()
tree = await settle(capturedMain)

let texts = textOf(tree)
check('子代理会话不进树', texts.includes('You are the skill expert') === false)
check('普通会话仍在树里', texts.includes('你好'))

const row = nodesWhere(tree, (node) => node.props?.['data-rp-row'] === 'session' && textOf(node.props?.children).join('').includes('你好'))[0]
if (row === undefined) throw new Error('没有找到「你好」会话行')
row.props.onClick({ stopPropagation: () => {} })
tree = await settle(capturedMain, 40)
texts = textOf(tree)
equal('元数据调用确实发生过（并失败了）', metadataCalls.length, 1)
check('正文未空白', texts.includes('这条会话没有可读的文本消息') === false)
check('首帧到达后不再挂「正在加载会话…」', texts.includes('正在加载会话…') === false)
equal('历史边缘只出一句结论（加载更早/已到开头）',
  ['加载更早的消息', '已到会话开头'].filter((label) => texts.includes(label)).length, 1)
check('正文含用户输入', texts.includes('你好'))
check('正文含助手回复', texts.includes('我是你的编码助手'))
finish()
