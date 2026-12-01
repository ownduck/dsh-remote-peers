/**
 * 会话语义层（`src/conversation.js`）的口径：模型/权限/预设选择、指标折叠、过程行文案与统计格式化。
 * 这些函数决定会话页上「用哪个模型、多少 tok、缓存命中几成、这步在干什么」，出错不报异常只出错数据。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  cacheHitText,
  effortOf,
  formatDurationCompact,
  formatExactTokens,
  formatTokens,
  metricsOf,
  modelNameOf,
  oneLine,
  permissionLabel,
  permissionOf,
  presetNameOf,
  processKindLabelOf,
  processLiveDetailOf,
  processLiveLabelOf,
  processToolKind,
  processToolLabelOf,
  processToolSummary,
  selectionOf,
  speedText,
} from '../src/conversation.js'

describe('modelNameOf', () => {
  const catalog = {
    groups: [
      { id: 'scnet', models: [{ id: 'DeepSeek-V4.1-Flash-1017-Event', name: 'V4.1 Flash' }] },
      { id: 'openai', models: [{ id: 'gpt-5', name: 'GPT-5' }] },
    ],
  }

  it('按 provider + model 取人类可读名', () => {
    assert.equal(modelNameOf(catalog, { provider: 'scnet', model: 'DeepSeek-V4.1-Flash-1017-Event' }), 'V4.1 Flash')
  })

  it('provider 为空时按 model 名跨组命中', () => {
    assert.equal(modelNameOf(catalog, { provider: '', model: 'gpt-5' }), 'GPT-5')
  })

  it('目录里没有的模型回原名，选择为空回空串', () => {
    assert.equal(modelNameOf(catalog, { provider: 'scnet', model: 'unknown-model' }), 'unknown-model')
    assert.equal(modelNameOf(catalog, undefined), '')
    assert.equal(modelNameOf(undefined, { provider: 'x', model: 'y' }), 'y')
  })
})

describe('permissionLabel / permissionOf', () => {
  it('四个内置预设翻译成宿主文案', () => {
    assert.equal(permissionLabel('read-only'), '仅可查看')
    assert.equal(permissionLabel('workspace-write'), '工作区内修改')
    assert.equal(permissionLabel('danger-full-access'), '完全权限')
    assert.equal(permissionLabel('auto'), '自动审查')
  })

  it('未知值与空值：前者原样、后者 null', () => {
    assert.equal(permissionLabel('custom-mode'), 'custom-mode')
    assert.equal(permissionLabel(''), null)
    assert.equal(permissionLabel(undefined), null)
  })

  it('取最后一次 permission/preset 事件', () => {
    const events = [
      { type: 'permission/preset', data: { preset: 'read-only' } },
      { type: 'user/message', data: { preset: 'workspace-write' } },
      { type: 'permission/preset', data: { preset: 'workspace-write' } },
      { type: 'permission/preset', data: { preset: 42 } },
    ]
    assert.equal(permissionOf(events), 'workspace-write')
    assert.equal(permissionOf([]), null)
    assert.equal(permissionOf([{ type: 'permission/preset', data: { preset: 42 } }]), null)
  })
})

describe('presetNameOf', () => {
  const roster = [
    { id: 'standard', isDefault: true },
    { id: 'ptc', name: 'PTC 模式' },
  ]

  it('roster 里有名字就用 roster 的', () => {
    assert.equal(presetNameOf('ptc', roster), 'PTC 模式')
  })

  it('内置预设没有名字时用宿主自带中文名', () => {
    assert.equal(presetNameOf('standard', roster), '标准模式')
    assert.equal(presetNameOf('minimal', roster), '极简模式')
    assert.equal(presetNameOf('cordis', roster), '创造模式')
  })

  it('空 id 取 roster 的默认项', () => {
    assert.equal(presetNameOf('', roster), '标准模式')
    assert.equal(presetNameOf(undefined, roster), '标准模式')
    assert.equal(presetNameOf('', []), null)
  })

  it('都不认识时回 id 本身', () => {
    assert.equal(presetNameOf('weird', roster), 'weird')
  })
})

describe('selectionOf / effortOf', () => {
  it('优先取最近一次 request/header 的 config', () => {
    const events = [
      { type: 'assistant/message', data: { message: { source: { provider: 'openai', model: 'gpt-5' } } } },
      { type: 'request/header', data: { header: { config: { provider: 'scnet', model: 'v41', reasoningEffort: 'high' } } } },
    ]
    assert.deepEqual(selectionOf(events, undefined), { provider: 'scnet', model: 'v41', reasoningEffort: 'high' })
  })

  it('没有 header 时回退到消息 source', () => {
    const events = [{ type: 'assistant/message', data: { message: { source: { provider: 'openai', model: 'gpt-5' } } } }]
    assert.deepEqual(selectionOf(events, undefined), { provider: 'openai', model: 'gpt-5', reasoningEffort: undefined })
  })

  it('都没有时用目录默认；目录也没有则 null', () => {
    assert.deepEqual(selectionOf([], { default: { provider: 'p', model: 'm' } }), { provider: 'p', model: 'm', reasoningEffort: undefined })
    assert.equal(selectionOf([], undefined), null)
  })

  it('推理等级只认非空字符串', () => {
    const events = [
      { type: 'request/header', data: { header: { config: { model: 'm', reasoningEffort: 'low' } } } },
      { type: 'request/header', data: { header: { config: { model: 'm', reasoningEffort: '' } } } },
    ]
    assert.equal(effortOf(events), 'low')
    assert.equal(effortOf([]), undefined)
  })
})

describe('metricsOf', () => {
  it('轮/步计数与 token 三桶合计', () => {
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'step/start', time: 1000 },
      { type: 'step/end', time: 4000 },
      {
        type: 'assistant/message',
        data: { usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500, cacheWriteTokens: 0 } },
      },
    ]
    const metrics = metricsOf(events)
    assert.equal(metrics.turns, 2)
    assert.equal(metrics.steps, 1)
    assert.equal(metrics.totalTokens, 1700)
    assert.deepEqual(metrics.cacheHitRate, { value: 500, base: 1500 })
    // 3 秒输出 200 token
    assert.equal(metrics.tokensPerSecond, 67)
  })

  it('没有 usage 的消息不参与计费，也不会伪造 0 样本', () => {
    const metrics = metricsOf([{ type: 'assistant/message', data: { message: { content: [] } } }])
    assert.equal(metrics.totalTokens, 0)
    assert.deepEqual(metrics.cacheHitRate, { value: 0, base: 0 })
    assert.equal(metrics.contextUsed, 0)
  })

  it('上下文占用取最近一次样本 / 容量，封顶 100', () => {
    const events = [
      { type: 'request/context', data: { contextWindow: 200000 } },
      { type: 'assistant/message', data: { usage: { inputTokens: 50000, cacheReadTokens: 50000 } } },
    ]
    assert.equal(metricsOf(events).contextUsed, 50)
    const huge = [
      { type: 'request/context', data: { contextWindow: 1000 } },
      { type: 'assistant/message', data: { usage: { inputTokens: 5000 } } },
    ]
    assert.equal(metricsOf(huge).contextUsed, 100)
  })
})

describe('过程行文案', () => {
  it('工具名 → 单行标签 / 分类 / 分组标题', () => {
    assert.equal(processToolLabelOf('pwsh'), '运行命令')
    assert.equal(processToolLabelOf('Read'), '读取文件')
    assert.equal(processToolLabelOf('unknown-tool'), '调用工具')
    assert.equal(processToolKind('edit_file'), 'edit')
    assert.equal(processToolKind('unknown-tool'), 'tools')
    assert.equal(processLiveLabelOf('commands'), '正在运行命令')
    assert.equal(processLiveLabelOf('nope'), '正在调用工具')
    assert.equal(processKindLabelOf('commands'), '执行了命令')
    assert.equal(processKindLabelOf('nope'), '已调用工具')
  })

  it('运行中详情按原生字段顺序取第一个非空值', () => {
    const detail = processLiveDetailOf({ data: { arguments: JSON.stringify({ command: 'npm run build', description: '构建' }) } })
    assert.equal(detail, '构建')
    const byCommand = processLiveDetailOf({ data: { arguments: JSON.stringify({ command: 'npm run build' }) } })
    assert.equal(byCommand, 'npm run build')
  })

  it('参数不是 JSON 或没有可用字段时给空串，不抛', () => {
    assert.equal(processLiveDetailOf({ data: { arguments: '{oops' } }), '')
    assert.equal(processLiveDetailOf({ data: {} }), '')
    assert.equal(processLiveDetailOf(undefined), '')
  })

  it('详情超 160 字压成 159 字 + 省略号', () => {
    const long = 'x'.repeat(200)
    const detail = processLiveDetailOf({ data: { arguments: JSON.stringify({ title: long }) } })
    assert.equal(detail.length, 160)
    assert.ok(detail.endsWith('…'))
  })

  it('工具摘要优先 description，其次命令首行，最后路径', () => {
    assert.equal(processToolSummary({ data: { arguments: '{"description":"跑一遍测试"}' } }), '跑一遍测试')
    assert.equal(processToolSummary({ data: { arguments: '{"command":"\\n  npm test  \\n"}' } }), 'npm test')
    assert.equal(processToolSummary({ data: { arguments: '{"file_path":"src/a.js"}' } }), 'src/a.js')
  })
})

describe('格式化口径', () => {
  it('oneLine 压平换行与空白并截 600', () => {
    assert.equal(oneLine('a\n  b\tc '), 'a b c')
    assert.equal(oneLine(undefined), '')
    assert.equal(oneLine('x'.repeat(700)).length, 600)
  })

  it('speedText：≥10 取整，否则一位小数，0 与负数回 null', () => {
    assert.equal(speedText(12.34), '12 tok/s')
    assert.equal(speedText(0.5), '0.5 tok/s')
    assert.equal(speedText(0), null)
    assert.equal(speedText(-3), null)
  })

  it('cacheHitText：四舍五入但绝不写成 100', () => {
    assert.equal(cacheHitText(100, 1000), '10')
    assert.equal(cacheHitText(999, 1000), '99')
    assert.equal(cacheHitText(9999, 10000), '99')
    assert.equal(cacheHitText(1000, 1000), '100')
    assert.equal(cacheHitText(0, 0), null)
    assert.equal(cacheHitText(null, 1000), null)
  })

  it('formatTokens：K/M 分段，100 以上取整、以下一位小数', () => {
    assert.equal(formatTokens(999), '999')
    assert.equal(formatTokens(1500), '1.5K')
    assert.equal(formatTokens(12345), '12.3K')
    assert.equal(formatTokens(123456), '123K')
    assert.equal(formatTokens(1234567), '1.2M')
  })

  it('formatExactTokens 加千分位，负数归零', () => {
    assert.equal(formatExactTokens(1234567), '1,234,567')
    assert.equal(formatExactTokens(999), '999')
    assert.equal(formatExactTokens(-5), '0')
  })

  it('formatDurationCompact：分钟以内一位小数，以上 分+秒', () => {
    assert.equal(formatDurationCompact(45200), '45.2 秒')
    assert.equal(formatDurationCompact(1146000), '19分6秒')
    assert.equal(formatDurationCompact(0), '0 秒')
  })
})
