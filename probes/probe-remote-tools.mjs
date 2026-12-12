// 冒烟：`tools.mjs` 这几枚工具的参数与新宿主 `remoteNodes` 服务的分派。
// 不开宿主、不连节点：把 `tools` / `remoteNodes` 用替身塞进去，只看工具层的契约。
import { apply, name, inject } from '../tools.mjs'
import { readFileSync } from 'node:fs'
import { check, equal, finish } from './_check.mjs'

/** 每次调用都记一笔，最后按参数断言到底调到了哪个方法。 */
const calls = []
const answers = {
  execute: { node: 'nvidia', command: 'echo hi', ok: true, code: 0, stdout: 'hi', stderr: '', elapsedMs: 12 },
  listDir: { node: 'nvidia', path: 'C:\\work', entries: [], total: 0 },
  upload: { transferId: 't1', node: 'nvidia', action: 'upload', from: 'C:\\a.txt', to: 'C:\\b.txt', total: 3, status: 'running' },
  download: { transferId: 't2', node: 'nvidia', action: 'download', from: 'C:\\b.txt', to: 'C:\\a.txt', total: 3, status: 'running' },
  mkdir: { node: 'nvidia', path: 'C:\\x', done: true },
  rename: { node: 'nvidia', from: 'C:\\x', to: 'C:\\y', done: true },
  remove: { node: 'nvidia', path: 'C:\\x', done: true },
  task: { node: 'nvidia', sessionId: 'rp-abc', workspace: 'C:\\Users\\x\\Documents\\vertax-work\\default-workspace\\remote-peers\\wuxiao(10.126.126.1)', files: [], text: '好了', elapsedMs: 20 },
  resolve: { id: 'p1', label: 'nvidia', machine: 'DESKTOP-0R13E8Q', note: 'nvidia', kind: 'desktop', vip: '10.126.126.79' },
  ping: { label: 'nvidia', ok: true, instanceId: 'rp-abc', port: 20079, version: '0.4.0' },
  transferStatus: [{ id: 't1', node: 'nvidia', action: 'upload', from: 'C:\\a.txt', to: 'a.txt', loaded: 10485760, total: 41943040, percent: 0.25, speedBps: 2097152, elapsedMs: 3000, etaMs: 12000, done: false, error: '' }],
}

const nodes = {}
for (const key of Object.keys(answers)) {
  nodes[key] = async (...args) => {
    calls.push({ key, args })
    return answers[key]
  }
}
nodes.list = () => {
  calls.push({ key: 'list', args: [] })
  return [{ id: 'p1', label: 'nvidia', machine: 'DESKTOP-0R13E8Q', note: 'nvidia', kind: 'desktop', vip: '10.126.126.79' }]
}

const registered = []
const ctx = {
  get: (service) => (service === 'remoteNodes' ? nodes : undefined),
  tools: {
    register: (tool) => {
      registered.push(tool)
      return () => {}
    },
  },
  effect: (fn) => fn(),
}

check('入口名是 preset 里引用的那一行', name === 'remote-peers-tools')
check('依赖 tools + remoteNodes', inject.includes('tools') && inject.includes('remoteNodes'))
apply(ctx)
equal('注册四枚工具', registered.map((tool) => tool.name).join('、'), 'remote_ssh、remote_sftp、remote_task、remote_peers')

const peers = registered.find((tool) => tool.name === 'remote_peers')
check('peers 三个只读 action', peers?.parameters?.properties?.action?.enum?.join(' ') === 'list get ping')
check('peers list 不需要 node', !peers?.parameters?.required?.includes('node'))
await peers.execute({ action: 'list' })
equal('list 调 remoteNodes.list', calls.at(-1)?.key, 'list')
const got = await peers.execute({ action: 'get', node: 'nvidia' })
equal('get 调 resolve 并透传节点', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'resolve|nvidia')
equal('get 带回节点 id', got.id, 'p1')
const pong = await peers.execute({ action: 'ping', node: 'nvidia' })
equal('ping 调 ping 并透传节点', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'ping|nvidia')
check('ping 渲染可达', peers.output.render({ action: 'ping' }, pong).map((part) => part.text).join('').includes('可达'))
check('list 渲染成行', peers.output.render({ action: 'list' }, { peers: [got] }).map((part) => part.text).join('').includes('nvidia'))

