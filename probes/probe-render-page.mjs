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
/** 记录 apply 时注入到 head 的样式（文件面板的 hover 下划线规则）。 */
const injectedStyles = []
const domStub = {
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, textContent: '', setAttribute: () => {} }),
  head: { appendChild: (node) => { injectedStyles.push(node) } },
  body: { appendChild: () => {} },
  documentElement: { style: {} },
}
const sandbox = {
  window: { __ModuleLoader__: { load: (entry) => { captured = entry } }, addEventListener: () => {}, removeEventListener: () => {}, innerWidth: 1200, innerHeight: 800 },
  console,
  setTimeout,
  clearTimeout,
  Promise,
  AbortController,
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  // 事件流：给一个立刻结束的空流，`loadSessions` 里挂流那一步就不会把已取到的会话清单丢掉。
  // 同时记下请求过的地址：文件面板预览取文本时走 `/api/remote-peers/sftp`。
  fetch: async (url) => {
    fetchedUrls.push(String(url))
    return {
      ok: true,
      status: 200,
      body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) },
      text: async () => 'hello\nworld',
      json: async () => ({}),
    }
  },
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
/** 文件管理面板的权限档与目录内容：由测试用例切换，模拟对端改权限/换目录。 */
const fm = { writable: true, access: 'workspace', path: '/' }

