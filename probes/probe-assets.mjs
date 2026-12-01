// 冒烟：预览库改按需取回后，宿主 asset 白名单、路由响应与文件本身都要对得上。
// 直接调路由的 fetch（就是 handle() 里用的那个函数），不依赖真监听。
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../index.mjs'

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
const get = (name) => route.fetch(new Request(`http://local/api/remote-peers/asset?name=${encodeURIComponent(name)}`))

const checks = []
const assets = [
  ['pdf.min.mjs', 'pdfjs/pdf.min.mjs'],
  ['pdf.worker.min.mjs', 'pdfjs/pdf.worker.min.mjs'],
  ['xlsx.full.min.js', 'xlsx/xlsx.full.min.js'],
  ['pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap', 'pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap'],
  ['pdfjs/wasm/qcms_bg.wasm', 'pdfjs/wasm/qcms_bg.wasm'],
]
for (const [name, onDisk] of assets) {
  const response = await get(name)
  const body = Buffer.from(await response.arrayBuffer())
  const disk = statSync(join('vendor', onDisk)).size
  checks.push([name, response.status, response.headers.get('content-type'), body.length === disk && disk > 0])
}
checks.push(['未知资源', (await get('../../etc/passwd')).status, null, null])
checks.push(['目录穿越', (await get('pdfjs/cmaps/../pdf.min.mjs')).status, null, null])

for (const [name, status, type, matches] of checks) console.log(name, '→', status, type ?? '', matches === null ? '' : `bytes=${matches}`)
console.log('缓存头:', (await get('pdf.min.mjs')).headers.get('cache-control'))

// pdf.min.mjs 必须是自足 ESM：有静态 import 就会在 blob: 里解析失败。
const pdfLib = readFileSync(join('vendor', 'pdfjs', 'pdf.min.mjs'), 'utf8')
const staticImports = [...pdfLib.matchAll(/\bimport\s*(?:[\w*{]|\()/gu)].map((m) => pdfLib.slice(m.index, m.index + 40))
const workerSource = readFileSync(join('vendor', 'pdfjs', 'pdf.worker.min.mjs'), 'utf8')
const workerImports = [...workerSource.matchAll(/\bimport\s+[^(\s]/gu)].length
console.log('pdf.min.mjs 静态 import 次数:', staticImports.length, staticImports.slice(0, 3))
console.log('pdf.worker.min.mjs 静态 import 次数:', workerImports, '| import.meta.url:', workerSource.includes('import.meta.url'))

const { rmSync } = await import('node:fs')
rmSync(stateDir, { recursive: true, force: true })
process.exit(0)
