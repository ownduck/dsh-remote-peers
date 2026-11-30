/**
 * 打插件发布包：把 ssh2 及其纯 JS 依赖打进 tarball（bundledDependencies），
 * 安装端直接解包即用——不解析依赖、不跑 install 脚本、不需要 node-gyp。
 *
 * 打包期间把平台相关的可选原生件挪开：
 * - `ssh2/lib/protocol/crypto/build` 是本机编出来的加密加速件，直接删；
 * - `cpu-features`/`nan`/`buildcheck` 是 ssh2 的可选原生依赖，打包后悄悄放回。
 * 缺了它们，ssh2 在目标机器上自动走纯 JS 实现。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const nodeModules = join(root, 'node_modules')
const holdout = join(root, '.pack-holdout')
const bundled = ['ssh2', 'asn1', 'bcrypt-pbkdf', 'safer-buffer', 'tweetnacl']
const nativeOptional = ['cpu-features', 'nan', 'buildcheck']

for (const name of bundled) {
  if (!existsSync(join(nodeModules, name, 'package.json'))) throw new Error(`缺少 ${name}：先在本仓库 pnpm install，再打包`)
}
rmSync(join(nodeModules, 'ssh2', 'lib', 'protocol', 'crypto', 'build'), { recursive: true, force: true })

mkdirSync(holdout, { recursive: true })
const parked = []
for (const name of nativeOptional) {
  const source = join(nodeModules, name)
  if (!existsSync(source)) continue
  rmSync(join(holdout, name), { recursive: true, force: true })
  renameSync(source, join(holdout, name))
  parked.push(name)
}

try {
  execFileSync('npm', ['pack', '--pack-destination', 'dist'], { cwd: root, stdio: 'inherit', shell: true })
} finally {
  for (const name of parked) renameSync(join(holdout, name), join(nodeModules, name))
  rmSync(holdout, { recursive: true, force: true })
}
