/**
 * 渲染库资源白名单：预览器首屏不内联库，所有第三方代码都从这里按名字取。
 * 这里错一点，PDF / 表格预览就整个打不开，所以白名单、类型与越界拦截都要钉死。
 */
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveVendorAsset, VENDOR_ASSETS, VENDOR_DIRS } from '../index.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('白名单内容', () => {
  it('三条渲染库都在册，且指向 vendor/ 下的真实文件', () => {
    for (const [name, relative] of Object.entries(VENDOR_ASSETS)) {
      assert.equal(typeof relative, 'string')
      const file = join(root, 'vendor', relative)
      assert.ok(existsSync(file), `缺少资源：vendor/${relative}`)
      assert.ok(statSync(file).size > 100_000, `资源过小：vendor/${relative}`)
      assert.equal(resolveVendorAsset(name)?.relative, relative)
      assert.equal(resolveVendorAsset(name)?.type, 'text/javascript')
    }
  })

  it('只放行三类 pdf.js 二进制目录', () => {
    assert.deepEqual(Object.keys(VENDOR_DIRS).sort(), ['pdfjs/cmaps/', 'pdfjs/standard_fonts/', 'pdfjs/wasm/'])
  })
})

describe('resolveVendorAsset', () => {
  it('cmap / 字体回 octet-stream，wasm 回 application/wasm，ttf 回 font/ttf', () => {
    assert.equal(resolveVendorAsset('pdfjs/cmaps/78-H.bcmap')?.type, 'application/octet-stream')
    assert.equal(resolveVendorAsset('pdfjs/standard_fonts/FoxitSans.ttf')?.type, 'font/ttf')
    assert.equal(resolveVendorAsset('pdfjs/wasm/qcms_bg.wasm')?.type, 'application/wasm')
  })

  it('目录前缀只取最后一段文件名，路径整体仍在该目录下', () => {
    assert.equal(resolveVendorAsset('pdfjs/cmaps/78-H.bcmap')?.relative, 'pdfjs/cmaps/78-H.bcmap')
    assert.equal(resolveVendorAsset('pdfjs/wasm/jbig2.wasm')?.relative, 'pdfjs/wasm/jbig2.wasm')
  })

  it('拒绝目录穿越、子目录、空名与绝对路径', () => {
    for (const name of [
      'pdfjs/cmaps/../pdf.min.mjs',
      'pdfjs/cmaps/../../index.mjs',
      'pdfjs/cmaps/',
      'pdfjs/cmaps/a/b.bcmap',
      'pdfjs/cmaps/..',
      'pdfjs/cmaps/.',
      '/etc/passwd',
      '',
    ]) {
      assert.equal(resolveVendorAsset(name), undefined, `不该放行：${name}`)
    }
  })

  it('不在白名单的文件名一律拒绝（连 index.mjs 也取不到）', () => {
    for (const name of ['index.mjs', 'cordis.patch.yml', 'package.json', 'pdf.mjs', 'pdf.worker.mjs', 'xlsx.mjs']) {
      assert.equal(resolveVendorAsset(name), undefined, `不该放行：${name}`)
    }
  })

  it('不可实例化（Object.freeze），改不动白名单', () => {
    assert.ok(Object.isFrozen(VENDOR_ASSETS))
    assert.ok(Object.isFrozen(VENDOR_DIRS))
  })
})
