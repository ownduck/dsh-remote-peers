// 探针共享取数：本机网关的密钥与状态目录不写死个人路径。
// 优先 `RP_STATE_DIR`，否则按 DSH 的约定取 `$DSH_HOME/remote-peers`。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gatewayTokenOf } from '../index.mjs'

/** 本插件状态目录（`gateway.json` / `peers.json` 所在）。 */
export function stateDir() {
  return process.env.RP_STATE_DIR ?? join(process.env.DSH_HOME ?? '.', 'remote-peers')
}

/** 本机网关的入网口令：由 `gateway.json` 里的网络密钥按约定派生，不再单独存一份。 */
export function readLocalToken() {
  const gateway = JSON.parse(readFileSync(join(stateDir(), 'gateway.json'), 'utf8'))
  const secret = String(gateway?.network?.secret ?? '')
  if (secret === '') throw new Error('gateway.json 里没有网络密钥')
  return gatewayTokenOf(secret)
}
