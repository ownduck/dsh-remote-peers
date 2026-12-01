// 冒烟：按渲染器真实的装载方式跑一遍两个 vendor 库 ——
// pdf.min.mjs 走「去 ESM 化后 new Function」，xlsx.full.min.js 走 preview.js 里同一套 UMD 包装，
// 并做一次真实的 SheetJS 读写往返。
import { readFileSync } from 'node:fs'
import { check, equal, finish } from './_check.mjs'

const root = new URL('../vendor/', import.meta.url)

function stripVendorEsm(source) {
  let body = source.replaceAll('import.meta.url', '"about:blank"')
  const fields = []
  const hasDefault = /export\s+default\s*/u.test(body)
  body = body.replace(/export\s+default\s*/u, 'const __rpDefault = ')
  body = body.replace(/export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gu, (whole, name) => {
    fields.push([name, name])
    return whole.replace(/^export\s+/u, '')
  })
  body = body.replace(/export\s*\{([^}]*)\}\s*;?/gu, (whole, list) => {
    for (const item of list.split(',')) {
      const parts = item.split(/\s+as\s+/u)
      const local = parts[0].trim()
      if (local === '') continue
      fields.push([(parts[1] ?? parts[0]).trim(), local])
    }
    return ''
  })
  return { body, fields, hasDefault }
}

function evalVendorModule(source) {
  const { body, fields, hasDefault } = stripVendorEsm(source)
  const pairs = fields.map(([exported, local]) => (exported === local ? local : `${JSON.stringify(exported)}:${local}`))
  if (hasDefault) pairs.push('default:__rpDefault')
  return new Function(`"use strict";${body}\nreturn {${pairs.join(',')}};`)()
}

const pdf = evalVendorModule(readFileSync(new URL('pdfjs/pdf.min.mjs', root), 'utf8'))
equal('pdf getDocument 是函数', typeof pdf.getDocument, 'function')
equal('pdf PDFWorker.create 是函数', typeof pdf.PDFWorker?.create, 'function')
check('pdf 版本号是 6.x', String(pdf.version ?? '').startsWith('6.'))

// xlsx：与 preview.js 的 xlsxEngine() 同一套 UMD 包装（module/exports/require/window/self/globalThis）。
const xlsxSource = readFileSync(new URL('xlsx/xlsx.full.min.js', root), 'utf8')
const module = { exports: {} }
const factory = new Function('module', 'exports', 'require', 'window', 'self', 'globalThis',
  `${xlsxSource}\n;return typeof XLSX === 'object' ? XLSX : module.exports`)
factory(module, module.exports, () => { throw new Error('vendor xlsx 不支持 require') }, globalThis, globalThis, globalThis)
const sheet = typeof module.exports.read === 'function' ? module.exports : globalThis.XLSX
equal('SheetJS read 是函数', typeof sheet?.read, 'function')
check('SheetJS 版本是 0.20.x', String(sheet?.version ?? '').startsWith('0.20.'))
const book = sheet.utils.book_new()
sheet.utils.book_append_sheet(book, sheet.utils.aoa_to_sheet([['a', 1], ['b', 2]]), 'S1')
const back = sheet.read(sheet.write(book, { type: 'array', bookType: 'xlsx' }), { type: 'array' })
equal('SheetJS 读写往返后页签名', back.SheetNames.join(','), 'S1')
equal('SheetJS 读写往返后内容', JSON.stringify(sheet.utils.sheet_to_json(back.Sheets.S1, { header: 1 })), '[["a",1],["b",2]]')

// worker 源码按运行时规则处理后必须能被 classic worker 直接执行（这里用 Function 当语法检查）。
const workerBody = stripVendorEsm(readFileSync(new URL('pdfjs/pdf.worker.min.mjs', root), 'utf8')).body
let parses = true
try {
  new Function(`"use strict";${workerBody}`)
} catch (failure) {
  parses = false
  console.error(String(failure?.message ?? failure))
}
check('worker 源码处理后可直接执行（无 ESM 尾巴）', parses)
check('worker 源码已无 import.meta.url', workerBody.includes('import.meta.url') === false)
finish()
