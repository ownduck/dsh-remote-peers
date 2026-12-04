/**
 * 两枚远端工具：`remote_ssh` 与 `remote_sftp`。
 *
 * 这一行插件只带工具，不带 UI / 网关 / 面板，两个地方会用它：
 * 主插件把 `registerRemoteTools` 挂到普通会话（`@node:[名字][id]` 时当前 agent 直接用），
 * `remote-node-operator` 这个 Agent Preset 用 `dsh-remote-peers/tools` 引用这一行，
 * spawn 出来的子 agent 就只有这两个手段 —— 能动的只有对端那台机器。
 * 真正的执行面在主插件提供 `remoteNodes` 服务里，这里只做参数整形与结果渲染。
 */

/** loader 里的插件名；preset 用 `dsh-remote-peers/tools` 引用这一行。 */
export const name = 'remote-peers-tools'

/** 工具注册要 `tools`，执行要 `remoteNodes`（主插件 provide）。 */
export const inject = ['tools', 'remoteNodes']

const NODE_PARAM = {
  type: 'string',
  description: '节点名（左栏显示的那个名字）、机器名或节点 id 三选一，必须指向一个已登记节点。'
    + '用户消息里出现 `@node:[显示名][节点id]` 时，第一个方括号里的显示名或第二个方括号里的 id 就是这里的取值，'
    + '不要整串照抄。',
}

/** 消息里那份节点引用与本次调用的关系：模型据此知道该拿哪个节点，而不是去猜。 */
const REFERENCE_NOTE = '消息里带 `@node:[显示名][节点id]` 表示这次要动的远端机器就是它：'
  + '把显示名或 id 作为 node 传进来，远端动作一律用本插件工具，不要改用本机 ssh 绕路。'

/**
 * 结果渲染成一段人读的文本：`render` 决定卡片里显示什么，`output.schema` 决定结构化返回值。
 * @param value - 工具返回值
 */
const plain = (value) => [{ type: 'text', text: String(value ?? '') }]

/**
 * 一条命令的结果：成功只给 stdout，失败带上退出码与 stderr —— 子 agent 需要看到失败原因才能改命令。
 * @param args - 调用参数
 * @param value - `remoteNodes.execute` 的返回
 */
function sshRender(args, value) {
  const body = value.ok === true
    ? (value.stdout === '' ? '（无输出）' : value.stdout)
    : [`退出码 ${value.code}`, value.stdout, value.stderr].filter((line) => line !== '').join('\n')
  return plain(`[${value.node}] $ ${value.command}\n${body}`)
}

const sshTool = (nodes) => ({
  name: 'remote_ssh',
  description:
    '在指定远程节点上执行一条命令行，返回退出码、stdout 与 stderr。'
    + '走的是本插件的节点 SSH 通道（对端要开着「节点 SSH」开关），不经过本机系统 ssh，也不需要在命令行里写登录信息。'
    + '命令按对端自己的平台执行：Windows 节点通常是 PowerShell / cmd 语法，Linux 节点是 shell 语法。'
    + REFERENCE_NOTE,
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      node: NODE_PARAM,
      command: {
        type: 'string',
        description: '要执行的命令原文。需要串联多步时用对端平台自己的操作符（如 `&&`、`;`、`|`）。',
      },
      timeoutMs: {
        type: 'number',
        description: '超时毫秒，默认 10000，上限 600000。跑构建、安装一类慢命令时要显式抬高。',
      },
    },
    required: ['node', 'command'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        node: { type: 'string' },
        command: { type: 'string' },
        ok: { type: 'boolean' },
        code: { type: 'number' },
        stdout: { type: 'string' },
        stderr: { type: 'string' },
        elapsedMs: { type: 'number' },
      },
      required: ['node', 'command', 'ok', 'stdout', 'stderr'],
    },
    render: sshRender,
  },
  isConcurrencySafe: () => true,
  async execute(args) {
    return await nodes.execute(String(args?.node ?? ''), String(args?.command ?? ''), args?.timeoutMs)
  },
})

