/**
 * 跑 `tests/*.test.mjs`（node:test，原生 ESM，不依赖 tsx）：逐个文件显式列出再交给 `--test`，
 * 免得在 Windows 的 cmd 下依赖 shell 展开通配符。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testsDir = join(root, 'tests')
if (!existsSync(testsDir)) {
  process.stderr.write('tests/ 不存在\n')
  process.exit(1)
}

const specs = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => join('tests', name))
if (specs.length === 0) {
  process.stderr.write('tests/ 下没有 *.test.mjs\n')
  process.exit(1)
}

const result = spawnSync(process.execPath, ['--test', ...specs], { cwd: root, stdio: 'inherit' })
process.exit(result.status ?? 1)
