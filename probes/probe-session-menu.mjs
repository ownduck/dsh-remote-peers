// 冒烟：左栏会话树的水位（展开其余 N 个会话 / 收起）与行上的归档 / 置顶图标钮。
// 用与 probe-render-page.mjs 相同的最小 React 驱动 lib/client.js，只换数据与断言。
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

const workspacePath = 'C:\\Users\\Administrator\\Documents\\vertax-work\\default-workspace'
const sessionsPayload = {
  items: Array.from({ length: 7 }, (_, index) => ({
    sessionId: `s${index + 1}`,
    cwd: workspacePath,
    updatedAt: 100 + index,
    projections: { values: { title: `会话${index + 1}` } },
  })),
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
const baseline = {
  type: 'baseline',
  value: {
    items: [{ workspaceId: 'w1', path: workspacePath, title: 'default-workspace', sessionIds: ['s1', 's2', 's3', 's4', 's5', 's6', 's7'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  },
}
/** 网关 SSE 的替身：先吐一帧 baseline，然后结束流。 */
const sseFetch = async () => {
  let sent = false
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined }
          sent = true
          return { done: false, value: new TextEncoder().encode(`data: ${JSON.stringify(baseline)}\n\n`) }
        },
      }),
    },
  }
}

const diagCalls = []
/** 走代理的 RPC（置顶 / 归档这类对端请求都从这里出）。 */
const proxyCalls = []
const sandbox = {
  window: { __ModuleLoader__: { load: (entry) => { captured = entry } }, addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 800 },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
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
let capturedSidebar = null
const selectedPanels = []
const peers = [{ id: 'peer-1', name: 'tudou-doubao', host: '127.0.0.1', port: 20009, via: 'gateway', gateway: { vip: '10.126.126.9', port: 20009 }, token: '' }]
/** 主体的 `layout` 服务：当前面板就是这个端，插件才会接管左栏工作区块。 */
const layoutStub = {
  panelInfo: { getSnapshot: () => ({ activePanelId: `${exportsObject.PANEL_ID}:peer-1` }), subscribe: () => () => {} },
  selectPanel: (key) => selectedPanels.push(key),
}
const ctx = {
  get: (name) => (name === 'layout'
    ? layoutStub
    : (name === 'connection'
      ? {
          rpc: {
            call: async (_scope, endpoint, payload) => {
              if (endpoint === 'peers/list') return { ok: true, value: { peers } }
              // 左栏行只有钉住的端才注册：固定这一个，才拿得到该端自己的 main 面板。
              if (endpoint === 'pin/list') return { ok: true, value: { pinned: ['peer-1'] } }
              if (endpoint === 'status') return { ok: true, value: { active: 'gateway', version: '0.3.324', listening: true, host: '0.0.0.0', port: 20101, listenError: '', addresses: ['10.126.126.1'], token: 't'.repeat(43), allowedCidrs: [] } }
              if (endpoint === 'gateway/status') return { ok: true, value: { enabled: true, downloaded: true, phase: 'running', vip: '10.126.126.1', networkName: 'dsh-remote-probe', online: [], code: '' } }
              // api.call 返回 Host 的 value；client 侧再从 value.result 里解对端信封（envelopeOf）。
              if (endpoint === 'proxy' && payload?.method === 'session/list') return { ok: true, value: { result: { ok: true, value: sessionsPayload } } }
              if (endpoint === 'proxy') { proxyCalls.push(payload); return { ok: true, value: { result: { ok: true, value: {} } } } }
              if (endpoint === 'diag') { diagCalls.push(payload); return { ok: true, value: {} } }
              return { ok: true, value: {} }
            },
          },
        }
      : undefined)),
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
      if (descriptor.name === 'sidebar.workspaces') capturedSidebar = renderFn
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

// 文件头注释：会话树已从端页搬到左栏（`sidebar.workspaces` 槽位），这里只差这一步驱动。
await settle(() => (capturedMain === null ? null : capturedMain()))
if (capturedMain === null) throw new Error('没有捕获到 main 面板渲染函数')
if (capturedPeerMain === null) throw new Error('没有捕获到端主面板渲染函数')
if (capturedSidebar === null) throw new Error('插件没有接管左栏工作区块')

/* 端面板与侧栏共用同一套 hook 槽位：先让端面板把会话镜像喂给侧栏，再把它清空，单独渲染侧栏。 */
const settlePeer = (passes = 16) => settle(() => capturedPeerMain({ focusPeer: peers[0] }), passes)
await settlePeer()
await settlePeer()
await new Promise((resolve) => setTimeout(resolve, 20))
cells = []

/** 侧栏只读端面板发布的镜像（`SidebarMirror`），所以上面两步是它拿到数据的前提。 */
const settleSidebar = (passes = 16) => settle(() => capturedSidebar({ wide: true }), passes)

let tree = await settleSidebar()
let texts = textOf(tree)
equal('会话行被水位截断（只露 5 条）', texts.filter((text) => /^会话\d+$/u.test(text)).length, 5)
const overflowText = texts.find((text) => text.includes('展开其余')) ?? '缺失'
equal('溢出钮文案', overflowText, '展开其余 2 个会话')

const overflow = nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').includes('展开其余'))[0]
if (overflow !== undefined) {
  // 溢出钮与它上面那条会话行同一起点，否则整行会右移一截。
  const firstRow = nodesWhere(tree, (node) => node.props?.['data-rp-row'] === 'session')[0]
  equal('溢出钮与会话行同缩进', overflow.props.style?.paddingLeft, firstRow?.props?.style?.paddingLeft)
}
check('找到了溢出钮', overflow !== undefined)
if (overflow !== undefined) {
  overflow.props.onClick()
  tree = await settleSidebar()
  texts = textOf(tree)
  equal('展开后七条全在', texts.filter((text) => /^会话\d+$/u.test(text)).length, 7)
  check('出现「收起」', texts.includes('收起'))
}

// 会话行没有「⋯」菜单（重命名已整块删除），只在 hover 时给两枚图标钮：归档 / 置顶。
// 工作区行的「⋯」是另一回事（原生就有，见 probe-sidebar-switch），这里只看会话行。
check('会话行上不再挂「⋯」菜单', nodesWhere(tree, (node) => node.props?.['data-rp-row'] === 'session')
  .every((row) => nodesWhere(row, (child) => child.type === 'button'
    && textOf(child.props?.children).join('').trim() === '⋯').length === 0))
const ellipsisTexts = ['置顶会话', '重命名', '复制 Session ID', '归档会话'].filter((label) => texts.includes(label))
equal('菜单项已随之删除', ellipsisTexts.length, 0)

const archiveButtons = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '归档会话')
const pinButtons = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '置顶会话')
equal('每条会话行各有一枚归档钮', archiveButtons.length, 7)
equal('每条会话行各有一枚置顶钮', pinButtons.length, 7)

proxyCalls.length = 0
archiveButtons[0].props.onClick({ stopPropagation: () => {} })
tree = await settleSidebar()
equal('点归档真的请求对端', proxyCalls.filter((payload) => payload?.method === 'workspace/archiveSession').length, 1)
equal('归档带的是这条会话 id', proxyCalls[0]?.payload?.args?.request?.sessionId, 's1')
proxyCalls.length = 0
pinButtons[0].props.onClick({ stopPropagation: () => {} })
tree = await settleSidebar()
equal('点置顶真的请求对端', proxyCalls.filter((payload) => payload?.method === 'workspace/pinSession').length, 1)

// 点会话行：把这个端的面板选成当前面板，再让主面板打开这条会话（`requestOpenSession`）。
selectedPanels.length = 0
const rowButtons = nodesWhere(tree, (node) => node.props?.['data-rp-row'] === 'session')
rowButtons[0].props.onClick()
tree = await settleSidebar()
equal('点会话行会选中该端的面板', selectedPanels[0], `${exportsObject.PANEL_ID}:peer-1`)

equal('正常路径不触发排查上报', diagCalls.length, 0)

finish()
