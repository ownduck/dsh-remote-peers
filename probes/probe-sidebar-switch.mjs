// 冒烟：左栏「本机端」条目、footer 的端切换入口、以及「停在端页时接管 sidebar.workspaces」。
// 用迷你 React 驱动插件 client：先让主面板渲染一轮把镜像填上，再切端、检查接管与还原。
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

/** 端清单：`peer-1` 钉在左栏，`peer-2` 只出现在底部切换器里。 */
const peers = [
  { id: 'peer-1', name: 'CHINAMI-GMLCIL5', host: '127.0.0.1', port: 20009, via: 'gateway', gateway: { vip: '10.126.126.166', port: 20166 } },
  { id: 'peer-2', name: 'nvidia', host: '127.0.0.1', port: 20008, via: 'gateway', gateway: { vip: '10.126.126.8', port: 20008 } },
]
const sessionsPayload = {
  items: [
    { sessionId: 's1', cwd: 'C:\\work\\a', updatedAt: 100, projections: { values: { title: 'Chief' } } },
    { sessionId: 's2', cwd: 'C:\\work\\b', updatedAt: 200, projections: { values: { title: '豆包组图批次生成' } } },
    { sessionId: 's3', cwd: 'C:\\work\\c', updatedAt: 300, projections: { values: { title: '安装 dsh 远程对等插件' } } },
  ],
}

/**
 * 迷你 React：每个「根组件」一套 hook 存储（真实 React 里每个实例本来就独立，
 * 而这里要先后渲染主面板、footer、侧栏三个根，共用一套会把状态串到一起）。
 */
const stores = new Map()
let activeStore = null
const storeOf = (key) => {
  if (!stores.has(key)) stores.set(key, { cells: [], cursor: 0, pending: [], dirty: false })
  return stores.get(key)
}
const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right)
  && left.length === right.length && left.every((item, index) => Object.is(item, right[index]))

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
    const store = activeStore
    const index = store.cursor++
    if (!(index in store.cells)) store.cells[index] = typeof initial === 'function' ? initial() : initial
    const set = (value) => {
      const next = typeof value === 'function' ? value(store.cells[index]) : value
      if (Object.is(next, store.cells[index])) return
      store.cells[index] = next
      store.dirty = true
    }
    return [store.cells[index], set]
  },
  useEffect: (fn, deps) => {
    const store = activeStore
    const index = store.cursor++
    const previous = store.cells[`deps-${index}`]
    if (Array.isArray(deps) && sameDeps(previous, deps)) return
    store.cells[`deps-${index}`] = deps
    store.pending.push(fn)
  },
  useCallback: (fn, deps) => {
    const store = activeStore
    const index = store.cursor++
    const previous = store.cells[`cb-${index}`]
    if (Array.isArray(deps) && previous !== undefined && sameDeps(previous.deps, deps)) return previous.fn
    store.cells[`cb-${index}`] = { fn, deps }
    return fn
  },
  useRef: (value) => {
    const store = activeStore
    const index = store.cursor++
    if (!(index in store.cells)) store.cells[index] = { current: value }
    return store.cells[index]
  },
}