/** 记录每次 RPC 端点，用来断言「确认前没有真的动手」。 */
const rpcCalls = []
/** 记录每次列目录的路径，用来断言「首屏落在哪个目录」。 */
const listedPaths = []
/** 记录 `fetch` 请求过的地址（文件面板预览取文本走 sftp 路由）。 */
const fetchedUrls = []
/** 记录主面板选中变化（回到节点列表时应选中回「远程端」）。 */
const selectedPanels = []
const ctx = {
  get: (name) => {
    if (name === 'layout') return { selectPanel: (id) => { selectedPanels.push(id) } }
    return name === 'connection'
    ? {
        rpc: {
          call: async (_scope, endpoint, payload) => {
            rpcCalls.push(endpoint)
            if (endpoint === 'peers/list') return { ok: true, value: { peers } }
            // 左栏行只在固定名单里才注册：固定这一个，才拿得到该端自己的 main 面板。
            if (endpoint === 'pin/list') return { ok: true, value: { pinned: ['peer-1'] } }
            if (endpoint === 'status') {
              return { ok: true, value: { active: 'lan', listening: true, host: '0.0.0.0', port: 35776, addresses: ['192.168.130.45 en0'], token: 't'.repeat(43), allowedCidrs: ['192.168.0.0/16'] } }
            }
            if (endpoint === 'gateway/status') return { ok: true, value: { enabled: false, downloaded: true, phase: 'off' } }
            if (endpoint === 'ssh/status') {
              return { ok: true, value: { enabled: true, running: true, port: 36400, access: 'workspace', root: 'C:\\Users\\tester', error: '', addresses: ['192.168.130.45 en0'],
                channels: [
                  { id: 'ssh', label: 'SSH', hint: '远程命令与会话', state: 'on', detail: '端口 36400' },
                  { id: 'sftp', label: 'SFTP', hint: '文件浏览与上传下载', state: 'on', detail: '随 SSH 会话就绪' },
                ] } }
            }
            if (endpoint === 'ssh/peerStatus') {
              return { ok: true, value: { reachable: true, outdated: false, running: true, port: 36400 } }
            }
            if (endpoint === 'ssh/peerProbe') {
              return { ok: true, value: {
                reachable: true,
                running: true,
                usable: true,
                port: 36400,
                access: 'workspace',
                steps: [
                  { id: 'enabled', label: '对端已开启', state: 'ok', detail: '端口 36400' },
                  { id: 'hello', label: '命令通道', state: 'ok', detail: '12ms' },
                  { id: 'sftp', label: '文件通道', state: 'ok', detail: '' },
                  { id: 'sftp-hello', label: '目录读取', state: 'ok', detail: '/' },
                ],
              } }
            }
            // 转发请求：外层是 RPC 回执（`api.call` 检查 `ok`），里层才是对端的 RSH 信封（`envelopeOf` 解包）。
            if (endpoint === 'proxy' && String(payload?.method ?? '') === 'session/list') {
              return { ok: true, value: { result: { ok: true, value: sessionsPayload } } }
            }
            if (endpoint === 'ssh/connect') {
              return { ok: true, value: { sessionId: 'ssh-probe', peerId: 'peer-1', host: '127.0.0.1', port: 36400, fingerprint: 'SHA256:probe', access: fm.access, startedAt: 1 } }
            }
            if (endpoint === 'ssh/sftpRoots') {
              return { ok: true, value: { sessionId: 'ssh-probe', access: fm.access, platform: 'win32', writable: fm.writable, home: 'C:\\Users\\tester', layout: 'list', roots: [{ path: '/', label: 'C:\\Users\\tester' }], initial: '/' } }
            }
            if (endpoint === 'ssh/sftpList') {
              const path = String(payload?.path ?? '/')
              listedPaths.push(path)
              const entries = path === '/'
                ? [
                    { name: 'sub', path: '/sub', directory: true, size: 0, mtime: 1764000000000, mode: 0o040755 },
                    { name: 'readme.txt', path: '/readme.txt', directory: false, size: 17, mtime: 1764000000000, mode: 0o100644 },
                    { name: 'blob.bin', path: '/blob.bin', directory: false, size: 32768, mtime: 1764000000000, mode: 0o100644 },
                  ]
                : [{ name: 'note.txt', path: `${path}/note.txt`, directory: false, size: 6, mtime: 1764000000000, mode: 0o100644 }]
              return { ok: true, value: { sessionId: 'ssh-probe', path, parent: '/', access: fm.access, total: entries.length, offset: 0, entries, truncated: false } }
            }
            if (endpoint === 'ssh/close') return { ok: true, value: { closed: true } }
            return { ok: true, value: {} }
          },
        },
      }
    : undefined
  },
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
check('远程访问区域（远程访问 / 状态 / 地址）', hasText('远程访问') && hasText('已开启') && hasText('192.168.130.45:36400'))
check('通道状态单独一行且各自显示 SSH 与 SFTP', hasText('通道') && hasText('SSH 可用') && hasText('SFTP 可用'))
// 正常状态不带绿：绿只留给原来那枚「已开启」，通道胶囊一律中性。
// 悬停提示只在卡片给（短明细）；节点表那两条密排的 tag 不挂 title。
const channelPills = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
  && node.props.children.includes('SSH 可用'))
const cardPill = channelPills.find((node) => node.props?.title !== undefined)
const tablePill = channelPills.find((node) => node.props?.title === undefined)
check('正常通道不标绿、卡片悬停给短明细', cardPill !== undefined
  && !String(cardPill.props?.style?.color ?? '').includes('1a7f37')
  && String(cardPill.props?.title ?? '').length <= 20
  && String(cardPill.props?.title ?? '').includes('端口'))

// 节点表的「远程访问」列：点一次检测，结果落到那一格的通道状态上，不另画四步进度段。
const probeButton = nodesWhere(tree, (node) => node.type === 'button' && String(node.props?.title ?? '') === '检测远程访问')[0]
check('节点表里有「远程访问」列的检测钮', probeButton !== undefined)
if (probeButton !== undefined) {
  probeButton.props.onClick()
  tree = await settle(capturedMain)
  texts = textOf(tree)
  check('节点表不再画四步进度段', nodesWhere(tree, (node) => node.props?.style?.width === 14 && node.props?.style?.height === 3).length === 0)
  check('四步都通过时两条通道各自可用', hasText('SSH 可用') && hasText('SFTP 可用'))
  // 节点表那一格的 tag 不挂 alt：表格密排，hover 气泡反而挡字。
  const tablePills = nodesWhere(tree, (node) => node.props?.style?.height === 18
    && node.props?.title === undefined && Array.isArray(node.props?.children)
    && node.props.children.some((child) => typeof child === 'string' && child.startsWith('SSH ')))
  check('节点表的状态 tag 不挂 alt', tablePills.length >= 1)
}
check('监听行不再带 0.0.0.0', !hasText('0.0.0.0:36400') && !hasText('0.0.0.0:35776'))
check('SSH 连接入口', hasText('连接'))

