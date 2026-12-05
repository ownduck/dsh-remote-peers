# 远端任务（remote_task）落地方案

让本端会话把一件事**交给对端自己的 agent，在对端自己的环境里执行**（对端的模型、工作区、工具），
执行过程以旁路流式帧回到本端，turn 结束后结果与轨迹摘要回填进本端上下文。

## 一、为什么是这个形态

| 路线 | 结论 |
| --- | --- |
| ① 本端子 agent + `remote_ssh` / `remote_sftp` | 已有。本端脑子指挥远端手，能做的事被工具面限死 |
| ② 一次性 `remote_ask` | 无过程，只有回执 |
| ②′ 对端 agent 执行 + 旁路流 + 结束回填 | **采用**。对端自己思考、自己动手，本端能看到过程 |
| ③ 注册对端 LLM provider 借脑 | 否决：借对端模型跑本端需求，对端环境不参与 |
| ④ 把对端会话镜像成本地子会话 | 否决：要改主体 |

## 二、P0 真机验证结论（已跑通）

1. 插件内可建工作区与会话：`ctx.get('workspaceRegistry').create(dir, title)`、`ctx.get('agents').create({ sessionId, meta: { cwd }, agentOptions })`；`dispose()` 注销 live 会话。
2. `meta.cwd` 即生效：`header.cwd` 与 `workingDirectory` 投影都落在子目录，不需要额外 `set()`。
3. **模型路由必须显式透传**：不传 `agentOptions` 时 `followup` 直接 `turn/end = error`（0 token、0 帧）；透传对端 `agentDefaultModel.currentSelection()` 后一次跑通。
4. 流式帧可旁路获取：`ctx.on('agent/assistant-stream', h, { global: true })` 收到 9 帧（7 chunk），拼出完整文本。
5. `session/event` 在根 ctx + `{ global: true }` **收不到**；轮次结束只能靠 `agent.whenIdle()` 判断。
6. 风险：`dispose` 之后磁盘日志可能只有 header（持久化刷盘晚于注销），复用会话要实测 resume 完整性。

## 三、接口

### 对端（LAN 服务器新增三条路由，token 同 `/remote-peers/hello`）

- `POST /remote-peers/task` → `{ sessionId, workspaceName, prompt, files?: [{ name, base64 }] }`
  返回 `{ taskId, sessionId, dir, files: [{ name, path }] }`，任务在对端后台开跑。
- `GET /remote-peers/task/stream?taskId=` → SSE：`{ t: 'text', d }`、`{ t: 'tool', name, status }`、`{ t: 'end', reason }`、`{ t: 'error', message }`。
- `POST /remote-peers/task/cancel` → `{ taskId }`；断流不等于停止，取消必须显式。

### 本端

- `remoteNodes.task(key, { sessionId, prompt, localFiles, timeoutMs })`：读本端文件 → base64 上送 → 消费 SSE → 汇总结果。
- 工具 `remote_task`：`node` / `prompt` / `localFiles`（**本端绝对路径**）/ `timeoutMs`。
  对端已有文件不进 `localFiles`，路径写在 `prompt` 里。

## 四、会话与工作区

- 对端会话 id = `rp-` + `hash(peerId + 本端 sessionId)` 的 16 位 hex，只是**第一轮**要用的建议 id；真身记在
  `remote-peers\.sessions\<label>.id` 里，会话身份以对端返回为准。
- 第一轮：`workspaceController.create({ path })` 拿 `workspaceId`（字段名就是 `workspaceId`，不是 `id`），
  再 `sessionController.create({ sessionId, workspaceId })`。会话由对端挂进工作区（`attachSession`），
  所以对端侧栏能实时看到；返回值里的 `sessionId` 可能不同于请求的 id（同 id 被别的工作区占走时对端会另起一条）。
- 后续轮次：**不再调 `create`**。`create` 的 `reusable` 判定带「没有 `turn/start`」条件，只复用**空白**会话，
  聊过的会话再走它就会另起一条、上下文断掉。改为按记下的 id 走 `sessionController.resolveAgent(sessionId)` 续跑，
  拿到的 agent 就是这一轮的终点句柄（轮次结束仍看 `whenIdle()`）。
- 发消息用 `sessionController.prompt({ sessionId, requestId, mode: 'queue' })`，取消用 `sessionController.cancel({ sessionId })`。
  模型路由取对端默认模型，不需要显式透传 `agentOptions`。
- 对端专属工作区：`<对端默认工作区>\remote-peers\<本端机器名(当前渠道地址)>`，会话建在它下面。渠道地址取本端启用的那一档——跨域网关写 VIP，局域网写局域网 IP，同一时刻只有一个渠道，所以名字里只有一个地址。

## 五、阶段

- **P1（已交付）**：对端三条路由 + 会话复用 + 文件上送 + 本端 `remoteNodes.task` + `remote_task` 工具（阻塞式，返回终稿与耗时）。
- **P2（已交付，0.3.248）**：本端「对端任务卡」——`remoteNodes.task` 边收 SSE 边写一份内存 live 表（`text/startedAt/done/reason`），宿主加 `task/live` RPC 端点按节点取最近一条；会话里用 keyed `tool.call.toolview`（key `remote_task`）把那一行换成卡片，运行期 400ms 轮询长正文，结束落工具结果终稿。chrome 用原生 `DisclosureRow`、正文用原生 `MarkdownText`，与原生 tool row 同源。
- **P3**：取消按钮、断线重连回放、并发上限 2、超时默认 10 分钟、失败态文案。

## 六、风险

1. 结果标注"对端事实"：卡片与工具输出都要写明来自哪个节点，避免本端把对端路径当成自己的。
2. 帧洪峰：对端 50ms 合帧再推，SSE 只发文本增量。
3. 持久化时机（见 P0 第 6 条）：P1 先测一次 resume 完整性，不完整就把"复用"降级为"内存同进程内复用"。
4. 权限：工具只走已有节点通道，不新增旁路；对端默认模型缺失时直接报"对端未选模型"。
