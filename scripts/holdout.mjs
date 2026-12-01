/**
 * 发布前的可选原生件排除：把 ssh2 的可选原生依赖（`cpu-features` / `nan` / `buildcheck`）
 * 与它的原生加密扩展构建目录挪出 `node_modules`，`npm pack` / `npm publish` 的 bundled
 * 递归就不会把它们带进 tarball。
 *
 * 缺了这些 ssh2 自动走纯 JS 实现；留着则会把本机 MSVC 的 `.pdb` / `.obj` / `.lib`
 * 等编译中间产物一起打包（实测单是 `cpu-features` 就有 10 MB、163 个文件）。
 *
 * 用法：`node scripts/holdout.mjs apply|restore`。`apply` 前会先 `restore` 一次，
 * 上一次发布中断留下的 `.pack-holdout` 不会把依赖卡在仓库外。
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const nodeModules = join(root, 'node_modules')
const holdout = join(root, '.pack-holdout')
const nativeOptional = ['cpu-features', 'nan', 'buildcheck']

/**
 * 把上次挪开的依赖放回 `node_modules`。
 * @returns 放回的包名（没有可放回的就返回空数组）
 */
export function restore() {
  if (!existsSync(holdout)) return []
  const restored = []
  for (const name of readdirSync(holdout)) {
    const parked = join(holdout, name)
    const target = join(nodeModules, name)
    if (!existsSync(target)) renameSync(parked, target)
    else rmSync(parked, { recursive: true, force: true })
    restored.push(name)
  }
  rmSync(holdout, { recursive: true, force: true })
  return restored
}

/**
 * 挪开打包不该带的原生件，并删掉 ssh2 本机编出来的加密加速件。
 * @returns 被挪开的包名
 */
export function apply() {
  restore()
  rmSync(join(nodeModules, 'ssh2', 'lib', 'protocol', 'crypto', 'build'), { recursive: true, force: true })
  mkdirSync(holdout, { recursive: true })
  const parked = []
  for (const name of nativeOptional) {
    const source = join(nodeModules, name)
    if (!existsSync(source)) continue
    renameSync(source, join(holdout, name))
    parked.push(name)
  }
  return parked
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const action = process.argv[2]
  if (action === 'apply') {
    const names = apply()
    console.log(`已挪开：${names.join(', ') || '（无）'}`)
  } else if (action === 'restore') {
    const names = restore()
    if (names.length > 0) console.log(`已放回：${names.join(', ')}`)
  } else {
    throw new Error('用法：node scripts/holdout.mjs apply|restore')
  }
}
