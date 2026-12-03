// 冒烟：按宿主的 ModuleLoader 外壳执行 lib/client.js，确认导出的插件面，并守住「首屏不膨胀」。
// 预览库（pdfjs / SheetJS）与 worker 源码都不该出现在首屏 bundle 里，它们走 asset 路由按需取。
import { readFileSync, statSync } from 'node:fs'
import vm from 'node:vm'
import { check, equal, finish } from './_check.mjs'

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const bytes = statSync(new URL('../lib/client.js', import.meta.url)).size

const reactStub = {
  Component: class { constructor(props) { this.props = props } },
  createElement: () => ({ type: 'div' }),
  Fragment: 'fragment',
  useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  createContext: () => ({ Provider: null }),
}

let captured = null
const sandbox = {
  window: {
    __ModuleLoader__: {
      load: (entry) => {
        captured = entry
      },
    },
  },
  console,
  setTimeout,
  clearTimeout,
  Promise,
  URL,
  TextEncoder,
  TextDecoder,
  fetch: () => Promise.reject(new Error('no network in probe')),
  document: undefined,
  require: (name) => (name === 'react' ? reactStub : undefined),
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'lib/client.js' })

equal('loader id', captured?.id, 'dsh-remote-peers')
equal('factory 是函数', typeof captured?.factory, 'function')

const exportsObject = captured?.factory((name) => {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require: ${name}`)
})
equal('name', exportsObject?.name, 'remote-peers')
check('inject 是 Client 面的 slots 与 layout', exportsObject?.inject?.join(',') === 'slots,layout')
equal('apply 是函数', typeof exportsObject?.apply, 'function')

// 首屏不内联渲染库：这几个标记只该出现在 vendor/ 与 asset 路由那一侧。
check('首屏不含 pdfjs 实现（PDFDocumentLoadingTask 不在 bundle 里）', code.includes('PDFDocumentLoadingTask') === false)
check('首屏不含 SheetJS 实现（make_xlsx_lib 不在 bundle 里）', code.includes('make_xlsx_lib') === false)
check('首屏不含 pdf.js worker 源码', code.includes('WorkerMessageHandler') === false)
check('预览库改为运行时动态加载（bundle 里有 import()）', /import\(/u.test(code))
check('SheetJS 改为运行时执行（bundle 里有 new Function）', /new Function/u.test(code))
check('bundle 里没有打包期的 vendor 文本占位', code.includes('pdfjs-dist/') === false)

// 体积守门：未压缩 0.47MB / 压缩 276KB 是当前基线，超过 0.8MB 说明又有人把库塞回来了。
check(`首屏 bundle 不超过 0.8MB（当前 ${(bytes / 1048576).toFixed(2)}MB）`, bytes < 800 * 1024)
finish()