// 「访问」：节点表里的入口把用户落到这个端的「访问」标签页，不再是弹窗。
const accessButton = findButton(tree, '访问')
check('节点行有「访问」按钮', accessButton !== undefined)
rpcCalls.length = 0
accessButton.props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('点「访问」落到节点页的访问标签', hasText('tudou-doubao')
  && nodesWhere(tree, (node) => node.props?.['data-rp-peer-tab'] === 'files' && String(node.props?.style?.background ?? '').includes('bg-base')).length === 1)
check('会话标签与访问标签并排', findButton(tree, '会话') !== undefined)
check('面板列出目录条目', hasText('readme.txt') && hasText('sub') && hasText('blob.bin'))
// 面包屑：分隔是图形箭头而不是「›」字符；当前层加粗且不可点。
check('面包屑不再用字符 ›', !texts.includes('›'))
// 工具栏只留「刷新」，且贴右；写入口（新建 / 上传 / 断开）都已从这里撤掉。
check('工具栏不再有写入口与断开', !hasText('上传文件') && !hasText('新建文件夹') && !hasText('断开'))
check('根目录不显示「上一级」', findButton(tree, '上一级') === undefined)
// 面包屑根显示对端绝对路径，而不是一个看不出位置的 `/`。
check('面包屑根显示对端绝对路径', texts.some((line) => line.includes('C:\\Users\\tester')))
// 超长路径靠省略号截断，悬停要有全文；宽度上限放到半行宽。
const crumbNode = nodesWhere(tree, (node) => typeof node.props?.['title'] === 'string' && node.props.title.includes('C:\\Users\\tester'))[0]
check('面包屑挂了完整路径的悬停提示', crumbNode !== undefined)
check('面包屑宽度最多半行', String(crumbNode?.props?.style?.maxWidth) === '100%'
  && nodesWhere(tree, (node) => String(node.props?.style?.maxWidth) === '50%').length > 0)
check('面包屑旁有复制路径入口', nodesWhere(tree, (node) => node.props?.['aria-label'] === '复制路径').length === 1)
// 复制图标要跟着路径，不能飘在行尾：它得是那串路径里最后一个元素。
check('复制图标跟在路径后面', nodesWhere(tree, (node) => Array.isArray(node.props?.children)
  && node.props.children[node.props.children.length - 1]?.props?.['aria-label'] === '复制路径').length === 1)
const copyPathButton = nodesWhere(tree, (node) => node.props?.['aria-label'] === '复制路径')[0]
check('复制图标的悬停文案就是「复制路径」', copyPathButton?.props?.title === '复制路径')
const refreshButton = findButton(tree, '刷新')
const toolbarRow = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
  && node.props.children.some((child) => child?.props?.children === '刷新'))[0]
check('刷新贴右', refreshButton !== undefined && toolbarRow !== undefined
  && toolbarRow.props.children.findIndex((child) => child?.props?.style?.flex === 1)
    < toolbarRow.props.children.findIndex((child) => child?.props?.children === '刷新'))
check('底栏写清范围与权限', hasText('可读写 · 默认工作区'))
check('行内不再挂操作钮', nodesWhere(tree, (node) => node.type === 'button' && ['下载', '位置', '改名', '删除'].includes(textOf(node.props?.children).join('').trim())).length === 0)
check('打开面板走的是建连 + 初始位置 + 列目录', rpcCalls.includes('ssh/connect') && rpcCalls.includes('ssh/sftpRoots') && rpcCalls.includes('ssh/sftpList'))

