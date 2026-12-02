// 端到端：SFTP 客户端端点 —— A 连 B 的节点 SSH，在同一条连接上开 sftp 通道，
// 验证：列目录/翻页、stat、下载落盘与复用、目录拒下载、越界按对端权限拦截、HTTP 流、会话关闭后拒答。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.mjs'
import { check, equal, finish } from './_check.mjs'

const root = join(tmpdir(), 'rp-sftp-client-probe')
rmSync(root, { recursive: true, force: true })
const dirA = join(root, 'a')
const dirB = join(root, 'b')
const workB = join(root, 'workspace-b')
mkdirSync(dirA, { recursive: true })
mkdirSync(dirB, { recursive: true })
mkdirSync(join(workB, 'sub'), { recursive: true })
writeFileSync(join(dirA, 'modes.json'), `${JSON.stringify({ active: 'lan' })}\n`)
writeFileSync(join(dirB, 'modes.json'), `${JSON.stringify({ active: 'lan' })}\n`)
writeFileSync(join(workB, 'readme.txt'), 'hello sftp client')
writeFileSync(join(workB, 'sub', 'note.txt'), 'nested')
writeFileSync(join(workB, 'blob.bin'), Buffer.alloc(320 * 1024, 7))

const makeCtx = (slot) => {
  const box = { handler: null, routes: [] }
  const ctx = {
    typertGateway: { wireStream: async function* () {} },
    logger: Object.assign(() => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }), {}),
    get: () => undefined,
    connection: {
      createPeer: () => ({ dispose: async () => {} }),
      createSharedFetchHandler: () => async () => new Response('{"ok":true}'),
      rpc: { handle: (_scope, fn) => { box.handler = fn } },
      fetch: { register: (route) => { box.routes.push(route) } },
    },
    effect: (fn) => fn(),
  }
  return { ctx, box, slot }
}

const a = makeCtx('A')
const b = makeCtx('B')
apply(a.ctx, { listenHost: '127.0.0.1', listenPort: 35790, stateDir: dirA, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36240 })
apply(b.ctx, { listenHost: '127.0.0.1', listenPort: 35791, stateDir: dirB, allowedCidrs: ['127.0.0.0/8'], sshServerPort: 36241, sshWorkspace: workB })

/** 成功取 value；失败原样回 { ok:false, error }，权限类断言要看错误码。 */
const call = async (who, endpoint, payload = {}) => {
  const result = await who.box.handler(endpoint, payload, undefined)
  return result
}
const ok = async (who, endpoint, payload = {}) => {
  const result = await call(who, endpoint, payload)
  if (result?.ok !== true) throw new Error(`${endpoint}: ${result?.error?.message ?? '失败'} | ${result?.error?.code ?? ''}`)
  return result.value
}

await ok(b, 'lan/enable')
await ok(a, 'lan/enable')
await ok(b, 'ssh/enable')

const saved = await ok(a, 'peers/upsert', { name: 'node-b', host: '127.0.0.1', port: 35791, token: readFileSync(join(dirB, 'token'), 'utf8').trim() })

// 一键检测要按四步跑完（对端开关 → 命令通道 → 文件通道 → 目录读取），并且真的摸到目录。
const probe = await ok(a, 'ssh/peerProbe', { id: saved.saved })
equal('检测四步全部通过', probe.steps.map((item) => item.state).join(','), 'ok,ok,ok,ok')
equal('检测给出可用结论', probe.usable, true)
equal('第四步摸到根路径', probe.steps[3].detail, '/')

const session = await ok(a, 'ssh/connect', { id: saved.saved })
equal('建连即带上对端权限档', session.access, 'workspace')

const snapshot = await ok(a, 'ssh/sftp', { sessionId: session.sessionId })
equal('SFTP 概况的权限档', snapshot.access, 'workspace')
check('建连后 sftp 通道还没开（按需开）', snapshot.channel === false)

const listing = await ok(a, 'ssh/sftpList', { sessionId: session.sessionId, path: '/' })
equal('根目录条目数', listing.total, 3)
check('目录排在文件前面', listing.entries[0].directory === true)
equal('根目录路径', listing.path, '/')
equal('父路径', listing.parent, '/')
check('条目带 size/mtime/mode', listing.entries.every((item) => typeof item.size === 'number' && typeof item.mtime === 'number' && typeof item.mode === 'number'))

const opened = await ok(a, 'ssh/sftpList', { sessionId: session.sessionId, path: '/sub' })
equal('子目录条目数', opened.total, 1)
equal('子目录条目名', opened.entries[0].name, 'note.txt')

const paged = await ok(a, 'ssh/sftpList', { sessionId: session.sessionId, path: '/', offset: 1, limit: 1 })
equal('翻页切片长度', paged.entries.length, 1)
check('翻页时把 truncated 标出来', paged.truncated === true)
check('翻页从第二项开始', paged.entries[0].name !== listing.entries[0].name)

const stat = await ok(a, 'ssh/sftpStat', { sessionId: session.sessionId, path: '/readme.txt' })
equal('stat 字节数', stat.size, 17)
check('stat 认得出这是文件', stat.directory === false)

