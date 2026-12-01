/**
 * probe 的检查点收集器：把「屏幕上打一行 true/false」变成「跑完一次性判定」。
 *
 * 冒烟脚本原来的问题是被改坏了也 exit 0 —— `console.log('正文未空白:', cond)` 只把 false
 * 打到屏幕上等人看。这里统一收集：任一检查点失败，`finish()` 以非零退出，`npm test` 才有红绿。
 *
 * 用法：
 *   import { check, equal, finish } from './_check.mjs'
 *   check('正文未空白', texts.includes('这条会话没有可读的文本消息') === false)
 *   equal('监听端口', status.port, 37166)
 *   finish()   // 替代 process.exit(0)
 */
const failures = []
let total = 0

/**
 * 记录一个布尔检查点。
 * @param label - 检查点文案（失败时原样打印）
 * @param value - 期望为真的判定值
 */
export function check(label, value) {
  total += 1
  if (value) {
    console.log(`ok   ${label}`)
    return
  }
  failures.push(label)
  console.error(`FAIL ${label}`)
}

/**
 * 记录一个相等检查点，失败时把两边都打出来。
 * @param label - 检查点文案
 * @param actual - 实际值
 * @param expected - 期望值
 */
export function equal(label, actual, expected) {
  check(`${label}（期望 ${String(expected)}，实际 ${String(actual)}）`, Object.is(actual, expected))
}

/**
 * 汇总并以退出码结束进程。失败项全部打完再退出，方便一次看完。
 */
export function finish() {
  if (failures.length === 0) {
    console.log(`\n${total} 个检查点全部通过`)
    process.exit(0)
  }
  console.error(`\n${total} 个检查点，失败 ${failures.length}：`)
  for (const label of failures) console.error(`  - ${label}`)
  process.exit(1)
}