// 点目录行进入下一层：真的换了列目录请求，不是只改本地状态。
const dirButton = nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === 'sub')[0]
check('目录名是可点的', dirButton !== undefined)
if (dirButton !== undefined) {
  rpcCalls.length = 0
  dirButton.props.onClick()
  tree = await settle(capturedMain)
  texts = textOf(tree)
  check('进入子目录后列的是子目录内容', hasText('note.txt'))
  check('进入子目录重新问了列表', rpcCalls.includes('ssh/sftpList'))
  check('有上一层时「上一级」出现', findButton(tree, '上一级') !== undefined)
  // 两层以上才有分隔：箭头是 12px SVG，当前层是加粗的静态文案而不是按钮。
  check('面包屑分隔是图形箭头', nodesWhere(tree, (node) => node.type === 'svg'
    && node.props?.width === 12 && node.props?.viewBox === '0 0 16 16').length > 0)
  check('当前层加粗且不可点', nodesWhere(tree, (node) => node.type === 'span'
    && node.props?.style?.fontWeight === 600 && textOf(node.props?.children).join('').trim() === 'sub').length === 1)
}

// 刷新就地重读当前目录（工具栏没有断开入口后，连接由离开页面收掉）。
rpcCalls.length = 0
findButton(tree, '刷新').props.onClick()
tree = await settle(capturedMain)
check('刷新重新问了当前目录', rpcCalls.includes('ssh/sftpList') && listedPaths.includes('/sub'))

