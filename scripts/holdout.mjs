/**
 * 发布前的打包排除：`npm pack` / `npm publish` 的 bundled 递归会把 `node_modules` 里的
 * 东西原样带走，这里在切 tarball 之前把两类不参与运行的内容挪开：
 *
 * - ssh2 的可选原生依赖（`cpu-features` / `nan` / `buildcheck`）与它的原生加密扩展构建目录；
 *   缺了它们 ssh2 自动走纯 JS 实现，留着会把本机 MSVC 的 `.pdb`/`.obj` 一起打进包
 *   （实测单是 `cpu-features` 就有 10 MB、163 个文件）。
 * - ssh2 自带的 `test`/`examples`/文档/CI 配置：纯仓库材料，运行时不读，约 120 个文件。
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
const parkedPackages = join(holdout, 'packages')
const parkedSsh2 = join(holdout, 'ssh2')
const nativeOptional = ['cpu-features', 'nan', 'buildcheck']
/** ssh2 里只属于仓库的材料：运行时不会读，留着纯占体积与文件数。 */
const ssh2RepoOnly = ['test', 'examples', '.github', 'README.md', 'SFTP.md', '.eslintrc.js', '.eslintignore']

/** 排除清单（测试与文档引用同一份真值，避免清单被悄悄改窄）。 */
export const HOLDOUT_PLAN = Object.freeze({
  nativeOptional: Object.freeze([...nativeOptional]),
  ssh2RepoOnly: Object.freeze([...ssh2RepoOnly]),
})

/**
 * 把上次挪开的内容放回 `node_modules`。
 * @returns 放回的包名与 ssh2 条目（没有可放回的就返回空数组）
 */
export function restore() {
  if (!existsSync(holdout)) return []
  const restored = []
  if (existsSync(parkedPackages)) {
    for (const name of readdirSync(parkedPackages)) {
      const target = join(nodeModules, name)
      const parked = join(parkedPackages, name)
      if (!existsSync(target)) renameSync(parked, target)
      else rmSync(parked, { recursive: true, force: true })
      restored.push(name)
    }
  }
  if (existsSync(parkedSsh2)) {
    const ssh2 = join(nodeModules, 'ssh2')
    mkdirSync(ssh2, { recursive: true })
    for (const name of readdirSync(parkedSsh2)) {
      const target = join(ssh2, name)
      const parked = join(parkedSsh2, name)
      if (!existsSync(target)) renameSync(parked, target)
      else rmSync(parked, { recursive: true, force: true })
      restored.push(`ssh2/${name}`)
    }
  }
  rmSync(holdout, { recursive: true, force: true })
  return restored
}

/**
 * 挪开打包不该带的内容，并删掉 ssh2 本机编出来的加密加速件。
 * @returns 被挪开的条目
 */
export function apply() {
  restore()
  rmSync(join(nodeModules, 'ssh2', 'lib', 'protocol', 'crypto', 'build'), { recursive: true, force: true })
  mkdirSync(parkedPackages, { recursive: true })
  mkdirSync(parkedSsh2, { recursive: true })
  const parked = []
  for (const name of nativeOptional) {
    const source = join(nodeModules, name)
    if (!existsSync(source)) continue
    renameSync(source, join(parkedPackages, name))
    parked.push(name)
  }
  for (const name of ssh2RepoOnly) {
    const source = join(nodeModules, 'ssh2', name)
    if (!existsSync(source)) continue
    renameSync(source, join(parkedSsh2, name))
    parked.push(`ssh2/${name}`)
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