const ssh = registered.find((tool) => tool.name === 'remote_ssh')
const sftp = registered.find((tool) => tool.name === 'remote_sftp')

check('ssh 必填 node + command', ssh?.parameters?.required?.join('+') === 'node+command')
check('ssh 带 timeout 上限说明', String(ssh?.parameters?.properties?.timeoutMs?.description ?? '').includes('600000'))
check('ssh 返回结构化退出码', (ssh?.output?.schema?.properties?.code?.type ?? '') === 'number')
check('ssh 描述里写明何时该改走 remote_task', String(ssh?.description ?? '').includes('改用 remote_task'))
check('ssh 描述里写明文件搬运归 remote_sftp', String(ssh?.description ?? '').includes('一律用 remote_sftp'))

const sshResult = await ssh.execute({ node: 'nvidia', command: 'echo hi', timeoutMs: 30000 })
equal('ssh 调的是 remoteNodes.execute，并透传超时', calls.at(-1)?.key, 'execute')
equal('ssh 把参数原样递给宿主', JSON.stringify(calls.at(-1)?.args), JSON.stringify(['nvidia', 'echo hi', 30000]))
equal('ssh 结果原样回到工具层', sshResult.stdout, 'hi')
check('ssh 渲染带节点与命令', ssh.output.render({}, sshResult).map((part) => part.text).join('').includes('[nvidia] $ echo hi'))

check('sftp 的七种 action', sftp?.parameters?.properties?.action?.enum?.join(' ') === 'list upload download mkdir rename remove progress')
check('progress 不需要 node', !sftp?.parameters?.required?.includes('node'))
await sftp.execute({ node: 'nvidia', action: 'list', path: 'C:\\work' })
equal('list 调 listDir', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'listDir|nvidia|C:\\work')
await sftp.execute({ node: 'nvidia', action: 'upload', localPath: 'C:\\a.txt', path: 'C:\\b.txt' })
equal('upload 调 upload（本机路径在前）', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'upload|nvidia|C:\\a.txt|C:\\b.txt')
const uploaded = await sftp.execute({ node: 'nvidia', action: 'upload', localPath: 'C:\\a.txt', path: 'C:\\b.txt' })
check('upload 发起即返回 transferId', uploaded?.transferId === 't1' && uploaded?.status === 'running')
await sftp.execute({ node: 'nvidia', action: 'download', path: 'C:\\b.txt', localPath: 'C:\\a.txt' })
equal('download 调 download', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'download|nvidia|C:\\b.txt|C:\\a.txt')
const downloaded = await sftp.execute({ node: 'nvidia', action: 'download', path: 'C:\\b.txt', localPath: 'C:\\a.txt' })
check('download 发起即返回 transferId', downloaded?.transferId === 't2' && downloaded?.status === 'running')
await sftp.execute({ node: 'nvidia', action: 'mkdir', path: 'C:\\x' })
equal('mkdir 调 mkdir', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'mkdir|nvidia|C:\\x')
await sftp.execute({ node: 'nvidia', action: 'rename', path: 'C:\\x', to: 'C:\\y' })
equal('rename 调 rename', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'rename|nvidia|C:\\x|C:\\y')
await sftp.execute({ node: 'nvidia', action: 'remove', path: 'C:\\x', directory: true })
equal('remove 把 directory 传下去', [calls.at(-1)?.key, ...calls.at(-1)?.args].join('|'), 'remove|nvidia|C:\\x|true')

await sftp.execute({ action: 'progress' })
equal('progress 调 transferStatus', calls.at(-1)?.key, 'transferStatus')
check('progress 渲染进度与速度', sftp.output.render({ action: 'progress' }, { transfers: answers.transferStatus }).map((part) => part.text).join('').includes('MB/s'))

let refused = ''
try {
  await sftp.execute({ node: 'nvidia', action: 'chmod', path: 'C:\\x' })
} catch (error) {
  refused = String(error?.message ?? error)
}
check('未知 action 直接拒绝', refused.includes('未知的 action'))

/** 服务缺失时必须当场报错，而不是注册两枚点了才炸的工具。 */
let missing = ''
try {
  apply({ get: () => undefined, tools: { register: () => () => {} }, effect: (fn) => fn() })
} catch (error) {
  missing = String(error?.message ?? error)
}
check('remoteNodes 缺失时拒绝加载这一行', missing.includes('remoteNodes'))