// 点文件：右侧出现预览侧栏，数据源是 SFTP 流，不是会话工作区那条 API。
const fileRow = nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === 'note.txt')[0]
check('文件名也是可点的', fileRow !== undefined)
if (fileRow !== undefined) {
  // hover 下划线交给浏览器原生 `:hover`：名字挂标记，规则在 apply 时注入 head。
  // 线画在底边上（`border-bottom`），因为名字带 `overflow: hidden`，`text-decoration` 会被裁掉。
  check('名字挂了 hover 标记', fileRow.props?.['data-rp-file-link'] === '')
  check('已注入 hover 下划线规则', injectedStyles.some((node) => String(node.textContent).includes('[data-rp-file-link]:hover')))
  check('注入的规则画的是细密虚线', injectedStyles.some((node) => String(node.textContent).includes('underline dotted')))
  // 行本身不带 hover 处理：鼠标只在行里、不在名字上时不该出现下划线。
  const rowVnode = nodesWhere(tree, (node) => node.type === 'tr' && textOf(node.props?.children).join('').includes('note.txt'))[0]
  check('行不接管 hover', rowVnode !== undefined && rowVnode.props?.onMouseEnter === undefined)

  fetchedUrls.length = 0
  fileRow.props.onClick()
  tree = await settle(capturedMain)
  texts = textOf(tree)
  check('点文件打开右侧预览', nodesWhere(tree, (node) => node.props?.['data-rp-preview'] === '').length === 1)
  check('预览正文取的是 sftp 地址', fetchedUrls.some((url) => String(url).includes('/api/remote-peers/sftp')))
  // 预览一开左栏变窄：标签从第一行右端挪到端名下面单独一行。
  const kidsList = (node) => {
    const child = node?.props?.children
    if (child === undefined || child === null || child === false) return []
    return (Array.isArray(child) ? child : [child]).filter(Boolean)
  }
  const tabsNow = nodesWhere(tree, (node) => node.props?.['data-rp-peer-tab'] !== undefined)
  const tabsBoxNow = nodesWhere(tree, (node) => kidsList(node).includes(tabsNow[0]))[0]
  const tabRowNow = nodesWhere(tree, (node) => kidsList(node).includes(tabsBoxNow))[0]
  const headerStackNow = nodesWhere(tree, (node) => kidsList(node).includes(tabRowNow))[0]
  const stackRowsNow = kidsList(headerStackNow)
  check('预览打开后标签落到端名下面一行', tabsNow.length === 2 && headerStackNow !== undefined
    && headerStackNow.props?.style?.flexDirection === 'column'
    && stackRowsNow.length === 2 && stackRowsNow.indexOf(tabRowNow) === 1)
  // 预览就是会话页那块右侧面板：38px 页签条 + 38px 路径行 + 自己滚动的内容区。
  const pane = nodesWhere(tree, (node) => node.props?.['data-rp-preview'] === '')[0]
  const paneKids = (Array.isArray(pane?.props?.children) ? pane.props.children : []).filter(Boolean)
  check('预览复用会话面板骨架', paneKids.length === 3
    && paneKids[0]?.props?.style?.height === 38 && paneKids[1]?.props?.style?.height === 38)
  /** 面板子树里所有带 props 的节点。 */
  const paneNodes = []
  const walkPane = (node) => {
    if (Array.isArray(node)) { node.forEach(walkPane); return }
    if (node === null || typeof node !== 'object' || node.type === undefined) return
    paneNodes.push(node)
    walkPane(node.props?.children)
  }
  walkPane(pane)
  check('滚动只发生在预览内容区', String(pane?.props?.style?.overflow ?? '') !== 'auto'
    && paneNodes.some((node) => String(node.props?.style?.overflow) === 'auto'))
  // 彻底左右分栏：页头收进左栏，预览是同一行的第二栏，通到页面底边。
  const filesBox = nodesWhere(tree, (node) => node.props?.['data-rp-files'] === '')[0]
  const leftCol = nodesWhere(tree, (node) => Array.isArray(node.props?.children) && node.props.children.includes(filesBox))[0]
  const splitRow = nodesWhere(tree, (node) => Array.isArray(node.props?.children) && node.props.children.includes(leftCol))[0]
  const rowKids = (Array.isArray(splitRow?.props?.children) ? splitRow.props.children : []).filter(Boolean)
  check('预览在页面级右栏而非卡片里', rowKids.length === 2
    && rowKids[1]?.props?.['data-rp-preview'] === ''
    && nodesWhere(leftCol, (node) => textOf(node.props?.children).join('').includes('返回节点列表')).length > 0
    && splitRow.props?.style?.display === 'flex')
  // 全屏：和会话页同一个 `previewFull` 开关，点下去左栏收起、预览吃满整行。
  const fullButton = nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '全屏')[0]
  check('访问预览也有全屏按钮', fullButton !== undefined)
  if (fullButton !== undefined) {
    fullButton.props.onClick()
    tree = await settle(capturedMain)
    const leftNow = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
      && node.props.children.some((child) => child?.props?.['data-rp-files'] === ''))[0]
    const paneNow = nodesWhere(tree, (node) => node.props?.['data-rp-preview'] === '')[0]
    check('全屏后左栏收起、预览吃满', String(leftNow?.props?.style?.display) === 'none'
      && String(paneNow?.props?.style?.flex) === '1 1 100%')
  }
}

// 切回「会话」标签：内容换成会话树，访问那条连接不再被用。
const sessionsTab = nodesWhere(tree, (node) => node.props?.['data-rp-peer-tab'] === 'sessions')[0]
check('可以切回会话标签', sessionsTab !== undefined)
sessionsTab.props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('切回会话不再显示文件面板', !hasText('断开') && !hasText('上传文件') && hasText('Chief'))

// 分组说明照主体 section header 排：13px、500、单行限宽；行高 36、动作贴右。
const groupTitle = nodesWhere(tree, (node) => typeof node.props?.children === 'string' && node.props.children.includes('工作区 →'))[0]
const sectionHeaderRow = nodesWhere(tree, (node) => node.props?.style?.minHeight === 36 && Array.isArray(node.props?.children)
  && node.props.children.some((child) => child?.props?.['aria-label'] === '搜索'))[0]
