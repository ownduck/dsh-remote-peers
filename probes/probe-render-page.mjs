// 冒烟：用最小 React（useState/useEffect 带 dep 比较 + 重渲染循环）驱动插件 client，
// 走一遍「管理页 → 点进入 → 远程端主界面 → 搜索/视图选项 → 返回列表」。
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

const peers = [{ id: 'peer-1', name: 'tudou-doubao', host: '192.168.130.24', port: 62907 }]
const sessionsPayload = {
  items: [
    { sessionId: 's1', cwd: 'C:\\work\\vertax\\a', updatedAt: 100, projections: { values: { title: 'Chief' } } },
    { sessionId: 's2', cwd: 'C:\\work\\batch\\b', updatedAt: 200, projections: { values: { title: '豆包组图批次生成' } } },
    { sessionId: 's3', cwd: 'C:\\work\\vertax\\c', updatedAt: 300, projections: { values: { title: '安装 dsh 远程对等插件' } } },
  ],
}

// 迷你 React：按 hook 序号存状态，effect 用 deps 比较，setState 触发下一轮渲染。
let cells = []
let cursor = 0
let pendingEffects = []
let dirty = false

const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => Object.is(item, right[index]))

const reactStub = {
  /** 类组件基类（错误边界用）：只保存 props，render 由子类实现。 */
  Component: class { constructor(props) { this.props = props } },
  createElement: (type, props, ...children) => {
    const merged = children.length === 0 ? props?.children : (children.length === 1 ? children[0] : children)
    const finalProps = { ...(props ?? {}), children: merged }
    if (typeof type === 'function') {
      // 类组件（错误边界）：按 React 的语义新建成实例再取 render 结果。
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
const sandbox = {
  window: { __ModuleLoader__: { load: (entry) => { captured = entry } }, addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 800 },
  console,
  setTimeout,
  clearTimeout,
  Promise,
  URL,
  TextEncoder,
  TextDecoder,
  fetch: () => Promise.reject(new Error('no network in probe')),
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
let capturedPeerMain = null
/** 记录每次 RPC 端点，用来断言「确认前没有真的动手」。 */
const rpcCalls = []
const ctx = {
  get: (name) => (name === 'connection'
    ? {
        rpc: {
          call: async (_scope, endpoint, payload) => {
            rpcCalls.push(endpoint)
            if (endpoint === 'peers/list') return { ok: true, value: { peers } }
            if (endpoint === 'status') {
              return { ok: true, value: { active: 'lan', listening: true, host: '0.0.0.0', port: 35776, addresses: ['192.168.130.45 en0'], token: 't'.repeat(43), allowedCidrs: ['192.168.0.0/16'] } }
            }
            if (endpoint === 'gateway/status') return { ok: true, value: { enabled: false, downloaded: true, phase: 'off' } }
            if (endpoint === 'ssh/status') {
              return { ok: true, value: { enabled: true, running: true, port: 36400, access: 'workspace', root: 'C:\\Users\\tester', error: '', addresses: ['192.168.130.45 en0'] } }
            }
            if (endpoint === 'ssh/peerStatus') {
              return { ok: true, value: { reachable: true, outdated: false, running: true, port: 36400 } }
            }
            if (endpoint === 'proxy' && payload?.method === 'session/list') return { ok: true, value: sessionsPayload }
            return { ok: true, value: {} }
          },
        },
      }
    : undefined),
  slots: {
    inject: (name, fn) => { fn(); return () => {} },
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

/** 跑若干轮渲染直到稳定（effect 里 await 出来的 setState 也算）。 */
async function settle(renderFn, passes = 12) {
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

const findButton = (tree, label) => nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === label)[0]

await settle(() => (capturedMain === null ? null : capturedMain()))
if (capturedMain === null) throw new Error('没有捕获到 main 面板渲染函数')

let tree = await settle(capturedMain)
let texts = textOf(tree)
/** 文本节点是整段字符串，子串判断必须逐个找；`Array#includes` 只做全等匹配。 */
const hasText = (needle, list = texts) => list.some((item) => String(item).includes(needle))
check('底部不再残留旧会话工具条（分组：工作区）', texts.includes('分组：工作区') === false)
check('连接方式块（局域网 / 跨域网关 / 单开关说明）', hasText('局域网') && hasText('跨域网关') && hasText('同一时间只启用一种连接方式'))
check('SSH 区域（节点 SSH / 状态 / 地址）', hasText('节点 SSH') && hasText('已开启') && hasText('192.168.130.45:36400'))
check('监听行不再带 0.0.0.0', !hasText('0.0.0.0:36400') && !hasText('0.0.0.0:35776'))
check('SSH 连接入口', hasText('连接'))
check('SSH 权限三档 + 本机用户', ['仅可查看', '工作区内修改', '完全权限'].every((label) => hasText(label)) && hasText('C:\\Users\\tester'))
check('SSH 说明文案已删', !hasText('文件通道只读') && !hasText('外部客户端') && !hasText('打开着：'))
const copyChips = nodesWhere(tree, (node) => node.type === 'button' && String(node.props?.['aria-label'] ?? '').startsWith('复制 '))
check('地址旁的复制按钮有 SSH 与局域网两处', copyChips.some((node) => String(node.props['aria-label']).includes('192.168.130.45:36400'))
  && copyChips.some((node) => String(node.props['aria-label']).includes('192.168.130.45:35776')))
const accessOn = nodesWhere(tree, (node) => node.type === 'button' && node.props?.children === '工作区内修改')[0]
check('当前权限为实心高亮', accessOn?.props?.style?.color === '#fff' && String(accessOn?.props?.style?.background).includes('business-primary'))
const accessOff = nodesWhere(tree, (node) => node.type === 'button' && node.props?.children === '仅可查看')[0]
check('非当前权限不置灰', accessOff?.props?.style?.color !== undefined && Number(accessOff?.props?.style?.opacity ?? 1) === 1)
check('两种方式的状态都在', hasText('已启用') && (hasText('内核已安装，未启用') || hasText('未启用')))
check('网关提示按已下载态给出', hasText('内核已就绪') && !hasText('内核是独立的一步'))

// 破坏性动作先确认：点「完全权限」只弹窗，不落盘。
rpcCalls.length = 0
findButton(tree, '完全权限').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('完全权限先弹确认', hasText('启用完全权限？'))
check('确认前没调接口', !rpcCalls.includes('ssh/access'))
findButton(tree, '启用完全权限').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('确认后才切档', rpcCalls.includes('ssh/access'))
// 一种开着时点另一种「启用」：等同于先关掉当前那一种，也要确认。
rpcCalls.length = 0
findButton(tree, '启用').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('切另一种先确认', hasText('切换到跨域网关？'))
check('未直接切换', !rpcCalls.includes('gateway/enable'))
findButton(tree, '取消').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)

// 关闭连接方式同样先确认。
rpcCalls.length = 0
findButton(tree, '关闭').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('关闭先弹确认', hasText('关闭局域网连接？') || hasText('关闭跨域网关？'))
check('确认前没调关闭接口', !rpcCalls.includes('lan/disable') && !rpcCalls.includes('gateway/disable'))
findButton(tree, '取消').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('取消后回到原状', !hasText('关闭局域网连接？') && !hasText('关闭跨域网关？'))

const enterButton = findButton(tree, '会话')
if (enterButton === undefined) throw new Error('管理页没有找到「会话」按钮')
enterButton.props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('进入后连接方式区收起', hasText('同一时间只启用一种连接方式') === false)
check('主界面含「返回节点列表」', texts.includes('返回节点列表'))
check('主界面含「会话」标题', texts.includes('会话'))
check('节点行只剩图钉/会话/删除（连接与检测改为图标）', texts.includes('检测') === false && texts.includes('连接') === false)

const peerTree = capturedPeerMain === null ? tree : await settle(capturedPeerMain)
check('focusPeer 主界面含「返回节点列表」', textOf(peerTree).includes('返回节点列表'))

// 搜索：点开后就地出现输入框，且只有一个取消钮
const searchButton = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '搜索')[0]
check('找到搜索按钮', searchButton !== undefined)
if (searchButton !== undefined) {
  // 先模拟 hover 出气泡，再点开输入框：气泡必须一起收掉
  searchButton.props.onMouseEnter?.({ currentTarget: { getBoundingClientRect: () => ({ left: 900, right: 928, bottom: 300 }) } })
  tree = await settle(capturedMain)
  const searchButtonNow = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '搜索')[0]
  searchButtonNow.props.onClick()
  tree = await settle(capturedMain)
  const inputs = nodesWhere(tree, (node) => node.type === 'input')
  const clears = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '取消搜索')
  const fieldWidth = nodesWhere(tree, (node) => typeof node.props?.style?.width === 'number' && node.props.style.width === 240)
  equal('搜索框只有一个', inputs.length, 1)
  equal('取消钮只有一个', clears.length, 1)
  equal('搜索框宽 240px', fieldWidth.length, 1)
  const hintAfterOpen = nodesWhere(tree, (node) => typeof node.props?.style?.background === 'string' && node.props.style.background.includes('tooltip'))
  check('点开搜索后气泡已消失', hintAfterOpen.length === 0)
  // 只按会话名称匹配（断言见 probe-search-title.mjs：搜 ch 只该出 Chief）
  inputs[0].props.onChange({ target: { value: 'ch' } })
  tree = await settle(capturedMain)
  const clearsAfter = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '取消搜索')[0]
  clearsAfter?.props.onClick()
  tree = await settle(capturedMain)
  clears[0]?.props.onClick()
  tree = await settle(capturedMain)
  equal('取消后搜索框消失', nodesWhere(tree, (node) => node.type === 'input').length, 0)
}

// tooltip：hover 图标钮出现原生深色气泡
const hoverTarget = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '视图选项')[0]
check('视图选项钮挂了 tooltip 的 hover 处理', hoverTarget !== undefined && typeof hoverTarget.props.onMouseEnter === 'function')
if (hoverTarget !== undefined && typeof hoverTarget.props.onMouseEnter === 'function') {
  hoverTarget.props.onMouseEnter({ currentTarget: { getBoundingClientRect: () => ({ left: 900, right: 928, bottom: 300 }) } })
  const hoverTree = await settle(capturedMain)
  const hintBoxes = nodesWhere(hoverTree, (node) => typeof node.props?.style?.background === 'string' && node.props.style.background.includes('tooltip'))
  equal('hover 后出现气泡节点', hintBoxes.length, 1)
  check('气泡文案含「视图选项」', textOf(hoverTree).includes('视图选项'))
}

