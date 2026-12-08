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

const peers = [{ id: 'peer-1', name: 'tudou-doubao', host: '127.0.0.1', port: 20009, via: 'gateway', gateway: { vip: '10.126.126.9', port: 20009 }, token: '' }]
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
  setInterval,
  clearInterval,
  Promise,
  AbortController,
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  // 事件流：给一个立刻结束的空流，`loadSessions` 里挂流那一步就不会把已取到的会话清单丢掉。
  // 同时记下请求过的地址：文件面板预览取文本时走 `/api/remote-peers/sftp`。
  fetch: async (url) => {
    const target = String(url)
    fetchedUrls.push(target)
    /* 本机观看组件：给「ffmpeg 就绪、缺 go2rtc」这一档，让补装钮露出来、就绪的不催装。 */
    if (target.includes('/api/remote-peers/screenLocal')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ platform: 'win32', available: true, asset: 'ffmpeg.zip', go2rtc: { available: false, asset: 'go2rtc_win64.zip' } }),
        text: async () => '',
      }
    }
    return {
      ok: true,
      status: 200,
      body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) },
      text: async () => 'hello\nworld',
      json: async () => ({}),
    }
  },
  document: domStub,
  /* 「观看」标签要建 WebRTC：这里只给一个能创建、能关掉的桩，断言只看页面结构。 */
  RTCPeerConnection: class {
    constructor() { this.connectionState = 'new' }
    addTransceiver() {}
    async createOffer() { return { type: 'offer', sdp: 'v=0' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() { this.connectionState = 'closed' }
  },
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
/** 第二轮的「远程访问」检测故意失败，用来验标红与白话悬停。 */
let sshProbeFails = false
/** 文件管理面板的权限档与目录内容：由测试用例切换，模拟对端改权限/换目录。 */
const fm = { writable: true, access: 'workspace', path: '/', home: 'C:\\Users\\tester' }

/** 记录每次 RPC 端点，用来断言「确认前没有真的动手」。 */
const rpcCalls = []
/** 记录每次列目录的路径，用来断言「首屏落在哪个目录」。 */
const listedPaths = []
/** 记录 `fetch` 请求过的地址（文件面板预览取文本走 sftp 路由）。 */
const fetchedUrls = []
/** 记录主面板选中变化（回到节点列表时应选中回「远程端」）。 */
const selectedPanels = []
/** 输入框两处入口的捕获：`@` 来源、工具行槽渲染函数、以及插进草稿的 reference。 */
const triggerSources = []
const composerSlots = []
const insertedReferences = []
/** 转录区还原 chip 的两件东西：user-text 规则与节点 chip 的 slot 渲染函数。 */
const userTextRules = []
const nodeChipSlots = []
const shellStub = {
  snapshot: { draft: 'abc', draftRev: 1, occurrences: [] },
  actions: { captureInsertion: () => ({ start: 3, end: 3, draftRev: 1 }) },
  insertReference: (ref, span) => { insertedReferences.push({ ref, span }); return true },
  focus: () => {},
}
const composerCtx = { get: (name) => (name === 'conversation' ? { input: { for: () => shellStub } } : undefined) }
const sessionsStub = { list: { getSnapshot: () => ({ current: 'sess-1' }) }, scope: () => composerCtx }
const triggerStub = { registerSource: (source) => { triggerSources.push(source); return () => {} } }
const ctx = {
  get: (name) => {
    if (name === 'layout') return { selectPanel: (id) => { selectedPanels.push(id) } }
    if (name === 'inputTriggers') return triggerStub
    if (name === 'sessions') return sessionsStub
    if (name === 'uiConversation') return { userText: { register: (rule) => { userTextRules.push(rule); return () => {} } } }
    return name === 'connection'
    ? {
        rpc: {
          call: async (_scope, endpoint, payload) => {
            rpcCalls.push(endpoint)
            if (endpoint === 'peers/list') return { ok: true, value: { peers } }
            // 连通性检测故意失败：验「连不上」标红与白话悬停，标题里不带地址端口。
            if (endpoint === 'peers/ping') return { ok: true, value: { ok: false, reason: 'connect ECONNREFUSED 127.0.0.1:20966' } }
            // 左栏行只在固定名单里才注册：固定这一个，才拿得到该端自己的 main 面板。
            if (endpoint === 'pin/list') return { ok: true, value: { pinned: ['peer-1'] } }
            if (endpoint === 'status') {
              return { ok: true, value: { active: 'gateway', version: '0.3.324', listening: true, host: '0.0.0.0', port: 20101, listenError: '', addresses: ['10.126.126.1'], token: 't'.repeat(43), allowedCidrs: [] } }
            }
            if (endpoint === 'gateway/status') return { ok: true, value: { enabled: true, downloaded: true, phase: 'running', vip: '10.126.126.1', networkName: 'dsh-remote-probe', online: [], code: '' } }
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
              if (sshProbeFails) {
                return { ok: true, value: {
                  reachable: true,
                  running: true,
                  usable: false,
                  port: 36400,
                  reason: 'connect ECONNREFUSED 127.0.0.1:21266',
                  steps: [
                    { id: 'enabled', label: '对端已开启', state: 'ok', detail: '端口 36400' },
                    { id: 'hello', label: '命令通道', state: 'fail', detail: 'connect ECONNREFUSED 127.0.0.1:21266' },
                  ],
                } }
              }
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
              const path = String(payload?.path ?? '')
              listedPaths.push(path)
              /* 首屏落在 Host 算出来的访问根（`home`），不再是一个虚空根 `/`。 */
              const entries = path === fm.home
                ? [
                    { name: 'sub', path: `${fm.home}\\sub`, directory: true, size: 0, mtime: 1764000000000, mode: 0o040755 },
                    { name: 'readme.txt', path: `${fm.home}\\readme.txt`, directory: false, size: 17, mtime: 1764000000000, mode: 0o100644 },
                    { name: 'blob.bin', path: `${fm.home}\\blob.bin`, directory: false, size: 32768, mtime: 1764000000000, mode: 0o100644 },
                  ]
                : [{ name: 'note.txt', path: `${path}\\note.txt`, directory: false, size: 6, mtime: 1764000000000, mode: 0o100644 }]
              return { ok: true, value: { sessionId: 'ssh-probe', path, parent: fm.home, access: fm.access, total: entries.length, offset: 0, entries, truncated: false } }
            }
            if (endpoint === 'ssh/close') return { ok: true, value: { closed: true } }
            return { ok: true, value: {} }
          },
        },
      }
    : undefined
  },
  slots: {
    /* 注入的可能是 generator（`slots.inject('sidebar.panellist', function* () {…})`）：
       那种情况下 `fn()` 只返回一个没跑过的迭代器，这里一路驱动到结束；普通函数照常调用。 */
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
      if (descriptor.name === 'conversation.input.left') composerSlots.push({ descriptor, renderFn })
      if (descriptor.name === 'conversation.user.text.node') nodeChipSlots.push({ descriptor, renderFn })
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

/** 端主面板要拿到 `focusPeer` 才会消费「打开会话」的意图，所以渲染时喂注入的 props。 */
const settlePeer = (passes = 12) => settle(() => capturedPeerMain({ focusPeer: peers[0] }), passes)

const findButton = (tree, label) => nodesWhere(tree, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === label)[0]
/** 工具条上的图标钮：只有 `aria-label` 与悬停文案，没有文字节点。 */
const findIconButton = (tree, label) => nodesWhere(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === label)[0]

await settle(() => (capturedMain === null ? null : capturedMain()))
if (capturedMain === null) throw new Error('没有捕获到 main 面板渲染函数')

let tree = await settle(capturedMain)
let texts = textOf(tree)
/** 文本节点是整段字符串，子串判断必须逐个找；`Array#includes` 只做全等匹配。 */
const hasText = (needle, list = texts) => list.some((item) => String(item).includes(needle))
check('底部不再残留旧会话工具条（分组：工作区）', texts.includes('分组：工作区') === false)
check('连接方式区只剩跨域网关', hasText('跨域网关') && !hasText('局域网') && !hasText('同一时间只启用一种连接方式'))
check('远程访问区域（远程访问 / 状态 / 地址）', hasText('远程访问') && hasText('已开启') && hasText('192.168.130.45:36400'))
check('通道状态单独一行且各自显示 SSH 与 SFTP', hasText('通道') && hasText('SSH 可用') && hasText('SFTP 可用'))
// 远程观看的两件外部组件挂在这张卡里：这台机器是被看的一方，缺什么就在自己这里补。
check('远程访问卡片里有「远程观看」一节', hasText('远程观看'))
check('缺 go2rtc 时给出安装钮', hasText('安装 go2rtc'))
check('ffmpeg 就绪时不催着装', hasText('安装 ffmpeg') === false)
check('组件标签与通道胶囊同一套文案', hasText('go2rtc 缺失') && hasText('ffmpeg 已就绪'))
check('缺组件时给「重新检查」', hasText('重新检查'))
// 正常状态不带绿也不挂悬停：绿只留给原来那枚「已开启」，通道胶囊一律中性；
// 只有异常的胶囊才挂 title，且只挂一句白话（不提地址端口）。
const channelPills = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
  && node.props.children.includes('SSH 可用'))
const cardPill = channelPills.find((node) => node.props?.title !== undefined)
check('正常通道不标绿、可用时不挂悬停', channelPills.length >= 1
  && channelPills.every((node) => !String(node.props?.style?.color ?? '').includes('1a7f37'))
  && cardPill === undefined)

// 节点表的「远程访问」列：点一次检测，结果落到那一格的通道状态上，不另画四步进度段。
const probeButton = nodesWhere(tree, (node) => node.type === 'button' && String(node.props?.title ?? '') === '检测远程访问')[0]
check('节点表里有「远程访问」列的检测钮', probeButton !== undefined)
if (probeButton !== undefined) {
  probeButton.props.onClick()
  tree = await settle(capturedMain)
  texts = textOf(tree)
  check('节点表不再画四步进度段', nodesWhere(tree, (node) => node.props?.style?.width === 14 && node.props?.style?.height === 3).length === 0)
  check('四步都通过时两条通道各自可用', hasText('SSH 可用') && hasText('SFTP 可用'))
  // 连不上时：胶囊标红、挂一句白话（不提地址端口），状态列同理。
  sshProbeFails = true
  probeButton.props.onClick()
  tree = await settle(capturedMain)
  const failedPills = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
    && node.props.children.some((child) => typeof child === 'string' && child.includes('连不上')))
  check('连不上的通道标红并挂白话', failedPills.length >= 1
    && failedPills.every((node) => String(node.props?.style?.color ?? '').includes('c0392b'))
    && failedPills.every((node) => String(node.props?.title ?? '') !== '')
    && failedPills.every((node) => !/\d{2,5}|127\.0\.0\.1|10\.126\./u.test(String(node.props?.title ?? ''))))
}

// 节点行的连通性：检测不成时状态列那枚胶囊标红、写「连不上」，悬停只说白话。
const pingButton = nodesWhere(tree, (node) => node.type === 'button' && String(node.props?.title ?? '') === '检测连通性')[0]
check('节点行有连通性检测钮', pingButton !== undefined)
if (pingButton !== undefined) {
  pingButton.props.onClick()
  tree = await settle(capturedMain)
  const deadPill = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
    && node.props.children.includes('连不上'))
  check('连不上时状态胶囊标红并说白话', deadPill.length >= 1
    && deadPill.every((node) => String(node.props?.style?.color ?? '').includes('c0392b'))
    && deadPill.every((node) => String(node.props?.title ?? '') !== '')
    && deadPill.every((node) => !/\d{2,5}|127\.0\.0\.1|10\.126\./u.test(String(node.props?.title ?? '')))
    && !hasText('版本不一致'))
}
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
check('标签条只有访问与观看', nodesWhere(tree, (node) => node.props?.['data-rp-peer-tab'] !== undefined).length === 2)
check('面板列出目录条目', hasText('readme.txt') && hasText('sub') && hasText('blob.bin'))
// 面包屑：分隔是图形箭头而不是「›」字符；当前层加粗且不可点。
check('面包屑不再用字符 ›', !texts.includes('›'))
// 工具条只剩图标：写入口（新建 / 上传 / 断开）都已从这里撤掉。
check('工具栏不再有写入口与断开', !hasText('上传文件') && !hasText('新建文件夹') && !hasText('断开'))
// 首屏就是访问根：非完全权限下不越出这个根，所以「上一级」是置灰的。
check('根目录「上一级」置灰', findIconButton(tree, '上一级')?.props?.disabled === true)
// 面包屑每层的悬停文案是对端真实绝对路径，根只画箭头、不显示虚空根 `/`。
const crumbNode = nodesWhere(tree, (node) => typeof node.props?.['title'] === 'string' && node.props.title.includes('C:\\Users\\tester'))[0]
check('面包屑挂了完整路径的悬停提示', crumbNode !== undefined)
check('面包屑宽度最多半行', String(crumbNode?.props?.style?.maxWidth) === '100%'
  && nodesWhere(tree, (node) => String(node.props?.style?.maxWidth) === '50%').length > 0)