const task = registered.find((tool) => tool.name === 'remote_task')
check('task 必填 node + prompt', task?.parameters?.required?.join('+') === 'node+prompt')
check('task 只收本端文件路径（localFiles）', (task?.parameters?.properties?.localFiles?.items?.type ?? '') === 'string')
const taskResult = await task.execute(
  { node: 'nvidia', prompt: '把这个包解压到桌面', localFiles: ['C:\\a.zip'], timeoutMs: 300000 },
  { agent: { session: { id: 'session-x' } } },
)
equal('task 调到 remoteNodes.task', calls.at(-1)?.key, 'task')
equal('task 带上本端会话 id', calls.at(-1)?.args?.[1]?.sessionId, 'session-x')
equal('task 把 prompt 与文件原样递下去', JSON.stringify([calls.at(-1)?.args?.[1]?.prompt, calls.at(-1)?.args?.[1]?.localFiles]), JSON.stringify(['把这个包解压到桌面', ['C:\\a.zip']]))
check('task 渲染写明对端事实', task.output.render({}, taskResult).map((part) => part.text).join('').includes('对端事实'))
check('task 描述里写明小事该用 remote_ssh', String(task.description).includes('用 remote_ssh 更快'))
check('task 描述里写明过程实时可见、工具仍阻塞', String(task.description).includes('实时可见') && String(task.description).includes('工具本身仍是阻塞的'))
check('task 不与同节点的其它任务并行', task.isConcurrencySafe({}) === false)

// 对端会话的两条语义（踩过真机坑，别再退回去）：create 只复用空白会话，续聊走 resolveAgent。
const host = readFileSync(new URL('../index.mjs', import.meta.url), 'utf8')
const openRemote = host.slice(host.indexOf('async function openRemoteSession'), host.indexOf('/** 本端上送的文件'))
check('对端按本端记的 id 先续聊', openRemote.includes('resolveAgent(wanted)'))
check('对端自己不落会话映射文件', !openRemote.includes('writeFileSync'))
check('映射落在本端 stateDir 下', host.includes("join(settings.stateDir, 'sessions', safeDirName(peerId)"))
check('一个本端会话一个映射文件', host.includes('`${safeDirName(rpId)}.id`'))
check('本端把对端返回的会话 id 记下来', host.includes('writePeerSessionId(peer.id, rpId, peerSessionId)'))

// P2 任务卡的数据通路：本端 live 表 → 宿主 `task/live` 端点 → 会话里那一行卡片轮询。
check('本端为每个节点留一条 live 任务', host.includes('const liveTaskOfPeer = new Map()'))
check('流式增量喂进 live 任务', host.includes('(delta) => { live.text += delta }'))
check('宿主有 task/live 端点', host.includes("case 'task/live':"))
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
check('会话里注册 remote_task 的卡片', client.includes("{ name: 'tool.call.toolview', key: 'remote_task' }"))
check('卡片 chrome 用原生 DisclosureRow', client.includes('hostPrimitives?.DisclosureRow'))
check('卡片正文走原生 MarkdownText', client.includes('labels: markdownLabels'))
check('卡片运行期轮询任务表', client.includes("api.call('task/live', { node: nodeArg })"))

// 传输卡的数据通路：后台传输表 → 宿主 `transfer/live` 端点 → 会话里那一行卡片轮询。
check('宿主有 transfer/live 端点', host.includes("case 'transfer/live':"))
check('会话里注册 remote_sftp 的卡片', client.includes("{ name: 'tool.call.toolview', key: 'remote_sftp' }"))
check('卡片运行期轮询传输表', client.includes("api.call('transfer/live', { node: nodeArg })"))

