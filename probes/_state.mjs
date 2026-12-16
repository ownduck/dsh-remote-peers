// 探针共享取数：本机网关的密钥与状态目录不写死个人路径。
// 优先 `RP_STATE_DIR`，否则按 DSH 的约定取 `$DSH_HOME/remote-peers`。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gatewayTokenOf } from '../index.mjs'

/** 本插件状态目录（`gateway.json` / `peers.json` 所在）。 */
export function stateDir() {
  return process.env.RP_STATE_DIR ?? join(process.env.DSH_HOME ?? '.', 'remote-peers')
}

/** 复用本机已解压的内核：`RP_GW_CORE` 优先，否则在状态目录 `easytier/<版本>/` 下挑最新一份；拿不到返回空串（交给插件自动下载）。 */
export function localCorePath() {
  if (typeof process.env.RP_GW_CORE === 'string' && process.env.RP_GW_CORE !== '') return process.env.RP_GW_CORE
  const exe = process.platform === 'win32' ? 'easytier-core.exe' : 'easytier-core'
  const base = join(stateDir(), 'easytier')
  let best = ''
  let bestKey = [-1, -1, -1]
  const greater = (a, b) => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]
  for (const name of readdirSync(base, { withFileTypes: true })) {
    if (!name.isDirectory()) continue
    const candidate = join(base, name.name, exe)
    if (!existsSync(candidate)) continue
    const key = name.name.split('.').map((part) => Number.parseInt(part, 10))
    if (key.length === 3 && key.every((n) => Number.isInteger(n)) && greater(key, bestKey)) {
      best = candidate
      bestKey = key
    }
  }
  return best
}

/** 本机网关的入网口令：由 `gateway.json` 里的网络密钥按约定派生，不再单独存一份。 */
export function readLocalToken() {
  const gateway = JSON.parse(readFileSync(join(stateDir(), 'gateway.json'), 'utf8'))
  const secret = String(gateway?.network?.secret ?? '')
  if (secret === '') throw new Error('gateway.json 里没有网络密钥')
  return gatewayTokenOf(secret)
}
