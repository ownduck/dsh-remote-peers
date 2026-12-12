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
    + '\n\n什么时候用：已经知道要写什么命令，一条就能写完，结果一眼可判 —— 查状态（版本、进程、磁盘、目录内容）、'
    + '读一个小文件、单步写入或改名、一条会秒回的判断。用户说「看一眼 / 查一下 / 确认一下」通常属于这里。'
    + '\n什么时候别用：需要看中间结果再决定下一步（探测→安装→验证）、要装软件 / 解压 / 编译 / 跑十几秒以上、'
    + '可能失败要重试、用户要的是「把这件事办成」而不是「执行这条命令」—— 改用 remote_task，让对端自己判断步骤。'
    + '搬文件（上传 / 下载 / 列目录 / 改名 / 删除）一律用 remote_sftp，不要用命令行绕。'
    + '\n不确定对端环境时先探测：发一条只读命令（`hostname`、`Get-ChildItem <目录>`、`Get-Command <名字>`）看清平台与现状；'
    + '结果简单就继续用它，一旦发现要多步，直接转 remote_task，不要在它上面连续试错。'
    + '同一条命令连续失败两次（平台语法、路径、权限）就不要再拼第三条猜，改走 remote_task。'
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
const MB = (n) => (Number(n) / 1048576).toFixed(1)

function fmtEta(ms) {
  const s = Math.round(Number(ms) / 1000)
  if (s <= 0) return '即将完成'
  return s < 60 ? `约 ${s} 秒` : `约 ${Math.round(s / 60)} 分钟`
}

/** progress 动作把在跑的传输渲染成人读进度；其余动作照旧回 JSON。 */
function renderSftp(args, value) {
  if (args?.action === 'progress') {
    const rows = Array.isArray(value?.transfers) ? value.transfers : []
    if (rows.length === 0) return plain('当前没有正在进行的传输')
    return plain(rows.map((t) => {
      const head = t.action === 'upload' ? '上传' : '下载'
      const pct = Math.round((t.percent ?? 0) * 100)
      const speed = (t.speedBps ?? 0) / 1048576
      const stat = `已传 ${MB(t.loaded)}/${MB(t.total)} MB（${pct}%），平均 ${speed.toFixed(2)} MB/s，已用 ${Math.round((t.elapsedMs ?? 0) / 1000)} 秒`
      const tail = t.done === true
        ? (t.error ? `失败：${t.error}` : `已完成 ${MB(t.result?.bytes)} MB → ${t.result?.realPath}`)
        : `预计还剩 ${fmtEta(t.etaMs)}`
      return `[${head} → ${t.node}] ${t.from} → ${t.to}\n${stat}，${tail}`
    }).join('\n\n'))
  }
  return plain(JSON.stringify(value, undefined, 2))
}

const sftpTool = (nodes) => ({
  name: 'remote_sftp',
  description:
    '在指定远程节点上做文件操作：列目录、上传（本机 → 对端）、下载（对端 → 本机）、建目录、改名、删除。'
    + '走的是同一条节点 SSH 连接上的 SFTP 子系统，能碰哪些路径由对端的权限档决定（只读 / 限工作区 / 整台机器）。'
    + '上传的 localPath 是**调用方本机**的路径，下载的 localPath 也落在调用方本机；`path` / `to` 才是对端路径。'
    + 'upload / mkdir / rename / remove 的结果带 `realPath`：对端自己解析出的绝对路径，可直接引用；'
    + '`to` / `path` 仍是虚拟根口径的相对写法。'
    + 'upload / download 是后台传输：发起后立即返回 transferId，不等传完，进度由会话卡片显示；'
    + '用户问「进度如何 / 速度多少 / 传完没」时用 `progress` 动作查当前传输，不需要 node。'
    + REFERENCE_NOTE,
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      node: NODE_PARAM,
      action: {
        type: 'string',
        enum: ['list', 'upload', 'download', 'mkdir', 'rename', 'remove', 'progress'],
        description: '要做的事。list 只读目录，不会递归；progress 查当前在跑的上传/下载进度，不需要 node。',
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
    required: ['action'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
    },
    render: renderSftp,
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
      case 'progress':
        return { transfers: nodes.transferStatus() }
      default:
        throw new Error(`未知的 action「${action}」；可用：list / upload / download / mkdir / rename / remove / progress`)
    }
  },
})