check('面包屑旁有复制路径入口', nodesWhere(tree, (node) => node.props?.['aria-label'] === '复制绝对路径').length === 1)
// 复制图标要跟着路径，不能飘在行尾：它得是那串路径里最后一个元素。
check('复制图标跟在路径后面', nodesWhere(tree, (node) => Array.isArray(node.props?.children)
  && node.props.children[node.props.children.length - 1]?.props?.['aria-label'] === '复制绝对路径').length === 1)
const copyPathButton = findIconButton(tree, '复制绝对路径')
check('复制图标的悬停文案就是「复制绝对路径」', copyPathButton?.props?.title === '复制绝对路径')
const refreshButton = findIconButton(tree, '刷新')
const toolbarRow = nodesWhere(tree, (node) => Array.isArray(node.props?.children)
  && node.props.children.some((child) => child?.props?.['aria-label'] === '刷新'))[0]
check('刷新贴右', refreshButton !== undefined && toolbarRow !== undefined
  && toolbarRow.props.children.findIndex((child) => child?.props?.style?.flex === 1)
    < toolbarRow.props.children.findIndex((child) => child?.props?.['aria-label'] === '刷新'))
check('底栏写清条目数与权限', hasText('项') && hasText('可读写 · 工作区内'))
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
  check('有上一层时「上一级」可用', findIconButton(tree, '上一级')?.props?.disabled === false)
  // 两层以上才有分隔：箭头是 12px SVG，当前层是加粗的静态文案而不是按钮。
  check('面包屑分隔是图形箭头', nodesWhere(tree, (node) => node.type === 'svg'
    && node.props?.width === 12 && node.props?.viewBox === '0 0 16 16').length > 0)
  check('当前层加粗且不可点', nodesWhere(tree, (node) => node.type === 'span'
    && node.props?.style?.fontWeight === 600 && textOf(node.props?.children).join('').trim() === 'sub').length === 1)
}