check('分组说明复刻主体 section header', groupTitle !== undefined
  && Number(groupTitle.props?.style?.fontSize) === 14
  && Number(groupTitle.props?.style?.fontWeight) === 500
  && String(groupTitle.props?.style?.maxWidth) === '45%'
  && sectionHeaderRow !== undefined)

// 对端设成「仅可查看」：从列表再进一次访问，写入口必须全部消失。
findButton(tree, '返回节点列表').props.onClick()
tree = await settle(capturedMain)
fm.writable = false
fm.access = 'readonly'
const accessAgain = findButton(tree, '访问')
accessAgain.props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('只读档不出现上传入口', hasText('上传文件') === false)
check('只读档不出现新建入口', hasText('新建文件夹') === false)
check('只读档不出现改名入口', hasText('改名') === false)
// 「删除」在节点表也有一枚：只读档下必须仍然只有那一枚，面板里不能多出行的删除钮。
equal('只读档不出现行的删除钮', nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === '删除').length, 0)
check('只读档底栏说清只能看和下载', hasText('仅可查看') && hasText('只能浏览和下载'))
check('只读档仍能浏览', hasText('readme.txt'))
fm.writable = true
fm.access = 'workspace'
// 回列表再点「会话」，节点页也就退出去了：管理页的权限三档要重新可见。
selectedPanels.length = 0
findButton(tree, '返回节点列表').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('返回节点列表时主面板选中回远程端', selectedPanels.includes(exportsObject.PANEL_ID))
check('SSH 权限三档 + 本机用户', ['仅可查看', '工作区内修改', '完全权限'].every((label) => hasText(label)) && hasText('C:\\Users\\tester'))
check('SSH 说明文案已删', !hasText('文件通道只读') && !hasText('外部客户端') && !hasText('打开着：'))
const copyChips = nodesWhere(tree, (node) => node.type === 'button' && String(node.props?.['aria-label'] ?? '').startsWith('复制 '))
check('地址旁的复制按钮有 SSH 与局域网两处', copyChips.some((node) => String(node.props['aria-label']).includes('192.168.130.45:36400'))
  && copyChips.some((node) => String(node.props['aria-label']).includes('192.168.130.45:35776')))
const accessOn = nodesWhere(tree, (node) => node.type === 'button' && node.props?.children === '工作区内修改')[0]
check('当前权限为实心高亮', accessOn?.props?.style?.color === '#fff' && String(accessOn?.props?.style?.background).includes('business-primary'))
const accessOff = nodesWhere(tree, (node) => node.type === 'button' && node.props?.children === '仅可查看')[0]
check('非当前权限不置灰', accessOff?.props?.style?.color !== undefined && Number(accessOff?.props?.style?.opacity ?? 1) === 1)
check('只给已启用的方式显示状态', hasText('已启用') && !hasText('未启用') && !hasText('内核已安装'))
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
/** 会话卡首行：分组说明与搜索/视图选项之间有一个可伸缩空档，后者因此靠右。 */
const headerRow = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
  && node.props.children.some((child) => child?.props?.style?.flex === '1 1 auto')
  && node.props.children.some((child) => child?.props?.['aria-label'] === '搜索'))[0]
check('搜索与视图选项靠右', headerRow !== undefined
  && headerRow.props.children.findIndex((child) => child?.props?.style?.flex === '1 1 auto')
    < headerRow.props.children.findIndex((child) => child?.props?.['aria-label'] === '搜索'))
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