/**
 * `remote_peers`：只读查询本网已登记的远程节点——清单、定位、可达性。
 * 模型不知道清单时会把节点名当本机硬件查，这枚工具让它先核对再动手。
 * @param nodes - `remoteNodes` 服务
 */
const KIND_LABEL = { desktop: '桌面端', mobile: '手机端' }

/** 清单一行：显示名在前，机器名 / 备注 / 端类型 / vip 作元信息。 */
function peerMeta(row) {
  return [
    row.machine && row.machine !== row.label ? `机器名 ${row.machine}` : '',
    row.note && row.note !== row.label ? `备注 ${row.note}` : '',
    KIND_LABEL[row.kind] ?? row.kind,
    row.vip,
  ].filter((item) => item !== '').join('，')
}

const PING_REASON = {
  'peer-not-found': '节点不在清单里',
  'gateway-off': '跨域网关未启用，这个节点暂不可访问',
  'lan-off': '局域网连接方式未启用，这个节点暂不可访问',
  'token-rejected': '对端拒绝了令牌（版本不一致或密钥不符）',
}

function renderPeers(args, value) {
  const action = String(args?.action ?? '')
  if (action === 'list') {
    const rows = Array.isArray(value?.peers) ? value.peers : []
    if (rows.length === 0) return plain('本网当前没有已登记的远程节点')
    return plain(rows.map((row) => {
      const meta = peerMeta(row)
      return `• ${row.label}${meta === '' ? '' : `（${meta}）`} [${row.id}]`
    }).join('\n'))
  }
  if (action === 'get') {
    const meta = peerMeta(value)
    return plain([`${value.label}${meta === '' ? '' : `（${meta}）`}`, `节点 id：${value.id}`, '把 label 或 id 作为 node 参数传给 remote_ssh / remote_sftp / remote_task。'].join('\n'))
  }
  const reason = PING_REASON[value.reason] ?? value.reason
  return plain(value.ok === true
    ? `[${value.label}] 可达，对端版本 ${value.version ?? '（未知）'}，对端端口 ${value.port ?? '（未知）'}`
    : `[${value.label}] 不可达：${reason}`)
}

const peersTool = (nodes) => ({
  name: 'remote_peers',
  description:
    '查询本网已登记的远程节点清单与可达性，只读，不执行任何命令。'
    + '\n\n什么时候用：用户提到节点名或备注（上下文目录里列出来的那些，如 nvidia、doubao），'
    + '或问「有哪些节点/机器」「这个节点在不在」「某台机器怎么样」——先调它核对清单与在线状态，'
    + '不要把名字当成本机硬件（如本机显卡）或软件去查。'
    + '拿到节点后：执行命令用 remote_ssh，搬文件用 remote_sftp，交整件任务用 remote_task。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'get', 'ping'],
        description: 'list：列出全部已登记节点；get：按名字/备注/机器名/id 定位一个节点并返回详情；ping：探一次该节点是否可达。',
      },
      node: {
        type: 'string',
        description: 'get / ping 用：节点名（左栏显示的那个名字）、备注、机器名或节点 id。list 不需要。',
      },
    },
    required: ['action'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
    },
    render: renderPeers,
  },
  isConcurrencySafe: () => true,
  async execute(args) {
    const action = String(args?.action ?? '')
    switch (action) {
      case 'list':
        return { peers: nodes.list() }
      case 'get':
        return nodes.resolve(String(args?.node ?? ''))
      case 'ping':
        return nodes.ping(String(args?.node ?? ''))
      default:
        throw new Error(`未知的 action「${action}」；可用：list / get / ping`)
    }
  },
})

/**
 * `remote_task`：把活交给**对端自己的 agent**，在对端自己的环境里做完再回话。
 * 与 `remote_ssh` 的分工：那边是本端写死一条命令让对端照着执行，这里是让对端自己判断怎么做。
 * @param nodes - `remoteNodes` 服务
 */
