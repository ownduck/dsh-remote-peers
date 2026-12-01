// 冒烟：预览库改按需取回后，宿主 asset 白名单、路由响应与文件本身都要对得上。
// 直接调路由的 fetch（就是 handle() 里用的那个函数），不依赖真监听。
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../index.mjs'
import { check, equal, finish } from './_check.mjs'

const stateDir = join('F:\\data\\var\\dsh\\remote-peers', 'assettest')
const routes = []
const ctx = {
  typertGateway: { wireStream: async function* () {} },
  logger: Object.assign(() => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }), {}),
  get: () => undefined,
  connection: {
    createPeer: () => ({ dispose: async () => {} }),
    createSharedFetchHandler: () => async () => new Response('{"ok":true}'),
    rpc: { handle: () => {} },
    fetch: { register: (route) => routes.push(route) },
  },
  effect: (fn) => fn(),
}

apply(ctx, { listenHost: '127.0.0.1', listenPort: 35879, stateDir, allowedCidrs: ['127.0.0.0/8'] })
await new Promise((resolve) => setTimeout(resolve, 300))

const route = routes.find((item) => item.path === '/api/remote-peers/asset')
check('asset 路由已注册', route !== undefined)
const get = (name) => route.fetch(new Request(`http://local/api/remote-peers/asset?name=${encodeURIComponent(name)}`))

const assets = [
  ['pdf.min.mjs', 'pdfjs/pdf.min.mjs', 'text/javascript'],
  ['pdf.worker.min.mjs', 'pdfjs/pdf.worker.min.mjs', 'text/javascript'],
  ['xlsx.full.min.js', 'xlsx/xlsx.full.min.js', 'text/javascript'],
  ['pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap', 'pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap', 'application/octet-stream'],
  ['pdfjs/wasm/qcms_bg.wasm', 'pdfjs/wasm/qcms_bg.wasm', 'application/wasm'],
]
for (const [name, onDisk, type] of assets) {
  const response = await get(name)
  const body = Buffer.from(await response.arrayBuffer())
  check(`${name} 回 200`, response.status === 200)
  check(`${name} content-type 是 ${type}`, String(response.headers.get('content-type') ?? '').startsWith(type))
  equal(`${name} 字节数与盘上一致`, body.length, statSync(join('vendor', onDisk)).size)
}

const unknown = await get('../../etc/passwd')
equal('未知资源回 404', unknown.status, 404)
const traversal = await get('pdfjs/cmaps/../pdf.min.mjs')
equal('目录穿越回 404', traversal.status, 404)
equal('缓存头 no-store', (await get('pdf.min.mjs')).headers.get('cache-control'), 'no-store')

// pdf.min.mjs 必须是自足 ESM：有静态 import 就会在 blob: 里解析失败。
const pdfLib = readFileSync(join('vendor', 'pdfjs', 'pdf.min.mjs'), 'utf8')
const staticImports = [...pdfLib.matchAll(/\bimport\s+[\w*{]/gu)].map((m) => pdfLib.slice(m.index, m.index + 40))
equal('pdf.min.mjs 无静态 import', staticImports.length, 0)
const workerSource = readFileSync(join('vendor', 'pdfjs', 'pdf.worker.min.mjs'), 'utf8')
equal('pdf.worker.min.mjs 无静态 import', [...workerSource.matchAll(/\bimport\s+[\w*{]/gu)].length, 0)
check('pdf.worker.min.mjs 只靠 import.meta.url 定位自身（运行时替换掉即可）', workerSource.includes('import.meta.url'))

const { rmSync } = await import('node:fs')
rmSync(stateDir, { recursive: true, force: true })
finish()
