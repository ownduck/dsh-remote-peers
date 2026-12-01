// 探针：把插件 vendor 的 pdf.min.mjs 按运行时同样的方式装成模块（data: URL 走 import()，
// 等价于渲染器里的 blob: URL），确认命名空间里确实有渲染要用的那几个符号。
import { readFileSync } from 'node:fs'
import { check, equal, finish } from './_check.mjs'

const source = readFileSync(new URL('../vendor/pdfjs/pdf.min.mjs', import.meta.url), 'utf8')
const url = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`
const namespace = await import(url)

check('命名空间有导出（不是空对象）', Object.keys(namespace).length > 0)
equal('getDocument 是函数', typeof namespace.getDocument, 'function')
equal('PDFWorker.create 是函数', typeof namespace.PDFWorker?.create, 'function')
check('GlobalWorkerOptions 可用（浏览器里是单例对象，node 下是构造函数）', namespace.GlobalWorkerOptions !== undefined)
check('版本号是 6.x（与主体文档预览同版本）', String(namespace.version ?? '').startsWith('6.'))
equal('渲染器取的是命名空间本身而不是 default', typeof namespace.default, 'undefined')
finish()