// P1 远端同步骨架：二进制、实例、身份、记录镜像与路由都得在。
check('同步实例复用固定版本与校验和', host.includes("version: '2.1.7'") && host.includes('3ce7da770f546a8d02b65b2e7ee31f2a3b8b7c3f990ede045590cca4172ecfe1'))
check('同步口按虚拟地址派生', host.includes('syncListenBase: 20600') && host.includes('export function syncPortOf') && host.includes('function syncListenPortOf'))
check('hello 带出 deviceId 与同步口', host.includes('syncthing: { deviceId: syncLoad().deviceId'))
// 设备 ID 不再占面板：本机地址那行和启动态各在一处。
check('卡片不显示设备 ID', !client.includes("h('span', { style: styles.muted }, '设备')"))
check('启动态换成单独一块', client.includes('styles.syncBoot') && client.includes('syncBootBarFill'))
check('宿主有同步端点', host.includes("case 'sync/status':") && host.includes("case 'sync/record/upsert':"))
check('对端有记录镜像路由', host.includes("url.pathname === '/remote-peers/sync/records'"))
check('folder 冲突副本留 5 份且不开版本回收', host.includes('maxConflicts: 5') && host.includes('versioning: {}'))
check('忽略列表走 REST 下发', host.includes('/rest/db/ignores?folder='))
check('系统目录硬挡', host.includes("'/PROGRAMDATA'") && host.includes("'/LOCALAPPDATA'"))
check('客户端退出时停实例', host.includes('ctx.effect(() => () => { void stopSyncDaemon() })'))

// 客户端「远程同步」区块：总开关、记录增删改、首同步口径与目录浏览都得挂在远程端页面。
check('远程端页面挂上同步卡片', client.includes('renderSyncCard()'))
check('总开关调 sync/enable', client.includes("call('sync/enable'"))
check('记录改动走 upsert', client.includes("call('sync/record/upsert'"))
check('删除记录走 record/delete', client.includes("call('sync/record/delete'"))
check('首同步两种单向覆盖要打确认串', client.includes("'覆盖对端'") && client.includes("'覆盖本机'"))
check('对端目录用访问弹窗浏览', client.includes("call('ssh/sftpList'") && client.includes('选择文件夹'))