// 左栏图标：再点一下这个端的入口 = 回到会话列表（图标自己发请求，主体对同一面板不发信号）。
cells = []
cursor = 0
let focusTree = capturedPeerMain === null ? null : await settle(capturedPeerMain)
if (focusTree === null) {
  check('拿不到焦点端主界面', false)
} else {
  const headerTexts = textOf(focusTree)
  const bothTabs = nodesWhere(focusTree, (node) => node.props?.['data-rp-peer-tab'] !== undefined)
  check('页头一行里同时有端名、地址与两个标签',
    headerTexts.some((item) => String(item).includes('tudou-doubao'))
    && headerTexts.some((item) => String(item).includes('192.168.130.24:62907'))
    && bothTabs.length === 2)
  // 没开预览时标签贴在第一行右端，与端名同排（不是单独占一行）。
  // 迷你 React 对「只有一个子节点」的调用不会包成数组，这里先归一成列表。
  const kidsOf = (node) => {
    const child = node?.props?.children
    if (child === undefined || child === null || child === false) return []
    return (Array.isArray(child) ? child : [child]).filter(Boolean)
  }
  const tabsBox = nodesWhere(focusTree, (node) => kidsOf(node).includes(bothTabs[0]))[0]
  const titleRow = nodesWhere(focusTree, (node) => kidsOf(node).includes(tabsBox))[0]
  check('未预览时标签与端名同一行', titleRow !== undefined
    && kidsOf(titleRow).some((kid) => textOf(kid?.props?.children).join('').includes('tudou-doubao')))
  check('会话卡不再重复端名与「会话」标题', !headerTexts.some((item) => /tudou-doubao · 工作区/u.test(String(item)))
    && headerTexts.filter((item) => String(item).trim() === '会话').length === 1)
  const filesTab = nodesWhere(focusTree, (node) => node.props?.['data-rp-peer-tab'] === 'files')[0]
  check('焦点端有访问标签', filesTab !== undefined)
  if (filesTab !== undefined) {
    rpcCalls.length = 0
    filesTab.props.onClick()
    focusTree = await settle(capturedPeerMain)
    check('点访问标签后才建连', rpcCalls.includes('ssh/connect'))
    rpcCalls.length = 0
    exportsObject.requestSessionList(`${exportsObject.PANEL_ID}:peer-1`)
    focusTree = await settle(capturedPeerMain)
    const resetTexts = textOf(focusTree)
    const sessionTabNow = nodesWhere(focusTree, (node) => node.props?.['data-rp-peer-tab'] === 'sessions')[0]
    check('左栏入口把面板退回会话列表', !resetTexts.some((item) => String(item).includes('断开'))
      && !resetTexts.some((item) => String(item).includes('上传文件'))
      && String(sessionTabNow?.props?.style?.background ?? '').includes('bg-base'))
    check('退回时断开访问会话', rpcCalls.includes('ssh/close'))

  }
}

// 会话正文页自己的「访问」：复用同一个文件面板，首屏落在这个会话的工作空间。
/** 把管理页推回「节点页 + 会话标签」：先退出访问页，再从节点表重新点进来。 */
async function backToSessionList() {
  let view = await settle(capturedMain)
  const back = findButton(view, '返回节点列表')
  if (back !== undefined) {
    back.props.onClick()
    view = await settle(capturedMain)
  }
  const enter = findButton(view, '访问')
  if (enter !== undefined) {
    enter.props.onClick()
    view = await settle(capturedMain)
  }
  const sessionsPill = nodesWhere(view, (node) => node.props?.['data-rp-peer-tab'] === 'sessions')[0]
  if (sessionsPill !== undefined) {
    sessionsPill.props.onClick()
    view = await settle(capturedMain)
  }
  return view
}