const escaped = await ok(a, 'ssh/sftpList', { sessionId: session.sessionId, path: '/../sub' })
equal('`..` 被折叠成族内路径', escaped.path, '/sub')

// 初始位置：工作区档只有虚拟根，不给盘符、不给整机。
const rootsWs = await ok(a, 'ssh/sftpRoots', { sessionId: session.sessionId })
equal('工作区档从虚拟根开始', rootsWs.initial, '/')
equal('工作区档只有一个根', rootsWs.roots.length, 1)
equal('工作区档可写', rootsWs.writable, true)
check('工作区档回带真实根路径（面包屑用绝对路径）', typeof rootsWs.home === 'string' && rootsWs.home !== '')

// 写侧：建目录 → 分块上传 → 改名 → 删除，逐条对着真实盘验。
const made = await ok(a, 'ssh/sftpMkdir', { sessionId: session.sessionId, path: '/made' })
equal('建目录回父路径', made.parent, '/')
const afterMkdir = await ok(a, 'ssh/sftpList', { sessionId: session.sessionId, path: '/' })
check('建完立刻出现在列表里（目录缓存已失效）', afterMkdir.entries.some((item) => item.name === 'made' && item.directory === true))

const payload = Buffer.from('uploaded by probe')
const putHead = await ok(a, 'ssh/sftpPut', {
  sessionId: session.sessionId,
  path: '/made/put.txt',
  offset: 0,
  data: payload.subarray(0, 8).toString('base64'),
  last: false,
})
check('第一块不标完成', putHead.done === false)
const putTail = await ok(a, 'ssh/sftpPut', {
  sessionId: session.sessionId,
  path: '/made/put.txt',
  offset: 8,
  data: payload.subarray(8).toString('base64'),
  last: true,
})
check('最后一块标完成', putTail.done === true)
equal('上传字节数', putTail.size, payload.length)
equal('上传内容一致', readFileSync(join(workB, 'made', 'put.txt'), 'utf8'), payload.toString('utf8'))

await ok(a, 'ssh/sftpRename', { sessionId: session.sessionId, from: '/made/put.txt', to: '/made/renamed.txt' })
const renamed = await ok(a, 'ssh/sftpStat', { sessionId: session.sessionId, path: '/made/renamed.txt' })
equal('改名后新名字拿得到', renamed.path, '/made/renamed.txt')
const goneOld = await call(a, 'ssh/sftpStat', { sessionId: session.sessionId, path: '/made/put.txt' })
equal('旧名字已经不在', goneOld?.error?.code, 'ssh/sftp-missing')

const occupied = await call(a, 'ssh/sftpRename', { sessionId: session.sessionId, from: '/made/renamed.txt', to: '/sub' })
equal('改名到已存在的位置被拒', occupied?.error?.code, 'ssh/sftp-exists')

await ok(a, 'ssh/sftpRemove', { sessionId: session.sessionId, path: '/made/renamed.txt' })
const removedFile = await call(a, 'ssh/sftpStat', { sessionId: session.sessionId, path: '/made/renamed.txt' })
equal('文件删除后 stat 报不存在', removedFile?.error?.code, 'ssh/sftp-missing')
await ok(a, 'ssh/sftpRemove', { sessionId: session.sessionId, path: '/made' })
check('空目录删得掉', !existsSync(join(workB, 'made')))

// 盘符路径只在 Windows 上成立；其它平台跳过这两项（服务端也只对盘符路径放开绝对寻址）。
const drivePath = process.platform === 'win32' ? 'C:/Windows' : null
if (drivePath !== null) {
  const denied = await call(a, 'ssh/sftpStat', { sessionId: session.sessionId, path: drivePath })
  equal('工作区档不许摸盘符路径', denied?.error?.code, 'ssh/sftp-denied')
}

const download = await ok(a, 'ssh/sftpDownload', { sessionId: session.sessionId, path: '/readme.txt' })
check('下载任务给出本机副本路径', typeof download.localPath === 'string' && download.localPath.endsWith('readme.txt'))