// 添加同步弹窗：节点按「备注(机器名)」、本机目录走系统选择器、对端选择器带盘符/地址栏/面包屑。
check('添加同步是弹窗', client.includes('renderSyncFormDialog()') && client.includes("dialogHead(null, '添加同步'"))
check('节点下拉用备注(机器名)', client.includes('peerHeaderLabel(peer)'))
check('本机目录用系统目录选择器', client.includes("ctx.get('remote.directoryPicker')") && client.includes('pickDirectory: pickLocalDirectory'))
// 桌面端优先走 preload 桥：弹的是以主窗口为属主的系统选择窗，不会跑到后面、连点复用同一个窗。
check('本机目录优先用桌面桥的属主选择窗', client.includes('globalThis.__DSH_DIRECTORY_PICKER__') && client.includes('typeof desktopPicker?.pick === \'function\''))
check('桌面桥只取字符串结果', client.includes("typeof picked === 'string' ? picked : ''"))
// 端类型：内核主机名带标记（名字@desktop），面板只换词，名称与备注的优先级不动。
check('内核主机名带端类型标记', host.includes("'--hostname', `${hostname()}@${NODE_KIND}`") && host.includes("const NODE_KIND = 'desktop'"))
check('主机名按最后一个 @ 拆出类型', host.includes('export function splitNodeLabel') && host.includes('text.lastIndexOf(\'@\')'))
check('节点表有类型列且用词是桌面端/手机端/未知', client.includes("h('th', { style: styles.th }, '类型')") && client.includes("const NODE_KIND_WORDS = { desktop: '桌面端', mobile: '手机端', unknown: '未知' }"))
check('备注仍优先于机器名', client.includes("return note === '' ? name : `${note}(${name})`"))
// 手机端暂时进不去：左栏入口、底部切换器、固定按钮都不给它，节点表里仍留一行看类型。
check('手机端不能进：固定按钮与左栏/切换器都过滤', client.includes("const canEnterPeer = (peer) => peer?.kind !== 'mobile'") && client.includes('publishCatalog(peersForMode(latestPeers, latestMode).filter(canEnterPeer), latestMode)') && client.includes('enterable.forEach((peer, index) =>') && client.includes('pin === undefined || canEnterPeer(peer) === false ? null : h(\'button\', {'))
check('对端选择器照 Windows 选择文件夹：导航组 + 根目录下拉 + 列名称/修改日期/类型', client.includes("navButton('上一级'") && client.includes("navButton('回到工作目录'") && client.includes('syncPicker.roots.map') && client.includes("h('span', null, '修改日期')") && client.includes("'文件夹：'"))
check('对端选择器失败不改当前目录', client.includes('input: previous.path'))
check('对端选择器也列出文件', client.includes('entry.directory === true ? folderGlyph(14) : fileGlyph(14)') && client.includes('这个目录是空的'))
check('根下拉列的是根下一级：宿主问对端要盘符/', host.includes('/remote-peers/fs/roots') && host.includes('roots: await peerRootDirs') && host.includes('export function rootDirsOf') && client.includes('roots: Array.isArray(roots.roots) ? roots.roots : []'))
check('当前根按下去不动，换盘才跳', client.includes('const rootHere = syncPicker.roots.reduce') && client.includes('if (event.target.value !== rootHere) go(event.target.value)'))
// 对端只有一档权限：需要整机路径的同步只能在对端挂带 token 的临时提权，不改它的权限设置。
check('对端可被临时提权', host.includes("url.pathname === '/remote-peers/ssh/elevate'") && host.includes("case 'ssh/elevate/peer'"))
check('提权只认领到那条连接', host.includes('sshAccessFor(client)') && host.includes('dshElevationUntil') && host.includes("`${authSecret}#${elevation.token}`"))
check('提权凭据按请求方分开存', host.includes('sshElevationGrants') && host.includes('SSH_ELEVATION_MAX') && host.includes('sshPruneElevations'))
check('提权不落盘且自动过期', host.includes('SSH_ELEVATION_TTL') && host.includes('until <= now'))
check('提权可以被记住、不随选择器撤销', host.includes('SSH_ELEVATION_FOREVER') && !client.includes("call('ssh/elevate/peer', { id: peerId"))
check('本端记住的提权凭据落盘：插件重载后不用重新同意', host.includes("join(sshDir, 'elevations.json')") && host.includes('savePeerElevations()') && host.includes('readSshJson(sshElevationsPath())'))
check('同步浏览需要完全权限', client.includes("!== 'full'") && client.includes('同意并继续') && client.includes("mode: 'full', ttlMs"))
check('新建记录两端开关默认关', client.includes('enabledLocal: false') && client.includes('enabledRemote: false'))
check('添加完问是否立即开始', client.includes('现在开始同步吗') && client.includes('enabledLocal: true, enabledRemote: true'))
check('总开关只管本机：不推给对端', !host.includes('async function syncPushMaster') && !host.includes('peerJson(peer, \'/remote-peers/sync/master\''))
check('没有「对端关本机」这条路径', !host.includes("'/remote-peers/sync/master'"))
// 启动卡住要说得清：分阶段、给下载进度、把失败原文留在面板上。
check('同步启动分阶段', host.includes("syncSetPhase('download'") && host.includes("syncSetPhase('init'") && host.includes("syncSetPhase('start'"))
// 阶段要赶在第一个 await 之前落到面板上：准备启动、生成配置、启动实例都不能靠后就只留一句「还没开始启动」。
check('启动先报准备启动', host.includes("syncSetPhase('start', '准备启动')") && !client.includes('还没开始启动'))
// 死实例留下的子进程句柄不能当成「已跑着」直接返回，要确认实例应答。
check('句柄在也要核实实例', host.includes('if (syncChild !== undefined) {') && host.includes('      syncChild = undefined'))
check('下载报进度', host.includes("content-length") && host.includes('download: { received: syncDownload.received'))
check('启动失败留在面板上', host.includes('syncLastError = String(error?.message ?? error)') && client.includes('启动失败：'))
check('未就绪给阶段说明与重试', client.includes('正在下载同步引擎') && client.includes("'重试'"))
// 面板与报错只提「同步引擎」：不暴露底层工具名。
check('文案不提同步工具名', !client.includes('Syncthing 配置') && !client.includes('启动 Syncthing') && !client.includes('下载 Syncthing') && !host.includes('没有可自动下载的 Syncthing') && !host.includes('20 秒内没有就绪（详见 ${syncLogName}）'))
// 记录镜像只在发出去时换一次视角，接收侧照原样收；换两次会把两端目录对调回发起方视角。
check('镜像记录只换一次视角', host.includes('function syncRecordForPeer') && !host.includes('syncRecordForPeer(incoming)'))
check('镜像记录带机器名，清单里没这个节点也能显示', host.includes('fromName: hostname()') && client.includes('record.peerName'))
check('启停两端一起改', client.includes('enabledLocal: turningOn, enabledRemote: turningOn'))
check('同步面板跑起来之后持续刷新', client.includes('void loadSync() }, 2000)'))
check('忽略列表随记录镜像', host.includes('ignores: record.ignores') && client.includes("record: { ...record, ignores: lines }"))
// Syncthing 的监听字段是 listenAddresses（数组）：写成单数会被静默丢掉，退回默认 22000 口。
check('同步监听口绑全体网卡', host.includes('listenAddresses: [`tcp://0.0.0.0:${state.listenPort}`]') && !host.includes('listenAddress: `'))
check('网关节点的同步口走转发口', host.includes('GATEWAY.syncPortBase') && host.includes('function syncDeviceAddressOf') && host.includes("method: 'PUT'"))
// folder 一律双向：只发/只收不出现在业务里，「谁为准」只在启用前清一次目录。
check('folder 固定双向', host.includes("type: 'sendreceive',") && !host.includes('SYNC_FOLDER_TYPES'))
check('首同步按模式清目标目录', host.includes('async function syncPrime(record, peer)') && host.includes('syncClearPeerDir') && host.includes('syncClearLocalDir'))
check('清理只做一次', host.includes('if (!record.primed)') && host.includes("syncPatchRecord(record.uuid, { primed: true })"))
check('镜像记录不触发清理', host.includes('record.primed = true'))
// 对端是 Windows：盘符路径按它的写法显示，读目录内部仍走 `/`。
check('对端 Windows 路径显示反斜杠', client.includes('function nativePeerPath') && client.includes('nativePeerPath(record.peerPath)'))
// 最近同步不占面板正文：记录行一个小入口，弹窗里按这条记录的 folder 过滤。
check('最近同步改小入口', client.includes("setSyncRecent(record)") && client.includes('function renderSyncRecentDialog') && client.includes('item.folder === folderId'))
check('卡片正文不再列最近同步', !client.includes("h('span', null, '最近同步')"))
// 最近同步落盘：重启后接得上，只留 20 条，每条带完成时刻。
check('最近同步落盘', host.includes("syncRecentFile = join(syncRootDir, 'recent.json')") && host.includes('SYNC_RECENT_KEEP = 20') && host.includes('function syncRecentLoad'))
check('最近同步显示时间', client.includes('stampOf(item.at)') && client.includes('date.getMonth()'))