// 刷新就地重读当前目录（工具栏没有断开入口后，连接由离开页面收掉）。
rpcCalls.length = 0
findIconButton(tree, '刷新').props.onClick()
tree = await settle(capturedMain)
check('刷新重新问了当前目录', rpcCalls.includes('ssh/sftpList') && listedPaths.includes(`${fm.home}\\sub`))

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

// 分组头（标签 + 搜索/视图钮）属于侧栏 slot，不在这个 main 面板里，由 probe-sidebar-switch 覆盖。

// 切到「观看」：内容换成只读屏幕面板，访问那条文件面板整个撤掉。
const watchTab = nodesWhere(tree, (node) => node.props?.['data-rp-peer-tab'] === 'watch')[0]
check('标签条里有观看入口', watchTab !== undefined)
if (watchTab !== undefined) {
  watchTab.props.onClick()
  tree = await settle(capturedMain)
  texts = textOf(tree)
  check('观看标签不再显示文件面板', !hasText('上传文件') && nodesWhere(tree, (node) => node.props?.['data-rp-files'] === '').length === 0)
  check('观看标签给出只读说明', hasText('只读') && hasText('观看不会向对端发送任何输入'))
  // 组件补装在「远程访问」里（那是本机自己这一侧），看别人的页面上不再出现安装钮。
  check('观看页不提供组件补装', !texts.includes('安装 go2rtc') && !texts.includes('安装 ffmpeg'))
}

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
check('地址旁的复制按钮只剩 SSH 一处', copyChips.length === 1
  && String(copyChips[0].props['aria-label']).includes('192.168.130.45:36400'))
