/**
 * 跑默认那一组冒烟脚本：全是「不需要运行中的宿主 / EasyTier 内核 / 对端」的自足 probe。
 * 每个 probe 自己用 `_check.mjs` 收集检查点并以退出码表态，这里只负责串起来汇总。
 *
 * 需要真机的 probe（gateway-link / live-gateway / ssh-* / peer-* / stream 等）不在这里跑，
 * 它们要真实的节点与内核，靠人手按需要执行。
 *
 * 用法：npm test（会先 build，再跑这个）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 自足组：无外部依赖，可在任意机器上跑。 */
const selfContained = [
  'probe-client-bundle.mjs',
  'probe-glyphs.mjs',
  'probe-vendor-eval.mjs',
  'probe-pdf-namespace.mjs',
  'probe-pdf-eval.mjs',
  'probe-assets.mjs',
  'probe-modes.mjs',
  'probe-identity.mjs',
  'probe-queue.mjs',
  'probe-stop.mjs',
  'probe-render-page.mjs',
  'probe-session-menu.mjs',
  'probe-sidebar-switch.mjs',
  'probe-ssh-sftp-client.mjs',
  'probe-remote-tools.mjs',
]

if (!existsSync(join(root, 'lib', 'client.js'))) {
  process.stderr.write('lib/client.js 不存在：先跑 npm run build\n')
  process.exit(1)
}

const failed = []
for (const name of selfContained) {
  process.stdout.write(`\n== ${name}\n`)
  const result = spawnSync(process.execPath, [join(root, 'probes', name)], {
    cwd: root,
    stdio: 'inherit',
  })
  if (result.status !== 0) failed.push(name)
}

if (failed.length > 0) {
  process.stderr.write(`\n冒烟失败 ${failed.length} 个：${failed.join(', ')}\n`)
  process.exit(1)
}
process.stdout.write(`\n${selfContained.length} 个自足冒烟脚本全部通过\n`)