let captured = null
const domStub = {
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, textContent: '', setAttribute: () => {} }),
  head: { appendChild: () => {} },
  body: { appendChild: () => {} },
  documentElement: { style: {} },
}
const sandbox = {
  window: { __ModuleLoader__: { load: (entry) => { captured = entry } }, addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 800 },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Promise,
  AbortController,
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  document: domStub,
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  innerWidth: 1200,
  innerHeight: 800,
  /** 工作区流（`workspace/follow`）给一帧 baseline，其余流（会话流/审批流）直接结束。 */
  fetch: async (url) => {
    const workspaceFrame = String(url).includes('follow')
      ? `data: ${JSON.stringify({
        type: 'baseline',
        value: {
          items: [{ workspaceId: 'w1', title: '默认工作区', path: 'C:\\work', sessionIds: ['s1', 's2', 's3'] }],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      })}\n\n`
      : ''
    let sent = false
    return {
      ok: true,
      status: 200,
      body: { getReader: () => ({ read: async () => (sent ? { done: true, value: undefined } : (sent = true, { done: false, value: new TextEncoder().encode(workspaceFrame) })) }) },
      text: async () => '',
      json: async () => ({}),
    }
  },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  require: (name) => (name === 'react' ? reactStub : undefined),
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'lib/client.js' })
const exportsObject = captured.factory((name) => {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require: ${name}`)
})

/** 注册记录：descriptor 原样存下，dispose 时标脏，用来断言「切回来以后真的注销了」。 */
const registrations = []
const slotNames = []
const selectedPanels = []
/** `session/events` 的目标会话：点节点行后到底进了哪一条，就看这里。 */
const openCalls = []
let activePanelId = 'conversation'
const panelListeners = new Set()
const notifyPanel = () => { for (const fn of [...panelListeners]) fn() }

const layout = {
  selectPanel: (id) => { selectedPanels.push(id) },
  panelInfo: {
    getSnapshot: () => ({ activePanelId }),
    subscribe: (fn) => { panelListeners.add(fn); return () => panelListeners.delete(fn) },
  },
}

const ctx = {
  get: (name) => {
    if (name === 'layout') return layout
    if (name !== 'connection') return undefined
    return {
      rpc: {
        call: async (_scope, endpoint, payload) => {
          if (endpoint === 'peers/list') return { ok: true, value: { peers } }
          if (endpoint === 'pin/list') return { ok: true, value: { pinned: ['peer-1'] } }
          if (endpoint === 'status') return { ok: true, value: { active: 'gateway', version: '0.3.324', listening: true, host: '0.0.0.0', port: 20101, listenError: '', addresses: ['10.126.126.1'], token: 't'.repeat(43), allowedCidrs: [] } }
          if (endpoint === 'proxy' && String(payload?.method ?? '') === 'session/list') {
            return { ok: true, value: { result: { ok: true, value: sessionsPayload } } }
          }
          if (endpoint === 'proxy' && String(payload?.method ?? '') === 'session/events') {
            const sessionId = payload?.payload?.args?.request?.address?.sessionId
            if (typeof sessionId === 'string') openCalls.push(sessionId)
            return { ok: true, value: { result: { ok: true, value: { records: [] } } } }
          }
          return { ok: true, value: {} }
        },
      },
    }
  },
  slots: {
    inject: (name, fn) => {
      slotNames.push(name)
      const result = fn()
      // 主体的 `inject` 也接受生成器：这里与它一样逐条注册。
      if (result !== undefined && typeof result[Symbol.iterator] === 'function' && typeof result !== 'function') {
        for (const item of result) void item
        return () => {}
      }
      return typeof result === 'function' ? result : () => {}
    },
    register: (descriptor, renderFn) => {
      const record = { descriptor, renderFn, disposed: false }
      registrations.push(record)
      return () => {
        record.disposed = true
        registrations.splice(registrations.indexOf(record), 1)
      }
    },
  },
  effect: () => () => {},
  on: () => () => {},
  logger: console,
}

exportsObject.apply(ctx)
// 左栏端行由 `peers/list + pin/list` 的 Promise 回调注册，先等它落地再看注册顺序。
await new Promise((resolve) => setTimeout(resolve, 20))

async function settle(key, renderFn, passes = 12) {
  const store = storeOf(key)
  let tree = null
  for (let pass = 0; pass < passes; pass += 1) {
    store.dirty = false
    store.cursor = 0
    store.pending = []
    activeStore = store
    tree = renderFn()
    for (const effect of store.pending) effect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!store.dirty) break
  }
  return tree
}

const findReg = (name, extra = () => true) => registrations.find((item) => item.descriptor.name === name && extra(item.descriptor))
const findButton = (tree, label) => nodesWhere(tree, (node) => node.type === 'button'
  && textOf(node.props?.children).join('').trim() === label)[0]

/** 先让「远程端」主面板渲染一轮：它会把 peerId / 会话清单镜像到侧栏。 */
const mainReg = findReg('main', (descriptor) => descriptor.key === exportsObject.PANEL_ID)
check('注册了「远程端」的 main 面板', mainReg !== undefined)
/** 侧栏的镜像来自某个端的主面板，所以这里渲染节点面板（带 focusPeer）才会真的列会话。 */
const peerMainReg = findReg('main', (descriptor) => descriptor.key === `remote-peers:peer-1`)
check('注册了 CHINAMI 的主面板', peerMainReg !== undefined)
const mainTree = await settle('peer-main', () => peerMainReg.renderFn())
/** 端页现在只有「访问」「观看」两页：默认落在访问，会话不在这里列（会话走左栏树）。 */
const mainTexts = textOf(mainTree).join('')
check('端页标签只剩访问与观看', mainTexts.includes('观看') && mainTexts.includes('访问'))
check('端页不再有会话页', mainTexts.includes('工作区 → 会话') === false)

// ── 点一级节点行：不再停在详情页，直接进这个端的会话 ──────────────────────────
selectedPanels.length = 0
openCalls.length = 0
const peerRowGlyph = { getAttribute: () => 'peer-1' }
const fakeButton = {
  querySelector: (selector) => (selector === '[data-rp-local]' ? null : peerRowGlyph),
}
/** 「本机端」那一行：按钮里带 `[data-rp-local]`，没有节点 id。 */
const fakeLocalButton = { querySelector: (selector) => (selector === '[data-rp-local]' ? {} : null) }
const fakePeerRow = { target: { closest: () => fakeButton } }
equal('点左栏整行命中这个端的入口', exportsObject.handlePeerRowClick(fakePeerRow), true)
equal('点整行仍切到这个端', selectedPanels[0], 'remote-peers:peer-1')
await settle('peer-main', () => peerMainReg.renderFn())
check('没有记录时直接进列表第一条会话', openCalls.at(-1) === 's1')

// ── 左栏条目：远程端 → 本机端 → 各端 ────────────────────────────────────────────
const localRow = findReg('sidebar.panellist', (descriptor) => descriptor.id === 'conversation')
check('本机端条目已注册', localRow !== undefined)
equal('本机端条目标题', typeof localRow?.descriptor.label === 'function' ? localRow.descriptor.label() : localRow?.descriptor.label, '本机端')
const ordered = registrations
  .filter((item) => item.descriptor.name === 'sidebar.panellist')
  .sort((left, right) => left.descriptor.order - right.descriptor.order)
  .map((item) => item.descriptor.id)
equal('一级顺序：远程端 → 本机端 → 端行', ordered.join(' > '), 'remote-peers > conversation > remote-peers:peer-1')
check('本机端用的是主体原生 main 键（点它即回本机会话）', localRow?.descriptor.id === 'conversation')

// ── footer 与浮层 ──────────────────────────────────────────────────────────────
check('底部有端切换入口', findReg('sidebar.footer.action') !== undefined)
check('浮层挂在 shell.overlay', findReg('shell.overlay') !== undefined)
const footerTree = await settle('footer', () => findReg('sidebar.footer.action').renderFn({ wide: true }))
check('底部按钮显示「本机端」', textOf(footerTree).join('').includes('本机端'))

// ── 接管 / 还原 ────────────────────────────────────────────────────────────────
/** 前面点过端行，左栏已归这个端；先点「本机端」把它交还，再看基线。 */
exportsObject.handlePeerRowClick({ target: { closest: () => fakeLocalButton } })
check('本机态不接管工作区', findReg('sidebar.workspaces') === undefined)
activePanelId = 'remote-peers:peer-1'
notifyPanel()
const takeover = findReg('sidebar.workspaces')
check('停在端页时接管工作区', takeover !== undefined)
equal('接管用的是遮蔽优先级', takeover?.descriptor.priority, -10)

const sideTree = await settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
const sideTexts = textOf(sideTree)
check('侧栏标题是「工作区」', sideTexts.includes('工作区'))
check('区域头左侧显示端名（没有备注时用名字）', sideTexts.includes('CHINAMI-GMLCIL5'))
check('工作区基线到了就按工作区分组（标题照对端投影）', sideTexts.includes('默认工作区'))
check('会话行来自主面板镜像（Chief）', sideTexts.some((item) => item.includes('Chief')))
check('会话行来自主面板镜像（豆包组图批次生成）', sideTexts.some((item) => item.includes('豆包组图批次生成')))

// ── 版式：照原生 Rows.module.css 的左边距、字号、组内行距 ──────────────────────
/** 工作区行是 `div[role=button]`（原生同款：行里要嵌「⋯ / 新会话」两枚子按钮，不能用 `<button>`）。 */
const sideFolderRow = nodesWhere(sideTree, (node) => node.props?.['data-rp-row'] === 'folder'
  && node.props?.role === 'button')[0]
equal('工作区行左边距 = 9（12 - 3，未缩进）', sideFolderRow?.props?.style?.paddingLeft, 9)
const folderActions = nodesWhere(sideFolderRow, (node) => node.props?.['data-rp-actions'] !== undefined)[0]
check('工作区行带悬停动作列（原生 `.rowActions`）', folderActions !== undefined)
const folderActionLabels = nodesWhere(folderActions, (node) => node.type === 'button')
  .map((node) => String(node.props?.['aria-label'] ?? ''))
check('动作列两枚钮：工作区菜单 + 新会话', folderActionLabels.includes('工作区菜单')
  && folderActionLabels.includes('新会话'))
check('「⋯」菜单钮带锚点标记（外部点击据此判在不在浮层里）',
  nodesWhere(sideFolderRow, (node) => node.props?.['data-rp-ws-anchor'] !== undefined).length > 0)

/** 点「⋯」→ 菜单 →「重命名」→ 对话框：与原生 `WorkspaceBrowser` 同一条路径。 */
const clickOn = (rect) => ({ stopPropagation: () => {}, currentTarget: { getBoundingClientRect: () => rect } })
nodesWhere(sideTree, (node) => node.type === 'button' && node.props?.['aria-label'] === '工作区菜单')[0]
  ?.props?.onClick?.(clickOn({ bottom: 100, top: 80, left: 40, right: 120 }))
const wsMenuTree = await settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
check('点「⋯」弹出「重命名」菜单项', textOf(wsMenuTree).join('').includes('重命名'))
nodesWhere(wsMenuTree, (node) => node.props?.role === 'menuitem')[0]?.props?.onClick?.()
const renameTree = await settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
const renameInput = nodesWhere(renameTree, (node) => node.props?.['aria-label'] === '工作区名称')[0]
check('点「重命名」弹出对话框，且预填当前名字',
  textOf(renameTree).join('').includes('重命名工作区') && renameInput?.props?.value === '默认工作区')
findButton(renameTree, '取消')?.props?.onClick?.()
const renameClosed = await settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
check('点「取消」关掉对话框', textOf(renameClosed).join('').includes('重命名工作区') === false)

/** 菜单 →「删除工作区」→ 确认对话框（说明后果，且取消能关）。 */
const openWsMenu = async () => {
  nodesWhere(sideTree, (node) => node.type === 'button' && node.props?.['aria-label'] === '工作区菜单')[0]
    ?.props?.onClick?.(clickOn({ bottom: 100, top: 80, left: 40, right: 120 }))
  return settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
}
const dangerTree = await openWsMenu()
const dangerItem = nodesWhere(dangerTree, (node) => node.props?.role === 'menuitem'
  && textOf(node.props?.children).join('').includes('删除工作区'))[0]
check('菜单里「删除工作区」在分隔线之后、且是危险色',
  dangerItem !== undefined && String(dangerItem.props?.style?.color ?? '').includes('state-error-primary')
  && nodesWhere(dangerTree, (node) => node.props?.role === 'separator').length === 1)
dangerItem?.props?.onClick?.()
const deleteTree = await settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
const deleteTexts = textOf(deleteTree).join('')
check('点「删除工作区」弹出确认对话框，并说明只移出列表、会话落到「未分组」',
  deleteTexts.includes('删除工作区') && deleteTexts.includes('未分组')
  && nodesWhere(deleteTree, (node) => node.type === 'button'
    && textOf(node.props?.children).join('').trim() === '删除工作区').length === 1)
findButton(deleteTree, '取消')?.props?.onClick?.()
const deleteClosed = await settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
check('点「取消」关掉删除对话框', textOf(deleteClosed).join('').includes('未分组') === false)
const sideSessionRow = nodesWhere(sideTree, (node) => node.type === 'button'
  && String(node.props?.style?.paddingLeft) === '31')[0]
check('会话行左边距 = 9 + 16 图标槽 + 6 间距（与工作区标题左对齐）', sideSessionRow !== undefined)
const sideTitleNode = nodesWhere(sideSessionRow, (node) => node.props?.style?.fontSize === 14)[0]
equal('会话标题 14px / 20 行高（原生 `.title`）', sideTitleNode?.props?.style?.lineHeight, '20px')
const sideTimeNode = nodesWhere(sideSessionRow, (node) => node.props?.style?.fontSize === 10)[0]
check('时间 10px 小字（原生 `.time`）', sideTimeNode !== undefined)
check('组内行距 2px（原生 `.groupSection > * + *`）',
  nodesWhere(sideTree, (node) => node.props?.style?.gap === 2).length > 0)
check('树不自己滚动/限高（原生 listArea 交给整段侧栏滚）',
  nodesWhere(sideTree, (node) => node.props?.style?.overflow === 'visible').length > 0
  && nodesWhere(sideTree, (node) => node.props?.style?.overflowY === 'auto').length === 0)
equal('行底显式透明（不然每行都像 hover）', sideSessionRow?.props?.style?.background, 'transparent')
check('当前会话用 data-rp-current，不连带亮出动作列',
  nodesWhere(sideTree, (node) => node.props?.['data-rp-row'] === 'session'
    && node.props?.['data-rp-open'] === 'true').length === 0)

selectedPanels.length = 0
const sessionRow = nodesWhere(sideTree, (node) => node.type === 'button'
  && textOf(node.props?.children).join('').startsWith('Chief'))[0]
check('找到会话行按钮', sessionRow !== undefined)
sessionRow?.props?.onClick?.()
equal('点会话行切到该端', selectedPanels[0], 'remote-peers:peer-1')

// ── 记忆：这次打开过的会话成为「最后打开过的那条」，再点节点行优先回到它 ──────────
openCalls.length = 0
exportsObject.requestOpenSession('remote-peers:peer-1', 's2')
await settle('peer-main', () => peerMainReg.renderFn())
check('点树上的会话行打开的是那一条', openCalls.at(-1) === 's2')
openCalls.length = 0
exportsObject.handlePeerRowClick(fakePeerRow)
await settle('peer-main', () => peerMainReg.renderFn())
check('有记录时点节点行回到最后打开过的会话', openCalls.at(-1) === 's2')

// ── 视图选项：按钮 + 菜单 + 选项真的作用到树上 ─────────────────────────────────
const viewReg = findReg('shell.overlay', (descriptor) => descriptor.id === 'remote-peers-view')
check('视图选项菜单挂在 shell.overlay', viewReg !== undefined)
const viewButton = nodesWhere(sideTree, (node) => node.type === 'button'
  && node.props?.['aria-label'] === '视图选项')[0]
check('侧栏头有视图选项按钮', viewButton !== undefined)
viewButton?.props?.onClick?.({
  currentTarget: { getBoundingClientRect: () => ({ top: 40, bottom: 68, left: 200, right: 228 }) },
})
const menuTree = await settle('view-menu', () => viewReg.renderFn())
const menuTexts = textOf(menuTree)
check('菜单列出三组（分组方式 / 排序方式 / 筛选会话）',
  ['分组方式', '排序方式', '筛选会话'].every((label) => menuTexts.includes(label)))
check('菜单项齐全（三项分组 / 两项排序 / 三项筛选）',
  ['按工作区', '按工作区树', '单列表', '手动排序', '最近更新', '隐藏已归档', '全部对话（显示已归档）', '仅显示已归档']
    .every((label) => menuTexts.includes(label)))
const checkedItems = nodesWhere(menuTree, (node) => node.props?.['aria-checked'] === 'true')
  .map((node) => textOf(node.props?.children).join('').trim())
equal('默认勾选：按工作区 / 手动排序 / 隐藏已归档',
  checkedItems.join('|'), '按工作区|手动排序|隐藏已归档')
findButton(menuTree, '单列表')?.props?.onClick?.()
const flatTree = await settle('sidebar', () => takeover.renderFn({ wide: true, expandSidebar: () => {} }))
const flatTexts = textOf(flatTree)
check('选「单列表」后区域头改成「会话」', flatTexts.includes('会话') && !flatTexts.includes('工作区'))
check('单列表里没有工作区行', !flatTexts.includes('默认工作区'))
check('单列表里会话行照常渲染', flatTexts.some((item) => item.includes('Chief')))

/** 点「本机端」行：不拦截原生切换，左栏交还原生工作区浏览器。 */
equal('点「本机端」行不拦截原生切换',
  exportsObject.handlePeerRowClick({ target: { closest: () => fakeLocalButton } }), false)

activePanelId = 'conversation'
notifyPanel()
check('切回本机后接管已注销', takeover?.disposed === true)
check('切回本机后原生工作区接手（当前没有我们的注册）', findReg('sidebar.workspaces') === undefined)
/** 就在会话面板上：从端里点开会话（主面板换成 conversation）左栏不该跟着退出。 */
check('端里点开会话后左栏仍归这个端', (() => {
  activePanelId = 'remote-peers:peer-1'
  notifyPanel()
  const before = findReg('sidebar.workspaces') !== undefined
  activePanelId = 'conversation'
  notifyPanel()
  return before && findReg('sidebar.workspaces') !== undefined
})())
check('接管期间也会随端切换保留（重新进入端页可再接管）', (() => {
  activePanelId = 'remote-peers:peer-1'
  notifyPanel()
  const again = findReg('sidebar.workspaces') !== undefined
  exportsObject.handlePeerRowClick({ target: { closest: () => fakeLocalButton } })
  return again
})())

// ── 底部切换器：切到没钉在左栏的端 ───────────────────────────────────────────────
selectedPanels.length = 0
const footerOpenTree = await settle('footer-open', () => findReg('sidebar.footer.action').renderFn({ wide: true }))
footerOpenTree?.props?.onClick?.({
  currentTarget: { getBoundingClientRect: () => ({ top: 700, bottom: 728, left: 200, right: 300, width: 100 }) },
})
const switchOverlayReg = findReg('shell.overlay', (descriptor) => descriptor.id === 'remote-peers-switch')
check('底部切换器浮层已注册', switchOverlayReg !== undefined)
const overlayTree = await settle('switch-overlay', () => switchOverlayReg.renderFn({ layout }))
check('浮层列出没钉的端（nvidia）', textOf(overlayTree).join('').includes('nvidia'))
findButton(overlayTree, 'nvidia')?.props?.onClick?.()
equal('点没钉的端也能切过去', selectedPanels.at(-1), 'remote-peers:peer-2')
check('没钉的端一开始就有主面板（底部切换器里谁都能进）',
  findReg('main', (descriptor) => descriptor.key === 'remote-peers:peer-2') !== undefined)
check('没钉的端不在左栏一级（pin 只管那一行）', ordered.join(' > ').includes('peer-2') === false)
check('切到没钉的端后左栏也接管',
  findReg('sidebar.workspaces', (descriptor) => descriptor.priority === -10) !== undefined)

/** 刚切到 nvidia、镜像还停在 peer-1：画骨架，不画上一个端的旧树，也不画「暂无会话」。 */
const pendingTree = await settle('sidebar-pending', () => findReg('sidebar.workspaces', (descriptor) => descriptor.priority === -10)
  .renderFn({ wide: true, expandSidebar: () => {} }))
const pendingTexts = textOf(pendingTree).join('')
check('新端清单还没到时不画「暂无会话」', pendingTexts.includes('暂无会话') === false)
check('新端清单还没到时画骨架', nodesWhere(pendingTree, (node) => node.props?.['data-rp-skeleton'] !== undefined).length >= 5)
check('区域头已换成新端名', pendingTexts.includes('nvidia'))

finish()


