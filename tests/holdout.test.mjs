/**
 * 打包排除（`scripts/holdout.mjs`）：清单必须覆盖「会把编译产物/仓库材料带进包」的项，
 * 且在没有待放回内容时 `restore()` 幂等（`apply()` 开头靠它自愈中断的发布）。
 *
 * 不在这里跑 `apply()`：它会删掉 `ssh2/lib/protocol/crypto/build`（本机编译产物），不可逆。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { HOLDOUT_PLAN, restore } from '../scripts/holdout.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const holdout = join(root, '.pack-holdout')

describe('holdout 清单', () => {
  it('ssh2 的可选原生依赖全部在排除清单里（漏一项就带进 MSVC 编译产物）', () => {
    assert.deepEqual([...HOLDOUT_PLAN.nativeOptional].sort(), ['buildcheck', 'cpu-features', 'nan'])
    assert.ok(Object.isFrozen(HOLDOUT_PLAN.nativeOptional))
  })

  it('ssh2 仓库材料（test/examples/文档/CI 配置）全部在排除清单里', () => {
    const listed = [...HOLDOUT_PLAN.ssh2RepoOnly]
    for (const name of ['test', 'examples', '.github', 'README.md', 'SFTP.md', '.eslintrc.js', '.eslintignore']) {
      assert.ok(listed.includes(name), `清单缺少 ssh2/${name}`)
    }
    assert.ok(Object.isFrozen(HOLDOUT_PLAN.ssh2RepoOnly))
  })

  it('两份清单没有交集（同一项不该被两类规则同时挪动）', () => {
    const overlap = HOLDOUT_PLAN.nativeOptional.filter((name) => HOLDOUT_PLAN.ssh2RepoOnly.includes(name))
    assert.deepEqual(overlap, [])
  })
})

describe('restore 幂等', () => {
  it('上一次发布中断留下的状态能被消化掉，不抛错', (t) => {
    if (!existsSync(holdout)) {
      t.diagnostic('没有残留的 .pack-holdout，跳过自愈检查')
      return
    }
    assert.doesNotThrow(() => restore())
    assert.equal(existsSync(holdout), false, 'restore 之后不该留下 .pack-holdout')
  })

  it('没有待放回内容时返回空数组、不留目录', () => {
    assert.deepEqual(restore(), [])
    assert.equal(existsSync(holdout), false)
  })
})
