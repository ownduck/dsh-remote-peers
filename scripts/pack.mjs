/**
 * 打插件发布包：把 ssh2 及其纯 JS 依赖打进 tarball（bundledDependencies），
 * 安装端直接解包即用——不解析依赖、不跑 install 脚本、不需要 node-gyp。
 *
 * 排除本机编出来的原生件交给 `scripts/holdout.mjs`（`npm publish` 走 `prepack` 时用的是同一份逻辑）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, restore } from './holdout.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const nodeModules = join(root, 'node_modules')
const bundled = ['ssh2', 'asn1', 'bcrypt-pbkdf', 'safer-buffer', 'tweetnacl']

for (const name of bundled) {
  if (!existsSync(join(nodeModules, name, 'package.json'))) throw new Error(`缺少 ${name}：先在本仓库 pnpm install，再打包`)
}

apply()
try {
  execFileSync('npm', ['pack', '--pack-destination', 'dist'], { cwd: root, stdio: 'inherit', shell: true })
} finally {
  restore()
}