const accessOn = nodesWhere(tree, (node) => node.type === 'button' && node.props?.children === '工作区内修改')[0]
check('当前权限为实心高亮', accessOn?.props?.style?.color === '#fff' && String(accessOn?.props?.style?.background).includes('business-primary'))
const accessOff = nodesWhere(tree, (node) => node.type === 'button' && node.props?.children === '仅可查看')[0]
check('非当前权限不置灰', accessOff?.props?.style?.color !== undefined && Number(accessOff?.props?.style?.opacity ?? 1) === 1)
check('只给已启用的方式显示状态', hasText('已就绪，等待对方加入') && !hasText('未启用'))
check('网关提示按已启用态给出', hasText('把上面的连接码发给对方') && !hasText('内核是独立的一步'))
// P1 远端同步区块：默认未开启，卡片与总开关都在，记录区先给空态提示。
check('远程端有「远程同步」区块', hasText('远程同步'))
check('同步区块默认未开启', hasText('未开启') && !hasText('两端都启用才会真的同步'))
check('未启用时不显示记录区与空态', !hasText('同步 0 条') && !hasText('还没有同步') && hasText('未开启'))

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
// 只剩一种连接方式，没有「切另一种」这条路；关闭仍要先确认。

// 关闭连接方式同样先确认。
rpcCalls.length = 0
findButton(tree, '关闭').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('关闭先弹确认', hasText('关闭跨域网关？'))
check('确认前没调关闭接口', !rpcCalls.includes('lan/disable') && !rpcCalls.includes('gateway/disable'))
findButton(tree, '取消').props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('取消后回到原状', !hasText('关闭跨域网关？'))