tree = await backToSessionList()
const rowS1 = nodesWhere(tree, (node) => node.props?.role === 'button' && String(node.props?.['aria-label'] ?? '').includes('· s1 ·'))[0]
check('会话行可点进正文', rowS1 !== undefined)
if (rowS1 !== undefined) {
  rowS1.props.onClick()
  tree = await settle(capturedMain)
  const chatTab = nodesWhere(tree, (node) => node.props?.['data-rp-session-tab'] === 'chat')[0]
  const sessionFilesTab = nodesWhere(tree, (node) => node.props?.['data-rp-session-tab'] === 'files')[0]
  check('会话页有「对话」与「访问」两枚标签', chatTab !== undefined && sessionFilesTab !== undefined)
  check('默认停在「对话」',
    String(chatTab?.props?.style?.borderBottom ?? '').includes('business-primary')
    && String(sessionFilesTab?.props?.style?.borderBottom ?? '').includes('transparent'))
  if (sessionFilesTab !== undefined) {
    rpcCalls.length = 0
    listedPaths.length = 0
    sessionFilesTab.props.onClick()
    tree = await settle(capturedMain)
    const filesTexts = textOf(tree)
    check('会话页的访问拿这个会话的 cwd 当首屏', listedPaths.includes('C:\\work\\vertax\\a'))
    check('会话页的访问复用文件面板', filesTexts.includes('note.txt'))
    // 会话页同样走那块右栏：点一个文件，预览落在页面级侧栏里，正文取自 SFTP。
    const sessionFileRow = nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === 'note.txt')[0]
    fetchedUrls.length = 0
    if (sessionFileRow !== undefined) sessionFileRow.props.onClick()
    tree = await settle(capturedMain)
    check('会话页点文件也开右栏预览', nodesWhere(tree, (node) => node.props?.['data-rp-preview'] === '').length === 1)
    check('会话页预览正文也取自 sftp', fetchedUrls.some((url) => String(url).includes('/api/remote-peers/sftp')))
    const chatBack = nodesWhere(tree, (node) => node.props?.['data-rp-session-tab'] === 'chat')[0]
    check('切回「对话」有入口', chatBack !== undefined)
    if (chatBack !== undefined) {
      chatBack.props.onClick()
      tree = await settle(capturedMain)
      const backTexts = textOf(tree)
      check('切回「对话」收掉文件面板', findButton(tree, '上一级') === undefined && !backTexts.includes('上传文件'))
    }
  }
}

// 左栏那一行：点整行（图标、名字、空白都算）也要退回该端的会话列表。
/** 造一个「点在行按钮里」的点击事件：`closest` 给出行按钮，按钮里能查到本端的图标 id。 */
const rowClickOf = (glyphId) => ({ target: { closest: () => ({ querySelector: (selector) => (selector === '[data-rp-peer-row]' ? { getAttribute: () => glyphId } : null) }) } })

let peerView = await settle(capturedPeerMain)
const peerSessionRow = nodesWhere(peerView, (node) => node.props?.role === 'button' && String(node.props?.['aria-label'] ?? '').includes('· s1 ·'))[0]
check('焦点端也能点进会话正文', peerSessionRow !== undefined)
if (peerSessionRow !== undefined) {
  peerSessionRow.props.onClick()
  peerView = await settle(capturedPeerMain)
  equal('进到正文后不再有会话树行', nodesWhere(peerView, (node) => node.props?.['data-rp-row'] === 'session').length, 0)
  // 工作区名只做展示：探针里没有工作区流，可能压根不渲染；一旦渲染就必须不是按钮、也没有点击。
  const crumbWorkspace = nodesWhere(peerView, (node) => String(node.props?.['aria-label'] ?? '').startsWith('工作区 '))
  check('工作区名只展示、点不出下拉', crumbWorkspace.every((node) => node.type !== 'button' && node.props?.onClick === undefined))
  check('点左栏行被认出来', exportsObject.handlePeerRowClick(rowClickOf('peer-1')) === true)
  check('点左栏节点会选中该端主面板', selectedPanels.includes(`${exportsObject.PANEL_ID}:peer-1`))
  peerView = await settle(capturedPeerMain)
  check('点左栏行回到该端的会话列表', nodesWhere(peerView, (node) => node.props?.['data-rp-row'] === 'session').length >= 1)
  check('点空白/别的行不误触发', exportsObject.handlePeerRowClick(rowClickOf('')) === false)
}

// 下载进度轮询是常驻的（真实环境也这么跑），检查点跑完直接汇总退出。
finish()