const taskTool = (nodes) => ({
  name: 'remote_task',
  description:
    '把一件事交给指定节点**自己的 agent**，在它自己的机器、工作区与工具里完成，然后把结果回给本端。'
    + '对端自己决定步骤、自己用它的工具、自己验证结果，本端只等终稿。'
    + '\n\n什么时候用：目标型、多步、要在过程中判断的活 —— 装软件或解压后安装、改配置再验证、整理一批文件、'
    + '文档转格式、先把对端情况查清再动手、跑十几秒以上的构建；用户要求「在这台机器上装好 / 弄好 / 处理好」，'
    + '或这件事必须在对方环境里完成（对端已有文件、对端已装的软件、对端权限）。'
    + '\n什么时候别用：单条已知命令、只读探查、查版本 / 查进程这类一眼能交差的小事，用 remote_ssh 更快；'
    + '搬文件（上传 / 下载 / 列目录 / 改名 / 删除）一律用 remote_sftp。拿它干一条命令的事只会白等一轮。'
    + '\n过程在会话里实时可见：对端每说一段，那个人任务卡就长一段，用户能跟着看；'
    + '但工具本身仍是阻塞的——调用后本端这一轮就在等，默认 600 秒（`timeoutMs` 可调，最长 1 小时），'
    + '所以不要为了「看看跑到哪了」再调一次。同一节点上两次任务不能并行，会互相插话。'
    + '`localFiles` 里写的是**本端**路径，插件会把文件传上去，并把对端落盘后的路径写进对端的 prompt；'
    + '对端本来就有的文件不要放进 localFiles，直接在 prompt 里写对端的路径。'
    + '结果里的路径与文本都是**对端事实**：不要拿来当本机路径用。'
    + REFERENCE_NOTE,
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      node: NODE_PARAM,
      prompt: {
        type: 'string',
        description: '要对端做的事，用对端能独立理解的完整句子写清楚；对端看不到本端会话，'
          + '所以别写「刚才那个文件」，要把路径、目标、验收标准都写进来。',
      },
      localFiles: {
        type: 'array',
        items: { type: 'string' },
        description: '要从本端传过去的文件的**本端绝对路径**（单个文件，上限 32MB）；'
          + '传上去后对端路径会自动附在 prompt 里。没有就不填。',
      },
      timeoutMs: {
        type: 'number',
        description: '等结果的上限毫秒，默认 600000（10 分钟），上限 3600000。只影响本端等待，不影响对端继续跑。',
      },
    },
    required: ['node', 'prompt'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        node: { type: 'string' },
        sessionId: { type: 'string' },
        workspace: { type: 'string' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'number' },
            },
            required: ['name', 'path'],
          },
        },
        text: { type: 'string' },
        elapsedMs: { type: 'number' },
      },
      required: ['node', 'sessionId', 'workspace', 'text'],
    },
    render: (_args, value) => plain([
      `[${value.node}] 远端任务完成（对端会话 ${value.sessionId}，工作目录 ${value.workspace}）`,
      value.files?.length > 0
        ? `已上传：${value.files.map((item) => item.path).join('、')}`
        : '',
      value.text === '' ? '（对端没有回文本）' : value.text,
      '',
      '以上都是对端事实：路径属于对端机器，不要当本机路径使用。',
    ].filter((line) => line !== '').join('\n')),
  },
  // 对端会话是有状态的：同一节点上的两次远端任务并行会互相插话。
  isConcurrencySafe: () => false,
  async execute(args, exec) {
    return await nodes.task(String(args?.node ?? ''), {
      prompt: args?.prompt,
      localFiles: args?.localFiles,
      timeoutMs: args?.timeoutMs,
      sessionId: exec?.agent?.session?.id,
    })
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
    const disposeTask = ctx.tools.register(taskTool(nodes))
    const disposePeers = ctx.tools.register(peersTool(nodes))
    return () => {
      disposeSsh?.()
      disposeSftp?.()
      disposeTask?.()
      disposePeers?.()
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