const accessEntry = findButton(tree, '访问')
if (accessEntry === undefined) throw new Error('管理页没有找到「访问」按钮')
accessEntry.props.onClick()
tree = await settle(capturedMain)
texts = textOf(tree)
check('进入后连接方式区收起', hasText('跨域网关') === false)
check('主界面含「返回节点列表」', texts.includes('返回节点列表'))
check('主界面标签条含「观看」', texts.includes('观看'))
check('节点行只剩访问与观看（连接与检测改为图标）', texts.includes('检测') === false && texts.includes('连接') === false)

const peerTree = capturedPeerMain === null ? tree : await settlePeer()
check('focusPeer 主界面含「返回节点列表」', textOf(peerTree).includes('返回节点列表'))

// 会话卡的搜索与视图选项浮层后来整体撤掉了（会话在左栏树里），这里不再断言；
// 侧栏那一套由 probe-sidebar-switch.mjs 覆盖。
// 返回节点列表
const backButton = findButton(tree, '返回节点列表')
check('找到「返回节点列表」按钮', backButton !== undefined)
if (backButton !== undefined) {
  backButton.props.onClick()
  tree = await settle(capturedMain)
  const backTexts = textOf(tree)
  check('返回后回到管理页', backTexts.some((item) => String(item).includes('跨域网关')))
  check('返回后不再有返回按钮', !backTexts.includes('返回节点列表'))
}