/** 等这条传输从清单里消失（完成即删除）；失败态直接返回。 */
const waitDone = async (who, key) => {
  for (let round = 0; round < 120; round += 1) {
    const status = await ok(who, 'download/status')
    const found = status.transfers.find((item) => item.key === key)
    if (found === undefined) return undefined
    if (found.phase === 'failed') return found
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return 'timeout'
}

const finished = await waitDone(a, download.key)
check('下载在时限内结束', finished === undefined)
check('本机副本真的落盘了', existsSync(download.localPath))
equal('副本内容一致', readFileSync(download.localPath, 'utf8'), 'hello sftp client')

const again = await ok(a, 'ssh/sftpDownload', { sessionId: session.sessionId, path: '/readme.txt' })
check('第二次下载直接复用本机副本', again.reused === true)

const big = await ok(a, 'ssh/sftpDownload', { sessionId: session.sessionId, path: '/blob.bin' })
const bigDone = await waitDone(a, big.key)
check('大文件下载结束', bigDone === undefined)
equal('大文件字节数', readFileSync(big.localPath).length, 320 * 1024)

const dirDownload = await call(a, 'ssh/sftpDownload', { sessionId: session.sessionId, path: '/sub' })
equal('目录不能当文件下载', dirDownload?.error?.code, 'ssh/sftp-is-directory')

const sftpRoute = a.box.routes.find((route) => route.path === '/api/remote-peers/sftp')
check('SFTP 流路由已注册', sftpRoute !== undefined)
const streamResponse = await sftpRoute.fetch(new Request(`http://127.0.0.1/api/remote-peers/sftp?sessionId=${session.sessionId}&path=/readme.txt`))
equal('HTTP 流状态码', streamResponse.status, 200)
equal('HTTP 流 content-length', streamResponse.headers.get('content-length'), '17')
equal('HTTP 流内容', Buffer.from(await streamResponse.arrayBuffer()).toString('utf8'), 'hello sftp client')

const headResponse = await sftpRoute.fetch(new Request(`http://127.0.0.1/api/remote-peers/sftp?sessionId=${session.sessionId}&path=/readme.txt`, { method: 'HEAD' }))
equal('HEAD 只回头', headResponse.status, 200)

const dirStream = await sftpRoute.fetch(new Request(`http://127.0.0.1/api/remote-peers/sftp?sessionId=${session.sessionId}&path=/sub`))
equal('目录走流路由被挡回', dirStream.status, 400)

const missingSession = await sftpRoute.fetch(new Request('http://127.0.0.1/api/remote-peers/sftp?sessionId=ssh-nope&path=/readme.txt'))
equal('未知会话流路由 404', missingSession.status, 404)

// 对端切到「仅可查看」：浏览照常，写操作在这一层就被挡住，不必等对端报失败。
await ok(b, 'ssh/access', { mode: 'readonly' })
const readonlySnapshot = await ok(a, 'ssh/sftp', { sessionId: session.sessionId })
equal('切只读后的权限档', readonlySnapshot.access, 'readonly')
const readonlyRoots = await ok(a, 'ssh/sftpRoots', { sessionId: session.sessionId })
check('只读档标记为不可写', readonlyRoots.writable === false)
const readonlyMkdir = await call(a, 'ssh/sftpMkdir', { sessionId: session.sessionId, path: '/nope' })
equal('只读档拒绝建目录', readonlyMkdir?.error?.code, 'ssh/sftp-readonly')
const readonlyPut = await call(a, 'ssh/sftpPut', { sessionId: session.sessionId, path: '/nope.txt', offset: 0, data: '', last: true })
equal('只读档拒绝上传', readonlyPut?.error?.code, 'ssh/sftp-readonly')
const readonlyRemove = await call(a, 'ssh/sftpRemove', { sessionId: session.sessionId, path: '/readme.txt' })
equal('只读档拒绝删除', readonlyRemove?.error?.code, 'ssh/sftp-readonly')

// 对端切到完全权限：盘符路径不再被拦，且面板刷到的档跟着变。
await ok(b, 'ssh/access', { mode: 'full' })
const refreshed = await ok(a, 'ssh/sftp', { sessionId: session.sessionId })
equal('重新打开面板刷到新权限档', refreshed.access, 'full')
// 初始位置按平台给：Windows 列出真实存在的盘，其它平台从根目录开始。
const rootsFull = await ok(a, 'ssh/sftpRoots', { sessionId: session.sessionId })
check('完全权限档标记为可写', rootsFull.writable === true)
check('完全权限档至少给出一个根', rootsFull.roots.length >= 1)
if (process.platform === 'win32') {
  check('Windows 完全权限档列的是盘符', rootsFull.roots.every((root) => /^[A-Za-z]:\/$/u.test(root.path)))
  check('多盘时初始停在选盘视图', rootsFull.roots.length < 2 || rootsFull.initial === '')
} else {
  equal('posix 完全权限档从根目录开始', rootsFull.initial, '/')
}
if (drivePath !== null) {
  const driveList = await ok(a, 'ssh/sftpList', { sessionId: session.sessionId, path: drivePath, limit: 3 })
  check('完全权限下盘符路径可列', driveList.path === drivePath)
  equal('盘符路径的上一层是盘符根', driveList.parent, 'C:/')
}

await ok(a, 'ssh/close', { sessionId: session.sessionId })
const afterClose = await call(a, 'ssh/sftpList', { sessionId: session.sessionId, path: '/' })
equal('会话关掉后不再答 SFTP 请求', afterClose?.error?.code, 'ssh/no-session')

// 对端关掉开关后，检测应停在第一步，且不把「可用」挂出来（局域网仍开着，失败只能来自开关）。
await ok(b, 'ssh/disable')
const offProbe = await ok(a, 'ssh/peerProbe', { id: saved.saved })
equal('对端关闭时检测停在第一步', offProbe.steps.length, 1)
equal('第一步标记失败', offProbe.steps[0].state, 'fail')
equal('检测不给可用结论', offProbe.usable, false)

await ok(a, 'lan/disable')
await ok(b, 'lan/disable')
rmSync(root, { recursive: true, force: true })
finish()