// 自建中继：公共 / 自建二选一，自建逐行填地址，脚本安装与卸载各一段。
const relayDialogSource = client.slice(client.indexOf('function renderRelayDialog()'), client.indexOf('function renderPeerNoteDialog()'))
check('中继在卡片上有入口', client.includes("}, '中继')") && client.includes('function renderRelayDialog()') && client.includes('openRelay'))
check('中继弹窗挂在连接方式页的渲染树里', client.includes('relayOpen ? renderRelayDialog() : null'))
check('弹窗里两种中继二选一', client.includes("tab('public', '公共中继')") && client.includes("tab('custom', '自建中继')") && client.includes('styles.peerTabs'))
// 一个端口上 tcp/udp/ws 都在监听，地址行只填地址与端口，不再选协议。
check('自建按行填地址与端口', client.includes('styles.relayRow') && client.includes('RELAY_PORT = 11010')
  && relayDialogSource.includes("'aria-label': '中继地址'") && !relayDialogSource.includes("h('select'"))
check('安装与卸载各一段脚本', client.includes("copyButton('install'") && client.includes("copyButton('uninstall'") && host.includes('function relayScriptOf(mode)'))
check('卸载脚本不带安装分支', !host.includes("mode === 'uninstall'") || host.includes('if (mode === \'uninstall\') {'))
check('脚本下载源有镜像兜底', host.includes('ghfast.top') && host.includes('gh-proxy.com') && host.includes('ghproxy.net'))
check('网络名前缀可配且默认 dsh-remote-', host.includes("networkPrefix: 'dsh-remote-'") && host.includes('const newNetworkName = () =>') && client.includes('网络名前缀'))
check('中继配置落盘并随码传播', host.includes('gateway.relaySource') && host.includes("if (gateway.relaySource === 'default' && code.relay.length > 0)") && host.includes("case 'gateway/relay'"))
check('卡片显示当前中继', client.includes('公共中继') && client.includes('relayText'))
// 中文说明不能用等宽字体：CJK 在等宽里回退成宽字形，看着比同号的地址大一号。
check('公共中继不套等宽字体', client.includes("gateway?.relaySource === 'custom' ? styles.mono : { fontSize: 12.5 }"))
// 默认 tcp，卡片上不摆协议前缀；只有非 tcp 才显示。
check('卡片中继不摆 tcp 前缀', client.includes("replace(/^tcp:\\/\\//u, '')"))
// 每行都能试连：只做 TCP 握手，失败原因按「防火墙上能改的那几样」说人话。
check('中继可以逐行试连', client.includes('probeRelayRow(index, row)') && client.includes("call('gateway/relay-probe'")
  && host.includes('function probeRelay(row)') && host.includes("case 'gateway/relay-probe'") && host.includes('probeTimeout: 3000'))