// 左栏图标：再点一下这个端的入口 = 回到会话列表（图标自己发请求，主体对同一面板不发信号）。
cells = []
cursor = 0
let focusTree = capturedPeerMain === null ? null : await settlePeer()
if (focusTree === null) {
  check('拿不到焦点端主界面', false)
} else {
  const headerTexts = textOf(focusTree)
  const bothTabs = nodesWhere(focusTree, (node) => node.props?.['data-rp-peer-tab'] !== undefined)
  check('页头一行里同时有端名、地址与两个标签',
    headerTexts.some((item) => String(item).includes('tudou-doubao'))
    && headerTexts.some((item) => String(item).includes('10.126.126.9:20009'))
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
  check('页头不重复端名', !headerTexts.some((item) => /tudou-doubao · 工作区/u.test(String(item)))
    && bothTabs.length === 2)
  const filesTab = nodesWhere(focusTree, (node) => node.props?.['data-rp-peer-tab'] === 'files')[0]
  check('焦点端有访问标签', filesTab !== undefined)
  if (filesTab !== undefined) {
    // 端页默认就停在「访问」上，先切到「观看」再点回来，才算重新进入这个标签。
    nodesWhere(focusTree, (node) => node.props?.['data-rp-peer-tab'] === 'watch')[0]?.props.onClick()
    focusTree = await settlePeer()
    rpcCalls.length = 0
    nodesWhere(focusTree, (node) => node.props?.['data-rp-peer-tab'] === 'files')[0]?.props.onClick()
    focusTree = await settlePeer()
    check('点访问标签后才建连', rpcCalls.includes('ssh/connect'))
  }
}

/** 造一个「点在行按钮里」的点击事件：`closest` 给出行按钮，按钮里能查到本端的图标 id。 */
const rowClickOf = (glyphId) => ({ target: { closest: () => ({ querySelector: (selector) => (selector === '[data-rp-peer-row]' ? { getAttribute: () => glyphId } : null) }) } })

// 会话正文页自己的「访问」：复用同一个文件面板，首屏落在这个会话的工作空间。
// 侧栏点会话行等价于 `requestOpenSession`（点行本身由 probe-sidebar-switch 覆盖），这里直接打公开入口。
tree = await settlePeer()
exportsObject.requestOpenSession(`${exportsObject.PANEL_ID}:peer-1`, 's1')
let peerView = capturedPeerMain === null ? null : await settlePeer()
if (peerView === null) throw new Error('没有拿到端主面板')
check('会话行可点进正文', nodesWhere(peerView, (node) => node.props?.['data-rp-session-tab'] === 'chat').length === 1)
const chatTab = nodesWhere(peerView, (node) => node.props?.['data-rp-session-tab'] === 'chat')[0]
const sessionFilesTab = nodesWhere(peerView, (node) => node.props?.['data-rp-session-tab'] === 'files')[0]
check('会话页标签条是对话 / 访问 / 观看', chatTab !== undefined && sessionFilesTab !== undefined
  && nodesWhere(peerView, (node) => node.props?.['data-rp-session-tab'] !== undefined).length === 3)
check('默认停在「对话」',
  String(chatTab?.props?.style?.borderBottom ?? '').includes('business-primary')
  && String(sessionFilesTab?.props?.style?.borderBottom ?? '').includes('transparent'))
if (sessionFilesTab !== undefined) {
  rpcCalls.length = 0
  listedPaths.length = 0
  sessionFilesTab.props.onClick()
  peerView = await settlePeer()
  const filesTexts = textOf(peerView)
  /* 会话页的访问根由 Host 按会话算（`ssh/sftpRoots` 带 `dshSessionId`），不在客户端猜 cwd。 */
  check('会话页的访问按会话向 Host 要访问根', rpcCalls.includes('ssh/sftpRoots') && listedPaths.includes(fm.home))
  check('会话页的访问复用文件面板', filesTexts.includes('readme.txt'))
  // 会话页同样走那块右栏：点一个文件，预览落在页面级侧栏里，正文取自 SFTP。
  const sessionFileRow = nodesWhere(peerView, (node) => node.type === 'button' && textOf(node.props?.children).join('').trim() === 'readme.txt')[0]
  fetchedUrls.length = 0
  if (sessionFileRow !== undefined) sessionFileRow.props.onClick()
  peerView = await settlePeer()
  check('会话页点文件也开右栏预览', nodesWhere(peerView, (node) => node.props?.['data-rp-preview'] === '').length === 1)
  check('会话页预览正文也取自 sftp', fetchedUrls.some((url) => String(url).includes('/api/remote-peers/sftp')))
  const chatBack = nodesWhere(peerView, (node) => node.props?.['data-rp-session-tab'] === 'chat')[0]
  check('切回「对话」有入口', chatBack !== undefined)
  if (chatBack !== undefined) {
    chatBack.props.onClick()
    peerView = await settlePeer()
    const backTexts = textOf(peerView)
    check('切回「对话」收掉文件面板', findIconButton(peerView, '上一级') === undefined && !backTexts.includes('上传文件'))
  }
}

// 左栏那一行：点整行（图标、名字、空白都算）也算点这个端，主体是该选中它的面板。
/** 造一个「点在行按钮里」的点击事件：`closest` 给出行按钮，按钮里能查到本端的图标 id。 */
selectedPanels.length = 0
check('点左栏行被认出来', exportsObject.handlePeerRowClick(rowClickOf('peer-1')) === true)
check('点左栏节点会选中该端主面板', selectedPanels.includes(`${exportsObject.PANEL_ID}:peer-1`))
check('点空白/别的行不误触发', exportsObject.handlePeerRowClick(rowClickOf('')) === false)
// 会话输入框的两处节点入口：`@` 里多一组「远程节点」，工具行多一颗节点胶囊，选完都落成同一个原子 chip。
/* 迷你 React 的 hook 槽是全局的：主面板刚用完，单独渲染输入框组件前先清空，免得两边序号错位。 */
for (const key of Object.keys(cells)) delete cells[key]
const peerSource = triggerSources.find((source) => source.trigger === '@' && source.name === 'remote-peers')
check('注册了 @ 的远程节点来源', peerSource !== undefined)
const peerCandidates = peerSource === undefined ? [] : await peerSource.candidates(null, { query: '' })
check('@ 里列节点并标「远程节点」组', peerCandidates.length === 1 && peerCandidates[0].section === '远程节点')
check('候选名字就是节点显示名', peerCandidates[0]?.name === 'tudou-doubao')
/* 备注优先：会话框里的 @ 名字写成「备注(机器名)」，没有备注才只有机器名。 */
peers[0].note = '机房A'
const notedCandidates = await peerSource.candidates(null, { query: '' })
check('有备注时 @ 名字写成「备注(机器名)」', notedCandidates[0]?.name === '机房A(tudou-doubao)')
check('chip 文本跟着用同一个名字', peerSource.codec.clipboardText('peer-1') === '@node:[机房A(tudou-doubao)][peer-1]\u00A0')
peers[0].note = ''
check('候选描述写连接方式与地址', String(peerCandidates[0]?.description ?? '').includes('跨域节点')
  && String(peerCandidates[0]?.description ?? '').includes('10.126.126.9:20009'))
/* 网关节点不露本机转发口（127.0.0.1:37xxx），给的是网中虚拟 IP 与对端端口。 */
check('网关节点地址取网中 IP 与对端端口', exportsObject.peerEndpointText({
  id: 'gateway-10.0.0.7', host: '127.0.0.1', port: 37579, via: 'gateway', gateway: { vip: '10.144.7.7', port: 37200 },
}) === '10.144.7.7:37200')
check('局域网节点地址是对端 host:port', exportsObject.peerEndpointText({ id: 'peer-1', host: '192.168.130.24', port: 62907 }) === '192.168.130.24:62907')
const pickedPeer = peerSource === undefined ? undefined : peerSource.onPick({ candidate: peerCandidates[0] })
check('选节点给出可插入的 chip', pickedPeer?.insert?.source === 'remote-peers' && pickedPeer?.insert?.label === 'tudou-doubao')
check('chip 文本是 `@node:[名字][id]` + NBSP', pickedPeer?.insert?.clipboardText === '@node:[tudou-doubao][peer-1]\u00A0')
check('发给模型的也是同一串（带节点 id）', (await peerSource?.codec?.serialize('peer-1')) === '@node:[tudou-doubao][peer-1]\u00A0')
check('剪贴板按节点 id 还原文本', peerSource?.codec?.clipboardText('peer-1') === '@node:[tudou-doubao][peer-1]\u00A0')
/* 转录区：发出去的消息靠这条规则还原成 chip，不在正文里露 `@node:[…][…]`。 */
const nodeRule = userTextRules.find((rule) => rule.id === 'remote-node')
check('注册了节点提及的解析规则', nodeRule !== undefined)
const nodeText = '把这个软件传到 @node:[doubao(CHINAMI-GMLCIL5)][gateway-10.126.126.166]\u00A0 上'
const wireHit = nodeRule?.match(nodeText, 0) ?? {}
check('带 id 的方括号写法被认成节点提及', wireHit.start === nodeText.indexOf('@node:[')
  && nodeText.slice(wireHit.start, wireHit.end) === '@node:[doubao(CHINAMI-GMLCIL5)][gateway-10.126.126.166]'
  && wireHit.data?.label === 'doubao(CHINAMI-GMLCIL5)' && wireHit.data?.ref === 'gateway-10.126.126.166')
check('只有名字的方括号写法也认', (nodeRule?.match('传到 @node:[tudou-doubao] 上', 0) ?? {}).data?.ref === '')
check('普通 @ 不误命中', nodeRule?.match('邮件发给 a@b.com', 0) === undefined)
check('注册了节点 chip 的渲染槽', nodeChipSlots.length === 1)
const chipView = nodeChipSlots.length === 0 ? null : nodeChipSlots[0].renderFn({ node: wireHit, raw: nodeText })
const chipText = textOf(chipView).join('')
check('chip 只显示名字，不露 id 原文', chipText.includes('doubao(CHINAMI-GMLCIL5)') && !chipText.includes('gateway-10.126.126.166'))

check('工具行注册了节点选择控件', composerSlots.length === 1)
/* 槽会通过 `inject(sessionId)` 给会话 id：组件据此定位该会话的输入壳。 */
const composerProps = composerSlots.length === 0 ? {} : (composerSlots[0].descriptor.inject?.('sess-1') ?? {})
check('槽把会话 id 注给组件', composerProps.sessionId === 'sess-1')
const renderComposer = () => (composerSlots.length === 0 ? null : composerSlots[0].renderFn(composerProps))
let composerView = await settle(renderComposer)
check('按钮文案是「节点」', textOf(composerView).includes('节点'))
const nodeButton = findIconButton(composerView, '节点')
check('节点按钮可点且带下拉标记', nodeButton !== undefined && nodeButton.props['aria-haspopup'] === 'listbox'
  && nodeButton.props['aria-expanded'] === false)
nodeButton.props.onClick()
composerView = await settle(renderComposer)
check('点开先收起，再点列出节点', textOf(composerView).includes('tudou-doubao'))
/* 同一口径也管面板行：有备注就「备注(机器名)」。 */
peers[0].note = '机房A'
composerView = await settle(renderComposer)
check('面板行也用「备注(机器名)」', textOf(composerView).includes('机房A(tudou-doubao)'))
peers[0].note = ''
composerView = await settle(renderComposer)
const nodeRow = nodesWhere(composerView, (node) => node.type === 'button' && node.props?.role === 'option')[0]
check('节点行标出连接方式与地址', nodeRow !== undefined && textOf(nodeRow).join('').includes('跨域节点 · 10.126.126.9:20009'))
nodeRow.props.onClick()
composerView = await settle(renderComposer)
check('选完插进草稿的是节点 chip', insertedReferences.length === 1
  && insertedReferences[0].ref.source === 'remote-peers' && insertedReferences[0].ref.ref === 'peer-1')
check('chip 落在光标处（第 3 位、非草稿开头）', insertedReferences[0].span.start === 3 && insertedReferences[0].span.end === 3)
check('选完收起菜单', textOf(composerView).includes('tudou-doubao') === false)

// 下载进度轮询是常驻的（真实环境也这么跑），检查点跑完直接汇总退出。
finish()