/**
 * `list` / `upload` / `download` / `mkdir` / `rename` / `remove` 共用一个工具：
 * 它们都要先拿同一条 SSH 会话，分成两枚只会让子 agent 多记一个名字。
 * @param nodes - `remoteNodes` 服务
 */
const sftpTool = (nodes) => ({
  name: 'remote_sftp',
  description:
    '在指定远程节点上做文件操作：列目录、上传（本机 → 对端）、下载（对端 → 本机）、建目录、改名、删除。'
    + '走的是同一条节点 SSH 连接上的 SFTP 子系统，能碰哪些路径由对端的权限档决定（只读 / 限工作区 / 整台机器）。'
    + '上传的 localPath 是**调用方本机**的路径，下载的 localPath 也落在调用方本机；`path` / `to` 才是对端路径。'
    + 'upload / mkdir / rename / remove 的结果带 `realPath`：对端自己解析出的绝对路径，可直接引用；'
    + '`to` / `path` 仍是虚拟根口径的相对写法。'
    + REFERENCE_NOTE,
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      node: NODE_PARAM,
      action: {
        type: 'string',
        enum: ['list', 'upload', 'download', 'mkdir', 'rename', 'remove'],
        description: '要做的事。list 只读目录，不会递归。',
      },
      path: {
        type: 'string',
        description: '对端路径：list / download / mkdir / remove 的目标，rename 的原路径。'
          + '写法按绝对/相对区分：`C:/…` 是 Windows 绝对路径，`/…` 是 Unix 绝对路径（Windows 端按它所在盘根解释）；'
          + '不带开头斜杠也不带盘符才是相对路径，落在对端默认工作区下（如 `x.exe`、`out/a.txt`）。',
      },
      localPath: {
        type: 'string',
        description: '本机路径：upload 的来源文件、download 的落地位置。目录会自动创建。',
      },
      to: { type: 'string', description: 'rename 的目标路径（对端）。' },
      directory: { type: 'boolean', description: 'remove 时对目录置 true（走 rmdir），文件缺省走 unlink。' },
    },
    required: ['node', 'action'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
    },
    render: (_args, value) => plain(JSON.stringify(value, undefined, 2)),
  },
  isConcurrencySafe: () => true,
  async execute(args) {
    const node = String(args?.node ?? '')
    const action = String(args?.action ?? '')
    switch (action) {
      case 'list':
        return await nodes.listDir(node, args?.path)
      case 'upload':
        return await nodes.upload(node, args?.localPath, args?.path)
      case 'download':
        return await nodes.download(node, args?.path, args?.localPath)
      case 'mkdir':
        return await nodes.mkdir(node, args?.path)
      case 'rename':
        return await nodes.rename(node, args?.path, args?.to)
      case 'remove':
        return await nodes.remove(node, args?.path, args?.directory === true)
      default:
        throw new Error(`未知的 action「${action}」；可用：list / upload / download / mkdir / rename / remove`)
    }
  },
})

/**
 * 把两枚工具注册到 `ctx` 自己的 `tools` 上。主插件用它把工具挂进普通会话，
 * `apply` 用它把工具挂进子 agent 的预设作用域 —— 两处各注册一次、互不影响。
 * @param ctx - 拥有 `tools` 服务的上下文
 * @param nodes - `remoteNodes` 服务
 */
export function registerRemoteTools(ctx, nodes) {
  ctx.effect(() => {
    const disposeSsh = ctx.tools.register(sshTool(nodes))
    const disposeSftp = ctx.tools.register(sftpTool(nodes))
    return () => {
      disposeSsh?.()
      disposeSftp?.()
    }
  }, 'remote-peers/tools: 远程节点工具')
}

/**
 * 注册两枚工具。`tools` 与 `remoteNodes` 由 inject 保证就绪。
 * @param ctx - 这一行插件的上下文
 */
export function apply(ctx) {
  const nodes = ctx.get('remoteNodes')
  if (nodes === undefined) throw new Error('remote-peers/tools: remoteNodes 服务不可用（主插件没起？）')
  registerRemoteTools(ctx, nodes)
}
