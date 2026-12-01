// 探针：把 pdf.min.mjs 按「去 ESM 化」的老路子编译成对象，验证导出是否完整。
// 现在运行时不走这条路径（走 import(blob:)），保留它是为了比对两种装载方式拿到的符号一致。
import { readFileSync } from 'node:fs'
import { check, equal, finish } from './_check.mjs'

const source = readFileSync(new URL('../vendor/pdfjs/pdf.min.mjs', import.meta.url), 'utf8')

function evalVendorModule(text) {
  const patched = text.replaceAll('import.meta.url', '"about:blank"')
  const defaultAt = patched.lastIndexOf('export default')
  if (defaultAt >= 0) {
    const body = `${patched.slice(0, defaultAt)}return ${patched.slice(defaultAt + 'export default'.length)}`
    return { default: new Function(`"use strict";${body}`)() }
  }
  const exportAt = patched.lastIndexOf('export{')
  if (exportAt < 0) throw new Error('不是预期的 ESM 结构')
  const list = patched.slice(exportAt + 'export{'.length, patched.lastIndexOf('}'))
  const fields = list.split(',').map((item) => {
    const parts = item.split(/\s+as\s+/u)
    const local = parts[0].trim()
    const exported = (parts[1] ?? parts[0]).trim()
    return exported === local ? local : `${JSON.stringify(exported)}:${local}`
  })
  const body = `${patched.slice(0, exportAt)}return {${fields.join(',')}};`
  return new Function(`"use strict";${body}`)()
}

const lib = evalVendorModule(source)
check('去 ESM 化后拿到导出', Object.keys(lib).length > 0)
equal('getDocument 是函数', typeof lib.getDocument, 'function')
equal('PDFWorker.create 是函数', typeof lib.PDFWorker?.create, 'function')
check('GlobalWorkerOptions 可用', lib.GlobalWorkerOptions !== undefined)
check('版本号是 6.x', String(lib.version ?? '').startsWith('6.'))
finish()