check('试连失败说人话', host.includes("ECONNREFUSED: '端口没开'") && host.includes("'3 秒内没响应'"))
// 弹窗在组件作用域渲染，只能读组件状态与模块常量；误引用 renderConnectionModes 里的局部量会整页白屏。
check('中继弹窗只读组件级数据', relayDialogSource.includes('dialogShell(close, 400')
  && !/gatewayEnabled|lanEnabled|lanBusyHere|refreshing|resetting/u.test(relayDialogSource))
// loadGateway 在建网/改前缀时读这两个常量；声明必须排在调用之前，否则 apply 一进来就命中 TDZ。
check('中继常量声明先于 loadGateway 调用', host.indexOf('const NETWORK_PREFIX_RE') >= 0
  && host.indexOf('const RELAY_PROTOS') >= 0
  && host.indexOf('const NETWORK_PREFIX_RE') < host.indexOf('let gateway = loadGateway(gatewayFile)')
  && host.indexOf('const RELAY_PROTOS') < host.indexOf('let gateway = loadGateway(gatewayFile)'))

// 提权票只在对端内存里，对端重启就没了；连接前先核对，别拿失效的票冒充整机权限。
check('提权票连接前先向对端核对', host.includes('async function liveElevationOf(peerEntry)')
  && host.includes('await liveElevationOf(peerEntry)')
  && host.includes('function sshElevationOf(token)')
  && host.includes("'/remote-peers/ssh/elevation'"))
// 对端重启后票没了但本地还记着：被拒时就地作废，别让人一直看到「不允许访问」。
check('提权票失效当场作废', host.includes('function dropStaleElevation(session)')
  && host.includes('dropStaleElevation(session)')
  && host.includes('对端的整机授权已经失效'))

// 同 home 的重复实例会互抢连接，对端就显示「未连接」：起新实例前先按 home 全清。
check('同步实例按 home 清残留', host.includes('async function killSyncStrays()')
  && host.includes('await killSyncStrays()')
  && host.includes("$_.CommandLine -like '*--home="))

// 口令不是插件自己造的东西：它由网络密钥派生，界面上一处都不出现，用户只需要管连接码。
check('口令由网络密钥派生', host.includes('const peerKey = () => (gateway.network.secret === \'\' ? \'\' : gatewayTokenOf(gateway.network.secret))')
  && host.includes('peerKeyMatches(req.headers, peerKey())')
  && !host.includes('ensureToken')
  && !host.includes('token/reset'))
check('界面不再有共享密钥', !client.includes('共享密钥')
  && !client.includes('token/reset')
  && !client.includes("field('密钥'"))
// 没入网就没有口令：端口一律不开。
check('没有网络就不监听', host.includes("if (activePeerKey === '') {")
  && host.includes('本机还没入网：监听口由虚拟地址算出'))
// 端口全部是约定值：不再顺移，也不再交给系统分配。
check('端口不顺移', !host.includes('freePort') && !host.includes('listen(0)') && !host.includes('settings.listenPort'))
check('九个端口都在同一张段位表里', ['portBase: 20000', 'sshListenBase: 20300', 'syncListenBase: 20600', 'forwardPortBase: 20900', 'sshPortBase: 21200', 'syncPortBase: 21500', 'guiPort: 21800', 'rpcPort: 21810', 'relayListenPort: 21820'].every((item) => host.includes(item)))
check('打招呼带版本', host.includes('version: readOwnVersion()'))
check('不再按版本号判对方好不好', !client.includes('版本不一致'))
check('局域网模式已删除', !host.includes("settleMode('lan')") && !host.includes("case 'lan/enable'") && !client.includes('lanAction'))
// 老版本生成的密钥文件不再读，留着只会让人以为还要管它。
check('老密钥文件直接清掉', host.includes('function dropLegacyToken') && host.includes('dropLegacyToken(stateDir)'))

finish()