// 视图选项浮层
const viewButton = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '视图选项')[0]
check('找到「视图选项」按钮', viewButton !== undefined)
if (viewButton !== undefined) {
  viewButton.props.onClick({ stopPropagation: () => {}, currentTarget: { getBoundingClientRect: () => ({ bottom: 100, right: 400 }) } })
  tree = await settle(capturedMain)
  const menuText = textOf(tree)
  check('浮层两段标题都在', ['分组方式', '筛选会话'].every((label) => menuText.includes(label)))
  check('浮层已无排序段', !menuText.includes('排序方式'))
  check('浮层六项都在', ['按工作区', '按工作区树', '单列表', '隐藏已归档', '全部对话（显示已归档）', '仅显示已归档'].every((label) => menuText.includes(label)))
}

// 返回节点列表
const backButton = findButton(tree, '返回节点列表')
check('找到「返回节点列表」按钮', backButton !== undefined)
if (backButton !== undefined) {
  backButton.props.onClick()
  tree = await settle(capturedMain)
  const backTexts = textOf(tree)
  check('返回后回到管理页', backTexts.some((item) => String(item).includes('同一时间只启用一种连接方式')))
  check('返回后不再有返回按钮', !backTexts.includes('返回节点列表'))
}

// 下载进度轮询是常驻的（真实环境也这么跑），检查点跑完直接汇总退出。
finish()
