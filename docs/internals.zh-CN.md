# 实现笔记（开发向）

> 面向使用者的说明见 [README.md](../README.md) / [README.zh-CN.md](../README.zh-CN.md)。本文保留实现细节与逐条行为约定，路径已改为 $DSH_HOME / <repo>。

# dsh-remote-peers

DeepSeek Harness 的远端互联插件：**只做插件，不改本体**。只走 EasyTier 跨域虚拟网这一条通道（局域网直连已砍掉）。

两件事：

1. 本机把自己的能力公开成一个 HTTP 网关（监听 `0.0.0.0`，监听口＝插件段位表按虚拟地址算出，不再由系统分配）；
2. 本机桌面里多一个「远程端」面板：贴对端的**连接码**加入同一张虚拟网，就能看到对端的全部会话
   （按对端工作区分组）、读历史、发消息并流式接收，还能回传审批。

对端不需要另开 API —— 网关把请求以**本机操作者 Peer** 的身份直接派发进 DSH 自己的
`/api` 通道（`connection.createSharedFetchHandler('/api')`），所以对端看到的能力和
桌面本机完全一致。

## 装载

- 包目录：`<repo>`（源码，改这里）；npm 包名 `dsh-remote-peers`
- profile 里是以 junction 挂进去的：`profiles\desktop\node_modules\dsh-remote-peers`
- profile 只有两处改动：`package.json` 加一条依赖 + `bundles` 加一行，插件条目由本包
  自带的 `cordis.patch.yml` insert 声明（`enabled` 关掉即可停用）

装到另一台机器（或换一个 profile）不需要脚本，两步即可：

1. 把整个包目录放到 `<DSH_HOME>\profiles\<profile>\node_modules\dsh-remote-peers`（或做成
   junction / symlink 指向源码目录）；
2. 在该 profile 的 `package.json` 的 `dependencies` 里加一条 `"dsh-remote-peers": "*"`，
   并在 `bundles` 里加一行同名条目 —— 插件条目由本包自带的 `cordis.patch.yml` insert 声明
   （`enabled` 关掉即可停用）。

改完源码后，桌面无需重启：触一下 `profiles\<profile>\cordis.patch.yml`（加一行注释）即可
热重载；客户端模块需要刷新页面（Ctrl+R）才会重新加载。

## 会话页数据通路

- 正文窗口：`session/follow` 快照一次给 `maxMessages: 500` + `turnWindow{minMessages: 50, minTurns: 2}`（与原生 `HISTORY_PAGE_OPTIONS` 同口径），**不是全量读取**。
- 更早的窗口：滚到顶（`scrollTop < 120`）或点轮次导航里未加载的轮，用 `session/events` 的 `beforeSeq` 补一页（200 条 + 同样的 `turnWindow`）。这类大页走 `GET /api/remote-peers/call`，不经浏览器 RPC 通道，避免体积上限把尾部截掉。
- 轮次刻度：`session/projections` 的 `turnOutline` 首帧即给全部轮次，梯子初始就完整；未加载的轮点一下才翻页。
- 三条 SSE（`session/follow`、`$events`、`workspace/follow`）统一用 `fetch` 读流并带 `Authorization` —— 原生 `EventSource` 无法携带请求头，会被本机网关 401。
## 状态与密钥

| 文件 | 内容 |
| --- | --- |
| `$DSH_HOME\remote-peers\state.json` | instanceId、监听地址与端口（端口由虚拟地址派生，不再存实际端口） |
| `$DSH_HOME\remote-peers\gateway.json` | 网关身份：`enabled` / `role` / `network{name,secret}` / `vip` / `corePath` / 中继列表 |
| `$DSH_HOME\remote-peers\peers.json` | 他端清单（id / 名称 / 地址 / 端口；网关节点的地址由虚拟地址推出） |
| `$DSH_HOME\remote-peers\modes.json` | 当前连接方式，只有 `gateway` 或空 |

口令不由本机生成、也不落盘：它由 `gateway.json` 的 `network.secret` 用 HMAC-SHA256 派生（43 字符），
同网所有节点算出同一把，所以面板里没有「重置」，要换只能换 secret 并重新发连接码。

他端表格只有 `固定` / `访问` / `观看` / `编辑` 四枚：**不再提供 `删除` 与 `会话`** ——
删除要连带清左栏入口与正在看的会话、误点不可逆，交回宿主侧（`peers/remove` 仍在 Host 通道上，只是面板不再入口）；
「会话」也不再是端页的一页，会话在左栏树里点开就进那一条。

### 他端从哪来

没有手工表单了（`peers/upsert` 端点仍在 Host 通道上，只是面板没有入口）：节点清单只由内核的 peer 表推导，
加入网络就有记录、退出网络就消失。

### 端类型

类型不靠请求，挂在客户端自己报给内核的主机名上：`coreArgs()` 传
`--hostname "<机器名>@desktop"`，内核把这条主机名随成员公告发给全网，别的端读 peer 表时就拿到了。

- 只认 `@desktop` 与 `@mobile`：拆出名字与类型，面板「类型」列写「桌面端」「手机端」。
- 没有标记、或标记不是这两个词的，整串当机器名、类型「未知」——不猜，也不擅自改别人的名字。
- 拆出来的名字替代原来的机器名参与显示，「备注(机器名)」的优先级不变。
- 手机端暂时不能进：左栏入口、固定按钮、底部切换器都不列它，节点表里仍留一行看类型。
- 改了启动参数要内核真的重启一次才生效：`startCore()` 会接管还活着的旧内核，不会换主机名。

### 交互回执

| 操作 | 回执 |
| --- | --- |
| `刷新` | 按钮禁用并换成转圈 + `刷新中…`（`busy === 'status'`），完成后恢复 |
| `检测`（他端行） | 同上，`busy === 'ping:<peerId>'`，避免连点重复请求；连不上时状态胶囊写「连不上」+ 告警色，`title` 挂一句人话（不复述端口与 errno） |
| `复制` 连接码 | 成功后按钮变绿 + `✓ 已复制`，1.6s 后复原（`dsh-rp-copied` 轻微弹一下）；剪贴板 API 失败时退到临时 textarea + `execCommand` |

## 准入

两道闸：

- 来源 CIDR 白名单，默认只放行私网段（`127/8`、`10/8`、`172.16/12`、`192.168/16`、`::1`），
  Tailscale 的 `169.254.x` 这类链路本地地址默认不放行；
- 口令，`x-dsh-lan-token` 头或 `Authorization: Bearer`，固定时间比较；值由 `gatewayTokenOf(secret)` 派生，不落盘。

端口对内网卡开放，Windows 若弹防火墙提示请允许「专用网络」。

## 页面通道

手机壳要打开的是某一台节点**整页的 DSH**，而页面里的地址全是相对路径。网关因此把自己
不认识的路径（既不是 `/remote-peers/*`，也不是 `/api/*`）整体转给本机网页服务
`127.0.0.1:<webServer.port>`：

- 权威换成回环：`Host`/`Origin`/`Referer` 都改写，否则宿主按同源规则直接拒；
  `Host` 还必须落在回环上，这是 DNS rebinding 的防线。
- 附一枚 `x-dsh-peers-page` 头，值就是派生口令。`connection.authentication` 里注册了同一条
  verifier：带这枚头的请求以本机 owner Peer 通过准入，因此页面与它的 `/api` 调用都不用再登一次。
  浏览器来的请求在转发前会被抹掉这枚头，所以只有网关自己能走进这条通道。
- 浏览器发不出自定义头：首跳用 `?token=<口令>`，网关换成 `HttpOnly; SameSite=Strict` 的
  `dsh-peers-page` cookie 后 302 回干净地址，口令不留在手机浏览历史里。没口令时给一个填口令的页面。
- `upgrade` 事件同路：页面与 `/api` 的 WebSocket 原样隧道到本机网页服务。
- `hello` 的 `page` 如实报出这台节点有没有页面可开；`GET /remote-peers/mesh` 给出监听口。

口令、来源白名单与其它端点同一把，**没有另做账号体系**。

## 端口段位表

一切由虚拟地址 `10.126.126.X` 的末段 `X`（0–254，四段才认，否则抛 `虚拟地址不合法`）索引，
段宽 255、段距 ≥300；`freePort()` 与 `listen(0)` 已删除，端口被占就记 `listenError` 并报错，绝不顺延。

| 段基 | 用途 |
| --- | --- |
| `20000` | 插件 HTTP 监听口（`gatewayPortOf`） |
| `20300` | 节点 SSH 监听口（`sshListenPortOf`） |
| `20600` | Syncthing 同步监听口（`syncPortOf`） |
| `20900` | 到对端的 HTTP 转发口（`forwardPortOf`，仅 127.0.0.1） |
| `21200` | 到对端的 SSH 转发口（`sshForwardPortOf`） |
| `21500` | 到对端的 Syncthing 转发口（`syncForwardPortOf`） |
| 固定 | `21800` Syncthing GUI / `21810` 内核 RPC / `21820` 内核中继监听 |

## 端点

连接方式（落盘在 `<stateDir>/modes.json` 的 `active`，只有 `gateway` 或空）：

- 只有网关一种：未入网就不监听（`listenerPort()` 抛「本机还没入网」），入网即按派生口开。
- `gateway/download`：只下载解压内核，不建网、不发凭证；`gateway/enable` 与 `gateway/join`
  在内核缺失时直接回 `remote-peers/kernel-missing`，不再顺手带 33MB 下载。
- `lan/enable` / `lan/disable` 已删除；旧记录若停在局域网，启动时按「网关开着就进 gateway」迁移。
- 界面上连接方式区只有网关一张卡。

- 界面上**只给已启用的方式显示状态**：没启用的标题旁留白，不再写「未启用」这类否定句；
  已启用仍照旧显示（`已启用` / `已连接 N 个节点` / `正在连接虚拟网…` / `启动失败` / `未连接`）。
  例外是 `unavailable`（网关代码在插件重载后才可用）：已启用但当下用不了，这条必须留着。

跨域网关（本机 RPC 面新增，`gateway/*`）：

- `gateway/status` → `{ enabled, phase, vip, networkName, relay, coreReady, online[], code, forwards[] }`
- `gateway/enable` / `gateway/disable`：起停 `easytier-core`（`--no-tun`，无管理员）
- `gateway/join { code }`：解析 `DSHG1-<base64url>`，同网只补对端，换网连内核一起换凭证重启

连接码载荷 `{ v, net, secret, relay, me:{ id, name, vip } }`。接入的对端记录仍是
`{ host:'127.0.0.1', port:<本地转发口> }`，另加 `via:'gateway'` 与 `gateway:{ vip, port }`
供列表展示；口令不随记录走，用时由 `gatewayTokenOf(secret)` 现算。隧道由内核的
`--port-forward tcp://127.0.0.1:<n>/<对端虚拟IP>:<端口>` 落地，
因此既有 `forward()` / 流式 / 下载代码一行未改。

已知的两处坑：隧道刚建好的**第一跳**会被空掉（转发口先接受连接、路由未就绪），所以接入后先
用 `hello` 焐一次；同一台机器跑两个网关时监听口与 `--rpc-portal` 会撞车，现在都改成固定派生口 /
固定单口，撞车就是「端口被占」报错，不再各探一次空闲端口。

对外（网关，需口令）：

- `GET /remote-peers/hello` → `{ type, instanceId, port, version, page }`
- `GET /remote-peers/mesh` → `{ type, page, webPort }`：这台节点能不能整页打开
- 其余路径 → 页面通道，转给本机网页服务（见「页面通道」）
- `POST /api/<namespace>/<method>` → 与桌面浏览器同一个信封
  `{ type:'client-request', rpcId, method, payload: { args: {...} } }`
- `GET /remote-peers/stream?endpoint=<ns>/<method>&payload=<urlencoded json>` → **SSE 真流**：
  经 `ctx.typertGateway.wireStream.open` 打开 Remote 流式端点，逐帧 `data: <json>` 下发，
  结束发 `event: end`，失败发 `event: error`。对话用的就是 `session/follow`
  （`assistantStream: true`，含 `assistant-stream` 的 `chunk` 帧）。

对内（本机浏览器）：

- `/remote-peers` RPC 通道：`status` / `peers/list` / `peers/upsert` /
  `peers/remove` / `peers/ping` / `proxy`
- `GET /remote-peers/stream?...`：把面板的 EventSource 转发到对端的同名流式端点（令牌留在 Host 侧）
- `GET /remote-peers/stream?endpoint=workspace/follow` → 工作区基线：
  `{type:'baseline', value:{items:[{workspaceId, path, title, sessionIds}], archivedSessionIds, pinnedSessionIds}}`。
  面板用它把 `session/list` 的全部会话按对端工作区分组（未归入的单独一组，已归档的置底）。
- `GET|HEAD /api/remote-peers/file?id=<peer>&path=<绝对路径>[&v=<版本>][&download=1]`：
  转发对端 `GET /api/file`。对端在缺 `v` 时 302 到带版本号的 URL，这里把重定向改写成指回本路由
  （保留 `id`），浏览器跟随后的响应沿用对端的 `private, max-age=31536000, immutable`；
  逐字节透传 `content-type` / `content-length` / `nosniff` / CSP；`download=1` 补 `content-disposition`。
  预览图片、下载文件都走它，**不需要上传、共享目录或任何映射表**。
- `POST /api/remote-peers/present-open?id=<peer>&sessionId&seq&index&action=reveal`：
  转发对端 `POST /api/present.open`，在对端桌面显示文件位置。
- `GET|HEAD /api/remote-peers/sftp?sessionId&path`：走「远程访问」**同一条连接**上的 sftp 通道读单个文件，
  回 `content-length` 与 `content-disposition`；目录回 400、未知会话回 404。与 `/download` 的差别只在
  数据来源：范围跟着对端 `ssh/access` 走，不受会话工作区限制。

### 「远程访问」（界面对 `ssh/*` 的称呼）

面板的一级叫法统一是「远程访问」：卡片标题、节点表的列名、检测按钮、连接弹窗都用这个词。
协议名只在**通道状态**里出现（`SSH` / `SFTP` 各一条胶囊），因为用户要看的是「哪条通道能用」，
而不是「这个插件用了什么协议」。

开关是**一个**：打开就同时具备命令通道与文件通道（对端服务端把 sftp 挂在同一条 SSH 连接上），
没有「单独开 sftp」这种状态。开关的整体状态（`已开启` / `启动失败` / `未开启`）留在卡片标题右侧不变，
各通道的状态另起一行（左侧标签 `通道`），因为它们能独立失败——命令通道通了、文件通道照样可能开不出来。

通道清单只有一份（`src/client.js` 顶层的 `ACCESS_CHANNELS`：`id`、`label`、`hint`、`steps`），
渲染也只有一个 `channelPill`；加协议时在这张表里加一行，两种界面自动跟上。状态词是
`CHANNEL_STATE_WORD`（`on` 可用、`failed` 异常、`off` 未开启、`unknown` 未检测）。
**配色只有一档例外**：正常与「未检测」都走中性灰（`T.ter`），只有 `failed` / `off` 用 `CHANNEL_ALARM_COLOR`
标红——绿色留给标题旁那枚整体状态，通道胶囊不再标绿。
悬停明细（端口、错误原因）**只在本机卡片上给**（`channelPill(entry, true)`）；
节点表那一格是一行两条密排的 tag，不挂 `title`，免得气泡挡住邻行。

- 本机卡片读 Host 回的 `channels`（`sshSnapshot()` 里的 `sshChannels()`）。SFTP 没有自己的开关，
  所以它的状态跟 SSH 一致，`detail` 写清「随 SSH 会话就绪」。
- 节点表那一格从四步检测结果推（`channelListOfPeer`）：SSH 看 `enabled` + `hello`，
  SFTP 看 `sftp` + `sftp-hello`；某条通道的步骤根本没跑到（被前一步挡住）算 `off`，
  这次检测没覆盖到这条通道算 `unknown`，两者都不是失败。

节点表里的检测按钮按四步跑（`ssh/peerProbe`，任一步不过就停在那一步并带回 `steps`）：

1. `enabled` 对端已开启 —— 问对端的 `/remote-peers/ssh/status`（`sshPeerStatus`）。
2. `hello` 命令通道 —— 真建一条临时会话并发一次 `echo dsh-alive`（`sshConnect` + `sshExec`）。
3. `sftp` 文件通道 —— 在同一条会话上 `client.sftp()` 开出通道。
4. `sftp-hello` 目录读取 —— 对通道做一次 `realpath('/')`，开得出来不代表读得动。

跑完无论成败都 `sshClose`，不留常驻连接。四步只用来推通道结论：前端把那一步的失败原因
落到对应的通道胶囊上（悬停看明细），节点表不再单独画进度段。

### 远程访问上的 SFTP（客户端面）

对端服务端本来就把 sftp 子系统挂在同一条 SSH 连接上（`session.on('sftp')`），所以本机不建第二条连接、
也没有单独的开关：`ssh/connect` 建好会话，第一次文件请求才 `client.sftp()` 开通道（`sftpOf`，通道断开
自动丢掉缓存以便重开）。`readonly` / `workspace` 只接受虚拟根 `/…`，`full` 才放行盘符路径；越界仍由
对端的 `sftpRealPath` 拦，本机这侧只做路径规范化（`..` 折叠，避免把本机路径发过去）。

目录一次读完再按 `offset`/`limit` 切片，缓存 10 秒、最多 16 个目录（`sftpDirCache` 按会话分组，
会话断开整组丢弃）。下载复用「本机副本」那套落盘（`.crdownload` → rename），任务进 `liveTransfers`，
因此 `download/status` 能显示进度、`download/cancel` 也能停。方法：`ssh/sftp`（概况，打开面板时重新
问一次对端权限档）、`ssh/sftpList`、`ssh/sftpStat`、`ssh/sftpDownload`。

### 访问（节点页的第一页）

节点页头部（`renderPeerPageHeader(peer, tabsBelow)`）只有一行「返回节点列表」+ 端名 + 地址胶囊，
「访问 / 观看」标签平时贴在这一行的最右端；**打开右侧预览后**（`previewTab !== null`）左栏变窄，
标签才落到端名下面单独一行（`tabsBelow`），避免被挤到地址胶囊边上。
页签状态在 `peerTab`，只剩 `files` / `watch` 两种；端页没有「会话」页，`backToPeerList` 也把页签重置成 `files`。
节点列表里「访问」「观看」都不弹窗，而是把用户落到这个端的对应标签：`focusNav` / `activePeer` 设成该端，
`peerTab='files'|'watch'`，访问再走一次 `openFileManager`。会话清单仍会照常加载——左栏那棵树读的是同一份镜像。
离开这个端（「返回节点列表」、左栏整行、换端）时才关连接与流。

会话正文页头部**不再有「返回会话列表」箭头**：会话在左栏树里点开，回列表就是从端到端换树或点别的行，
不需要在会话页里退；标题右侧只留端标识 `peerHeaderLabel`——有备注写「备注(机器名)」，没备注只写机器名，
两者都空才退回 `host:port`。正文页的「对话」右侧仍有「访问」（`sessionTab`），切过去就用**这个会话自己的工作目录**
当首屏（`cwdOfSession` 读 `session/list` 的 `cwd`，为空时回落到权限根）。节点页访问与它共用一个面板状态：
同一个端已经连着就直接 `fmLoad` 换目录，不用再建一条连接；`openRemoteSession` 会把标签重置回「对话」。

面板的实现拆到 `src/files.js`：`FilesPanel({ fm, downloads, actions })` 只做渲染，状态与回调全由 `client.js`
的 `renderPeerFiles` 传入，所以它能被探针单独驱动。整屏由 `sshSftpRoots` 决定从哪儿开始：

| 对端权限 | 初始位置 | 写入口 |
|---|---|---|
| `readonly` | 虚拟根 `/`（对端的默认工作目录） | 一个都没有：只看、只下载 |
| `workspace` | 同上 | 行内的改名 / 删除 |
| `full` + Windows | 列真实存在的盘（`C:/`、`D:/`…），停在选盘视图 | 同上 |
| `full` + 其它平台 | 根目录 `/` | 同上 |

工具条只保留两个动作：左边「上一级」（`fm.path` 已经是 `/` 或处于选盘视图时整颗按钮不渲染），
右边「刷新」。新建文件夹、上传文件、断开都不再从工具条露出。

工具条下方那行是路径面包屑（`crumbItems` 把 `C:/a/b`、`/a/b` 拆段）：虚拟根 `/` 那一层不显示斜杠，
而是对端的真实绝对路径（`sshSftpRoots` 带回来的 `home`）；层与层之间用 12px 的 SVG chevron
（`crumbSeparatorGlyph`，1.5 描边）而不是「›」字符；祖先层是次级色小按钮，当前层只加粗成主色文本、
不挂点击——它是「你在哪」而不是跳转。每层最多占半行宽（宽度上限挂在外壳 `span` 上，内层按钮
100% 跟随），超出省略并挂 `title` 显示全文；路径串末尾紧跟一枚「复制路径」图标（悬停文案与
`aria-label` 都是这四个字），点了把 `absolutePathOf(fm)` 复制到剪贴板，1.4 秒内变成对勾。

列表里的名字（目录和文件都是）鼠标移上去加细密的虚线下划线：`client.js` 注入
`.rp-file-link:hover` 的 `underline dotted`，`toggleLinkUnderline` 再写一遍内联样式作为兜底，
两条谁先到都一样；正在右侧预览的那一项离开也保持点亮。点文件打开的是**会话页那块右侧预览面板**本身（`renderPreviewPane`），只把页签的来源
标成 `source: 'sftp'`（`openSftpPreview`）：同一份 `styles.previewTabStrip` / `previewHeader` / `previewContent`
骨架，38px 页签条（文件名 + 关闭 + 全屏/收起）、38px 路径行（目录三级色 + 文件名主色 + 刷新）、
正文区自己滚动。两条来源只在取字节与工具条上分派：`loadPreviewContent(path, source)` 遇到 `sftp` 走
`fetch(/api/remote-peers/sftp?…)` 整份读回（这条路由是流式、不分页），图片/PDF/表格/音视频把
`previewFileUrl` 给出的地址直接交给渲染器；`sftp` 来源没有本机副本，所以「打开 / 显示位置 / 文件树」
三枚工具不渲染，docx 这类要靠对端转 PDF 的格式也不做，落「无法预览 + 下载」。
换目录、返回上一层、换端、离开管理页都会把这份预览清掉（`closeSftpPreview`）。

分栏布局落在页面级：节点页的「访问」标签整块换成与会话页同一套「`conversationPage` + `pageRow`」
结构 —— 左栏 `conversationPane` 里是页头（`headerBlock` + `peerHeaderPad` 的 24/28 内边距）和文件面板，
右栏就是 `renderPreviewPane()` 本身；两栏同一顶端、通到窗口底边，只有各自的内容区出现滚动条。
会话页本来就是这种并排（页头也在左栏内），所以两边长得一样。页签条右上角的「全屏 / 收起」
两种来源同一套语义：`previewFull` 一开就把左栏（`conversationPane`）收成 `display: none`、
预览吃掉整行；`previewFull` 只在打开新文件时复位，渲染期不做重置，否则点了立刻被弹回。

盘符没有枚举请求，所以 `sshSftpRoots` 对 A–Z 逐个 `lstat` 一次，存在的留下（并发 8）；
对端没上报平台（旧版本）时也按同样的探测来判定。多盘时 `initial` 为空串，前端渲染成盘符卡片。

写操作各自一条 RPC，范围本身仍由对端 `sftpRealPath` 拦，本机只多挡一层「档位是 readonly 就别发请求」：
`ssh/sftpMkdir`、`ssh/sftpRename`（先探目标，已存在回 `ssh/sftp-exists`，免得撞上 Windows 覆盖不了的行为）、
`ssh/sftpRemove`（目录走非递归 `rmdir`，不替用户删整棵树）、`ssh/sftpPut`（512 KiB 一块，`offset` 0 从头并截断、
`last` 收尾，打开的写句柄留在 Host 的 `sftpPutHandles` 里跨多次 RPC）、`ssh/sftpLocal`
（把已下载的本机副本交给系统打开或定位）。写成功后对应父目录的读缓存立刻作废，列表不会停在旧内容。

## 左栏入口

- `sidebar.panellist` 一条固定入口「远程端」= 管理页（网关、密钥、他端清单）；
- 紧跟一条固定入口「本机端」：id 直接用主体原生的 `main` 键 `conversation`，所以点它等于
  `selectPanel('conversation')`，回到本机会话面板，不额外注册 main、也不抢任何界面；
- 每个他端各再注册一条 `sidebar.panellist` 入口（id `remote-peers:<peerId>`，order base+2+i），
  名称取该他端显示名，点开直接进入该端会话列表（`main` 侧按同一 key 注册）；
- **入口与能否进入是两件事**：当前隧道下的每个端**都**有一条 `main`（`remote-peers:<peerId>`），
  左栏那条一级入口只给固定（pin）过的端。所以底部切换器里列出的任何端都点得进去，
  没 pin 只是不在左栏常驻一行；取消 pin 时只撤那一行、主面板留着，隧道关掉或端没了才两条一起撤。
- **排序**：`sidebar.panellist` 按 `order` 升序、同值按注册顺序，原生入口只用到 0/10 这种小值。
  本插件全部入口用同一个大基数 `PANEL_ORDER_BASE = 1_000_000`（「远程端」占 base、「本机端」占
  base+1、各他端占 base+2+index），因此这一块**紧挨着**、整体落在该槽位最末，不会再被其他插件
  插进中间；列表末尾的「更多」行由原生固定追加在面板行之后，属于外壳自身，不参与排序。
- 他端增删/改名时按清单增删入口：**改名要重注册那一条面板行**——原生左栏只在槽位变化
  （`ctx.slots.subscribe('sidebar.panellist')`）时才重读 `label`（`ui-sidebar/src/client/index.ts:57-70`），
  只改 `holder.current` 名字不会触发重读；重注册时 `main` 页不动，所以正开着的会话页不受影响。
- **再点/首点自己那条入口 = 直接进这个端的会话**：主体对同一个 `panelId` 的重复点击只写
  `activePanelId`，immer 发现值没变就不产生新 state，插件拿不到任何信号
  （`ui-layout/src/client/stores.ts:94`）；图标槽位也只有 `size` / `active`，没有点击回调
  （`ui-sidebar/src/client/contract/slots.ts` 的 `SidebarPanelIconOwnerProps`）。
  所以这条动作挂在**整行按钮**上：`peerRowIconOf` 只在本端的图标上标一个
  `data-rp-peer-row="<peerId>"`，`apply` 里在 `document` 的**捕获阶段**听一次 `click`
  （`handlePeerRowClick`），点到行按钮（图标、名字、空白都算）时按行内那个图标反查 peerId，
  再 `selectPanel(key)` + `requestPeerEntry(key)`；捕获不拦冒泡，主体的 `selectPanel` 照旧执行。
  这条 `document` 监听必须每次都换成本模块的处理器（旧处理器指针留在
  `globalThis.__rpPeerRowClickHandler`，`apply` 时先 `removeEventListener` 再装新的），
  并且处理器内部不能直接调模块变量里的切端函数，而要经 `globalThis.__rpSwitchToPeer`
  现取当前实现：热重载后旧闭包若还占着监听，它写的是旧模块的 `SIDEBAR_PEER_ID` 与旧
  `PEER_ENTRY_PENDING`，新组件读不到，点端就只会停在端详情页。
  该端主面板消费这条意图时按顺序解析成一条具体会话：本端最后打开过的那条
  （`LAST_SESSION_BY_PEER`，每次 `openRemoteSession` 时记下）→ 会话列表里排序第一的可见会话
  （先按工作区成员顺序找，再退到清单第一条）→ 一条会话都没有就在默认工作区新建。
  清单还没到手（面板刚被切过来）时先不动，等 `loadSessions` 这一轮跑完（`listed`）再消费。

- **底部端切换**：`sidebar.footer.action` 一侧只注册一枚按钮（`margin-left:auto` 贴最右），宽栏是
  「图标 + 当前端名 + 箭头」、折栏只剩图标；点开的是 `shell.overlay` 里的浮层（本机端 + 当前隧道下
  **全部**端，与该端有没有 pin 无关）。两处分属不同插槽，靠模块级 `PeerSwitcher` 通道连起来；
  浮层按按钮矩形定位（`bottom: innerHeight - anchor.top + 6` 向上展开），点外面/按 Esc 收起
  （`useDismissOutside` 认 `data-rp-anchor` 与 `data-dsh-popup`）。

### 左栏工作区：停在端页时「借」这一块

原生左栏两段是不同槽位：`sidebar.panellist` 是**平铺列表**，每个条目只带 `label` + 图标，由
`PanelRow` 渲成单行，没有 children / 缩进 / 右侧时间列（`ui-sidebar/src/client/index.ts:101`、
`contract/slots.ts:47`）；图里那种「工作区头 + 缩进会话行 + 右侧相对时间」属于 `sidebar.workspaces`，
它是 `kind: 'single'`，原生 `ui-workspace` 在 `ui-workspace/src/client/index.ts:375` 注册（未写 priority，
默认 0）。所以左栏做不出文件夹式菜单，但**可以让这一块暂时换主人**：`slots.register` 的 `priority`
是遮蔽排名，升序取最小者渲染，插件用 `priority: -10` 盖住原生那条；注销后原生自动回来。

本插件的做法（`PeerSidebar`）：

- 左栏归属记在 `SIDEBAR_PEER_ID`，不由 `activePanelId` 一一对应：点端节点行、底部切换器选端、
  `activePanelId` 变成 `remote-peers:<peerId>`，三种情况都把它设成该端；点「本机端」或其他一级入口
  （`activePanelId` 既不是端页也不是会话页）清空并 `dispose()`，原生工作区浏览器恢复。
  **会话页（`conversation`）不参与判定**——点开端的会话之后主面板就是会话页，左栏仍该是这个端的树，
  只看面板 id 会在进会话那一刻把左栏交还回去（这正是「点端节点行左栏不变」的成因）；
- 树的数据不自己再拉一遍：主面板把自己已经拿到的会话清单、工作区基线、置顶/归档集合、当前打开的会话
  镜像到模块级 `SidebarMirror`（一条极简订阅通道），侧栏只读它。同一会话在两个组件里永远是同一份；
- 侧栏点一行会话 = `selectPanel('remote-peers:<peerId>')` + `requestOpenSession(key, sessionId)`；
  主面板在 effect 里消费这条意图（`OPEN_SESSION_PENDING` / `OPEN_SESSION_WATCHERS`），所以面板
  刚挂载也能补上；
- **点端就是进会话，不是进端详情页**：左栏点整行与底部切换器选端都走 `requestPeerEntry(key)`
  （`PEER_ENTRY_PENDING`，一次只留一个意图）。主面板按「这个端最后打开过的会话 → 树里第一条可见会话 →
  在默认工作区新建」解析成一条具体会话。清单还没到手时它先画会话骨架（`renderEntryWait`：页头 + 三行灰条），
  **不会先落一趟「访问」页**；解析完进会话正文，解析不出来（例如这个端还没有工作区）才退回端详情页并给错误提示。
  「返回节点列表」会清掉这条意图；
- 版式逐值照原生 `Rows.module.css` / `WorkspaceBrowser.module.css`：36px 区域头（**端名 + 「工作区」** +
  搜索 + 视图选项）、28px 搜索行、32px 行（左右 8px，左侧 `12 - 3 + 每层 12`）、会话行再让出 16px 图标槽 +
  6px 间距，因此**工作区名与会话名左端严格对齐**；标题 14px/20、时间 10px/16 且贴到行右 7px，
  组内行距 2px、组间 4px、列表底部 16px，超过 5 条折成「展开其余 N 个会话」；
  工作区行静止只显示文件夹（展开/收起两种图标，组内含当前会话时转业务色），hover 才换成右侧三角并铺行底色，
  会话行 hover 时时间列换成置顶/归档两枚图标（`[data-rp-row]` 那套 CSS 与主内容区共用）。
  相对时间照原生分档与文案（`刚刚` / `N分钟` / `N小时` / `N天` / `N个月` / `N年`，不带「前」）。
  端名取 `peerDisplayName`（备注优先，其次名字，最后 `host:port`，与左栏条目、
  底部切换器同一口径），过长按省略号收在 40% 宽以内；几个端的树长得一样时才分得清是谁的。
  折栏（56px rail）下只渲染一枚搜索图标，与原生折叠态一致；
- 这一块只负责「看与点」：宿主原有的新建工作区、本地会话搜索在端页内不出现（端上走不了宿主的目录选择，
  区域头因此只有搜索与视图选项两枚按钮）。
- **清单到手之前画骨架**，不画「暂无会话」：判据是镜像的 `peerId` 与「该显示的端」不一致、镜像的
  `listed` 还没落地、或主面板正 `busy === 'sessions'`。骨架照原生搜索结果那套（16px 圆点 + 65% 长条，
  `--dsw-alias-bg-skeleton` 底，`search-skeleton` 同款 2s 呼吸），尺寸换成 32px 会话行、左端对齐会话标题；
  这一块的五条在 CSS 里（`[data-rp-skeleton]`）而不是内联，呼吸关键帧只注入一次。
  「该显示的端」取 `SIDEBAR_PEER_ID` → 面板 id → 镜像 id，所以切换那一刻区域头就换成新端名，
  不会先闪一遍上一个端的旧树。
- **视图选项照原生三组**（`VIEW_MENU_GROUPS` → `PeerViewMenuOverlay`）：分组方式（按工作区 / 按工作区树 /
  单列表）、排序方式（手动排序 / 最近更新）、筛选会话（隐藏已归档 / 全部对话 / 仅已归档）。头部的滑杆按钮
  （`data-rp-view-anchor`）只负责开，菜单本身挂在 `shell.overlay`（两者分属不同插槽，靠模块级
  `SidebarViewMenu` 通道连起来，菜单按 `anchor.bottom + 6` 向下展开、放不下就翻到按钮上方）。
  选择落在 `SidebarView`（localStorage 键 `remote-peers.sidebar-view`），切端不丢：
  `workspace-tree` 按路径前缀嵌套工作区（`owningParentFolder` 口径），`flat` 不画工作区头、所有会话平铺，
  `updated` 按 `updatedAt` 倒序、`manual` 保留对端给的成员顺序，置顶在这两种排序里都恒在最前。

## 流式区：复刻原生「思考」行

对端 `session/follow` 的 `assistant-stream` 里，chunk 分 `text-delta`（回答）、`reasoning-delta`（思考）、
`tool-call-delta`（工具参数片段），三者都带 `text`。`chunkText()` 只认回答增量，思考与工具参数不进正文
（否则表现是「先刷满一段英文思考 → 该步 end 清空 → 下一步再刷 → 几轮后才看到回答」）。

思考按原生 `ReasoningRow` + `DisclosureRow` + `TextShimmer` 复刻：

- 24px 一行：16px 图标框（`IconThinkOutlineRegular` 14px，16px 内居中）+ gap 6 + `思考`（13/24、
  三级文字色、400 字重）；hover 时整行转二级色、图标淡出让位给 chevron（`[data-rp-think-row]` CSS）。
- 折叠摘要：流式中取「最近一个已写完段落的首行」（`latestParagraphFirstLine`），完成后取首行，
  `**` 去掉；前面有 2×2px 的圆点分隔（`margin: 0 8px`）。
- 流式中的摘要右侧 48px 渐隐且不省略（`mask-image: linear-gradient(to right, black calc(100% - 48px), transparent)`），
  并叠一层 `TextShimmer` 扫光（底稿可读、扫光层 `aria-hidden` 的遮罩副本，1.5s `steps(48)`）。
- 点整行（含键盘 Enter/Space）展开：`padding: 4px 0 4px 22px`，正文用 `MarkdownText variant="compact"`；
  展开时左侧换成向上 chevron，摘要隐藏。
- 正文流式块与思考行同属一个 `gap: 16px` 的列（原生 `AssistantMarkdown .body`）；原生没有打字光标，
  所以也不画 `▍`。

顺带：`reasoningDisplayText()` 按原生 `reasoningText()` 剥掉开头的 `<signature>…</signature>`。

进入某个他端后，列表按原生左栏的形状渲染三层：

```
▾ 📁 <对端名>            5   · <最近会话的相对时间>
   ▾ 📁 DS Bot           1   · 2天
       Chief             2天
   ▸ 📁 未归入工作区      3   · 21小时      ← 默认展开，点文件夹行折叠
```

- 文件夹行：chevron + 原生文件夹图标（`navFolderGlyph`，取 `IconFolderOpenRegular/CloseRegular`）+
  名字 + 会话数 + 右侧相对时间；点行折叠/展开（`sessionTreeOpen`，key 缺省即展开）。
- 会话行：缩进一级，标题 + 右侧相对时间（`刚刚 / N分钟 / N小时 / N天`，超一周给日期），
  整行可点开会话；sessionId 与 cwd 收进 `title`。
- 组顺序来自 `workspace/follow` 的基线顺序，未归入的单独一组、已归档置底且默认收起；
  「分组：时间」按钮仍是平铺一层。

## 会话页

会话页是**本机自绘**（未复用宿主会话组件：原生的会话视图绑在本机会话 scope 上，远端会话没有 scope）。
只还原原生观感，不复刻与本插件无关的控件：

- 标题 + 模式标签：模式名取 `session/list` 的 `projections.values.agentPreset`（`null` = 对端默认预设），
  再用 `agentPresets/list` 的清单映射成名字；内置预设宿主不给 `name`，按宿主文案映射
  （`standard` 标准模式 / `ptc` PTC 模式 / `minimal` 极简模式 / `cordis` 创造模式）；
- 两个 tab：`对话`（正文 + composer）与 `访问`（这个会话的工作目录，复用节点页的文件面板）。
  原生还有 `轨迹`，它需要事件级的调用树，本插件不提供，直接不做；
- 正文通栏 `maxWidth: 820`：助手不加气泡，用户靠右浅灰气泡；
- 正文渲染支持围栏代码块、整行加粗的小标题、无序/有序列表的悬挂缩进、段落折行；
- 代码块用原生代码卡片：给 `MarkdownText` 的 `labels.code` 传 `toolbarLabels`
  （`{ codeLabel: '代码块', wrapLabel: '自动换行', unwrapLabel: '取消自动换行' }`，同
  `ui-chat/src/client/markdown-labels.ts`）。这样 `CodeBlock` 走 `CodeToolbar`：左侧是语言名
  （围栏没写语言时就是「代码块」）、右侧是换行开关 + 复制图标；不给 `toolbarLabels` 时是旧的
  纯文本「复制」条，样式和交互都跟原生不一致。换行默认开、只作用于当前这张卡片、不影响复制出的
  源码；复制成功后图标换成「已复制」一秒；高亮/换行/diff 围栏全部由原生 `CodeBlock` 自己实现，
  本插件不重画；
- 文件/图片卡片：**只渲染卡片，不跨端传字节**；点击卡片（含消息里的附件卡）都走右侧预览面板，
  数据由 `openFilePreview()` 按该会话 `cwd` 解析后的路径经 `/api/remote-peers/file` 转发；
- 待发附件上行：`File` 自己作为请求体直接 `POST /api/remote-peers/upload`（网关流式转发到节点的
  `/api/session/uploadFileBinary`），不经 JSON-RPC、不做 base64；节点回 `{ ok, value: { receiptId } }`，
  发送时正文里只带收据。失败态（含节点自己的 `error.message`）留在卡片上，点击重传；
- 底部状态行：`N 轮 M 步 · tok/s · 累计 token · 缓存命中 · 上下文占用`，取自会话事件里的
  `turn/start`、`step/start|end`、`assistant/message.data.usage`、`request/context.data.contextWindow`。

### 轮次导航与历史分页

右侧竖排刻度 = 用户提问（`turnOutline` ∪ 已加载轮，首帧即有全部刻度），悬停出预览卡、点击跳转。

- 预览卡：原生几何 —— `right: calc(100% + 10px)`（挂竖轨的兄弟节点，不能被 `overflow` 裁掉），
  `top: calc(50% + 轨内偏移 - 轨高/2)`，`transition: top 140ms`；
  刻度 `onBlur`、轨 `onPointerLeave`、`pointerleave`/`window blur`/`visibilitychange`、正文滚动都要清态。
- 落点：`data-rp-turn-anchor` 只挂在提问行（助手块留 `data-rp-turn` 供高亮），跳转按 rect 差值对齐到
  视口顶 + 24px，并连等数帧重复对齐。
- 历史：首屏 500 条 + `turnWindow{50,2}`，滚到顶走 `session/events` `beforeSeq` 续页；跳未加载轮时循环翻页覆盖目标 seq。
  顶部边缘药丸镜像 `hasMore`：可点「加载更早的消息」，到底显示「已到会话开头」。

### 「已完成，用时 N 秒」明细

一轮结束行，两层折叠（第三层不做）：

- 第一层：点「已完成，用时 N 秒 ⌄」展开一行分组标题（原生 `processTitle` 规则：按分类计数取前三，
  一类直接写、两类 `A并B`、三类以上 `A、B、C等`；纯推理写「已完成分析」）；
- 第二层：点分组标题展开逐步行 —— 推理为 `思考 · <该段首行>`（原生 `FirstLine` 摘要，不把整段拼成一行），
  工具为 `运行命令 / 读取文件 / 写入文件 / 编辑文件 · <工具 description，缺省取 path/query>`，
  非用户来源的 `user/message` 为 `上下文注入 · <source.kind>`；
- 第二层明细块**限高**（原生 `ChatGroupSeat.module.css .body` 的 `max-height: min(400px, 50vh)`）：
  内容超高就在块内滚动（`overflow-y:auto`、`scrollbar-gutter:stable`），上下还有内容时该侧压 24px 渐隐
  （镜像原生 `useProcessScroll` 的边缘渐隐；滚动位置按轮号记在 `processScroll`）；
- 数据只取当前窗口事件（`step/start` 分段），不做额外请求；拿不到数据时不出箭头。
- 逐行左侧图标用原生 `ui-primitives` 的 artwork（1px regular，14px 显示）内联 SVG：思考 `think-outline`、
  上下文注入 `context-injection-outline`、工具行按分类取活动图标（`commands→api`、`webFetch/read→browse`、
  `webSearch→globe`、`edit/write→edit`、`code→code`、`search→search`、`subagents→agent-preset`、`plan→plan`、
  `questions→question`、其余 `sparkle`），不再用 `✳ / › / ▤` 文本字符；
- `/permission` 斜杠命令（`command/run` / `command/done` 且 `name === 'permission'`）不渲染成正文，原生只在权限 chip 里体现。

### 「+」添加菜单

输入框左下角的 `+` 打开原生样式的菜单，只保留本次要求的五项：

| 项 | 行为 |
|---|---|
| 文件 file | 打开本机文件选择框，选中的文件以胶囊列在输入框上方（**跨端上传未接入**，发送时会提示"只发送文本"并清空） |
| 目标 goal | 输入框内嵌蓝色 `/目标` 标记 + 提示「输入目标，智能体将持续执行…」，回车后以 `/goal <内容>` 走命令通道 |
| 计划 plan | 同上，蓝色 `/计划` + 「描述你的任务以生成计划」，提交 `/plan <内容>` |
| 压缩 compact | 立即执行 `/compact`，结果以 `> compact · …` 两行（执行中 / 完成）落在会话里 |
| 下载日志 export | 本机 `GET /api/remote-peers/export?id=<peer>&sessionId=<sid>` 流式转发对端 `session.export` ZIP，并弹「Session 导出已开始下载」 |

未实现（按要求不做）：反馈 feedback、权限 permission、模型 model、mobile —— 权限与模型已有各自入口，mobile 属其他插件。

**斜杠命令统一走 `commands/execute`**：输入框里以 `/` 开头的文本不再当消息发送，而是
`{args:{agentId, line, submittedAttachments:[]}}` 直接执行；`command/run` 与 `command/done`
事件渲染成灰色 `> name · text` 行（`kind:error` 用红色）。

**导出路由**：`index.mjs` 新增精确 fetch 路由 `/api/remote-peers/export`，与 stream 路由同批注册
（失败按 250ms 退避重试），对端令牌只留在 Host 侧，浏览器只与本机通信。

### 标题栏「⋯」菜单

与原生 breadcrumb 右侧的 `⋯` 菜单同版式（`Menu.module.css`：卡片 `padding:4`、`radius-lg`、
`elevation-prominent`、`surface-fill` + `blur(40px) saturate(150%)`；行 `min-height:34`、`6px 8px`、
`gap:6`、`13/20`；图标 14px，路径照搬 `copy-outline` / `download-outline`）：

| 项 | 行为 |
| --- | --- |
| 复制会话为 Markdown | 只走转发路由 `GET /api/remote-peers/markdown?id=<peer>&sessionId=<sid>`：Markdown 由对端 Host 的 `GET /api/session.markdown` 用 `formatSessionMarkdown` 生成，本机不做任何本地拼装；失败即「无法读取 Session 进行复制，请重试」。写剪贴板用 `ClipboardItem` 延迟写（保住点击激活），成功弹 toast「Session 已复制为 Markdown」 |
| 下载 Session 日志 | 与「+」菜单的「下载日志」**是同一个功能**：原生两处都落到 `sessionLogDownload.download(sessionId)` → `GET /api/session.export` ZIP；这里复用同一个 `downloadExport()`（本机转发对端 ZIP，不本地生成） |

未实现（按要求不做）：在应用中打开（`ui-open-in-app`）、反馈（`ui-message-feedback`）。

### 文件卡片与右侧预览

卡片数据来自工具调用 `present` 的参数（`{files:[{path, description}]}`），按 `turn/end` 落到该 turn
的正文尾部（原生 turn-tail 位置）；版式照 `PresentedFileCard.tsx` / `Deliverables.module.css`：
60px 高、`padding:8px 10px`、`gap:10`、`0.5px` l1 描边、`radius-lg`、卡底 `card-fill`，图标块 40×40
（`radius:10`、`card-tile-fill`、`FileTypeIcon` 20px），名称 13/20 500，描述 10/16 三级色（hover 换
「在侧边栏预览」），单卡 1 列、多卡 2 列（容器 <620px 折成一列）。相对路径按该会话 `cwd` 解析。

点卡片 → 右栏预览页签（`PreviewFrame` / `TextPreview` 版式：38px 页签条 + 38px 路径行 + 正文）：

| 类型 | 数据通道 | 渲染 |
| --- | --- | --- |
| png/jpg/gif/webp… | `/api/remote-peers/file?id&path` | 图片按宽度缩放（`bg-document-preview` 底） |
| txt / 其它文本 | `workspaceFiles/read`（`workspaceFileScopeId` = sessionId，`range:{offset:0,limit:4000}`） | 等宽逐行，8px 文档内边距、每行 10px 缩进 |
| csv / tsv | 同上 | `A1` + `fx` 工具条、A/B/C… 列标、行号、网格、底部 `CSV` / `100%` |
| md | 同上 | 原生 `MarkdownText`（表格、代码、列表），`pathImages` 把相对图片解析到转发 URL |

路径行右侧与原生一致：刷新、打开、显示文件位置（下载走 `download=1`）。
卡片右侧是原生分段按钮（`ui-open-in-app` 的 28px 图标格 + 0.5px 分隔 + 20px caret，24px 高、
`radius-md` 发丝描边）：**主按钮是「打开」**（图标 `IconRightUpOutlineRegular`，原生在有应用关联时
就是这个箭头而不是文件夹），caret 菜单只有「显示文件位置」一项。**应用列表不做**（对端的应用清单
没有远程入口，原生在这种情况下也会退化成定位）。

**动作发生在本机，不是对端。** 对端的 `session/openWorkspacePath` 是在对端桌面上起窗口 —— 用户
在 A 机看 B 机会话时，B 机弹出记事本等于「点了没反应」。所以走本机通道 `open-local`：
`/api/file?path=` 把字节拉回 `stateDir/open/<uuid>/<basename>`，再交给系统：`open` 用
`cmd /d /s /c start "" "<file>"`（按文件关联，zip/md/docx 一样），`reveal` 用
`explorer.exe /select,"<file>"`（macOS `open -R`、Linux `xdg-open <目录>`）。回执在会话页底部
（绿底 `已在本机打开 …`，失败红字），因为窗口在别人的屏幕上，本机必须有可见反馈。

请求形状（实测）：`open-local` 的入参 `{ id, path, action? }`，`action: 'reveal'` 只定位。
对端 `/api/file` 带 `x-dsh-lan-token` 可取字节（README.md 实测 10,756 B、`text/markdown`）；
对端 `session/openWorkspacePath` 直接调也返回 `{"opened":true}`（可用于核对对端是否可用）。

**位置要求**：`openPeerPath` 这个 `const` 必须写在会话页那条提前 `return renderConversation()`
之前。会话页走早退分支，晚定义的 `const` 在该次渲染里从未初始化，点击时才会抛
`Cannot access ... before initialization`，表现就是「按钮点了没反应」。
打开失败时在会话页贴一条 toast（`openErrorToast`），并把「路径」页作为兜底打开。
助手 Markdown 里也注入了原生 `MarkdownText` 的 `pathImages` / `fileMentions` 解析器：
本地图片换成转发 URL，路径形态的行内代码变成可点开预览的 chip。路径文本本身保持对端原样。

正文图片走**字节转发 + `blob:` URL**，而不是直接把转发路由的相对地址交给渲染器：原生
`MarkdownText` 的 `pathImages` 只接受绝对 URL（`http:`/`https:`/`blob:`/`data:` 或
`dsh-app://app/api/file?` 这三条桌面媒体路由），`/api/remote-peers/file?…` 这种相对地址会被判成
「无词表」并退回 alt 文本（表现为正文只剩图片说明）。因此 `ensureRemoteImage()` 先用同一个转发路由
`fetch` 回对端字节，转成 `blob:` URL 再交给 `pathImages`；同一路径只取一次（`imagePendingRef` 去重），
换对端或离开面板时统一 `revokeObjectURL`。取不到字节时仍保留 alt 文本，与原生同一套兜底。

图片还包在原生 `MarkdownDelegateProvider` 里（`fileImages` = 本机 `resolve` + 文案 +
空拖拽实现）：原生 `MarkdownText` 只有拿到这份委托才会把图包成 `button.imageButton`
（`cursor: zoom-in`、`title`/`aria-label` = 「打开原图」），点击走原生 `ImageLightbox`
（全屏遮罩 + 右上关闭 + Esc 关闭 + 关闭后焦点回落）。拖动图片不接管（`prepare.start` 返回 false），
点了照常开原图。

同一份委托还提供 `openFile`：原生 `MarkdownFileLink` 在没有 `openFile` 时只吐纯文本（正文里的
`[README.md](…)` 看不出是链接、点了没反应），有它才渲染成 `button.fileMention.fileLink`
（按扩展名取图标、原生 hover 下划线、`title` = 对端全路径），点击即 `openFilePreview({ path })`
打开右侧预览面板。行号（`options.line`）本机预览不定位，直接忽略。

**正文里的行内代码只在原生的范围内解析**（`markdownResolvers(turn)`）。原生把行内代码变成文件芯片
靠 `chatFileMentions.forClosing` → `producedFileMentions`：候选项只有该轮「产出/呈现」的文件
（成功结算的 `write`/`edit`/`patch`/`apply`/`str_replace` 调用 + present 卡片，外加这些工具调用的
**字面参数路径**），匹配规则是 `path === token`、`basename(path) === token`，唯一命中才取。
因此裸文件名（`set-01.png`、`README.md`）能解析，而普通路径形态（没被产出的目录名
`doubao_out/jesus-10/`、模板名 `image_raw.png`）保持内联代码——原生本来就这样，不要一律当链接。
`pathImages` 同理只认绝对路径（原生 `localPathMediaUrl` 走 `isAbsoluteWorkspacePath`），相对图片路径仍是 alt。

目录路径（带尾斜杠、且确实出现在 Markdown 链接里，例如 `[目录](doubao_out/jesus-10/)`）原生
`parseFileLink` 不排除，`openFile` 交给侧栏按地址挑视图，目录得到文件夹列表。本机复刻用对端
`workspaceFiles/list`（网关参数 `{ workspaceFileScopeId: <sessionId>, path }`，wire 上必须叫
`workspaceFileScopeId`，写 `workspaceFileScope` 会 `gateway/arguments-invalid`），在右侧面板渲染
名称 + 大小的列表：点目录继续下钻、点文件按文件预览打开。若 `workspaceFiles/read` 报
「is a directory」自动退到同一条列表，不再甩红字。

改动卡片只保留「已编辑 N 个文件」+ 文件行 + hover 的「在侧边栏预览」，不再显示 `+/-`：真实数字
来自对端 `git diff-tree --numstat`（`workspace-changes/recorder.ts`，只存在内存），历史轮次取不到时
只能按工具参数行数估算，误差不可控，索性不显示。因此 `deriveChanges()` 只记「本轮改了哪些文件」：
`mutationPathOf()` 从写盘类工具参数取路径，成功的 `tool/result` 用 `meta.path` 归一到绝对路径。

### 权限预设（可切换）

输入框左下角是与原生一致的三档下拉（盾牌图标 + 右侧勾选）：

- 当前值：最近一次 `permission/preset` 事件（`read-only` / `workspace-write` / `danger-full-access`），
  按宿主文案显示为「仅可查看 / 工作区内修改 / 完全权限」；
- 候选清单：`POST /api/permissionPresets/catalog`（`{args:{}}`）；
- 切换：`POST /api/commands/execute`，payload
  `{args:{agentId:<sessionId>, line:"/permission <preset>", submittedAttachments:[]}}`，
  返回 `value.result.kind === 'success'` 才算成功（实测 `preset read-only` → 再切回 `workspace-write` 均通过，
  会话里出现 `permission/preset` + `command/run` + `command/done`）。
- **注意**：必须走 `commands/execute`；把 `/permission ...` 塞进 `session/prompt` 只会变成一条普通用户消息。
- `danger-full-access` 在原生 UI 上要过一次风险确认，这里同样复刻：居中弹窗（警示图标 + 标题
  「确认启用完全权限？」+ 说明文案 + 勾选「我已了解风险，并愿意继续」+ 取消/启用），
  **不勾选时确认按钮禁用**，勾选后才提交 `commands/execute`。
- 对端会话必须是活的 Agent（`agentId` 能解析到 Agent）；冷会话会由宿主按需要恢复。

### 模型与推理等级（会写到对端）

输入框右下角的 `模型 + 推理等级` 是可用的真实选择器：

- 模型列表来自 `POST /api/session/modelCatalog`（`{args:{}}`）；
- 点模型或推理等级 → `POST /api/session/selectModel`，payload `{args:{request:{sessionId, provider, model, reasoningEffort}}}`
- 改的是**对端会话的真实选择**，对端界面刷新后同样生效；宿主还会顺手把它存成对端默认模型。

## 审批 / 提问回传

对端要审批时（`approval/policy: ask`），面板顶部会弹出审批卡片。通道是 Gateway 的
forwarded-event，不是 Remote 流式端点：

- 订阅：`GET /remote-peers/stream?endpoint=$events&payload={"args":{}}`
  （SSE；首帧 `{type:'ready', clientId}`，随后 `{type:'waterfall', event, eventId, request}`
  / `{type:'emit', ...}` / `{type:'cancel', eventId}`）
- 应答：`POST /api/$events/result`，envelope 内 `payload.args = {clientId, eventId, outcome}`
  - 审批：`outcome = {kind:'result', value:'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'}`
  - 不接管：`outcome = {kind:'next'}`
- 约束：应答必须来自**同一个 Peer**（本插件只有一个 Peer 实例，天然满足），
  且 Peer 需 `interactions:'answer'` 与 owner principal。

实测（`sdk-test-20261124-a`）：`approval/asked`(seq107) → 回传 `allowed-once` →
`approval/decided`(seq108) → `tool/result`。`user-questions/request` 也会作为 waterfall 到达，
落成结构化的提问卡（选项、推荐徽标、自定义答案、跳过/提交）。

**这条流是端级的，卡片是会话级的**：`request.sessionId` 带着事件属于哪条会话，所以只有
`sessionId === openSession` 的事件才贴到当前这条会话下面（`sessionInteractions`）；换会话时整份清空。
否则别的会话挂着的提问会跟着每条会话一起出现——事件本身可能还是几天前的、早已不该在这条会话里问。
应答成功或 `cancel` 帧到达后从列表里移除。

回答落库后，对端在会话里留下的是 `tool/call`（`ask_user_question`，参数是 snake_case 的
`{ questions: [...] }`）与 `tool/result`（只有一个 text 块，正文是 `{ answers: [{ id, selected, custom? }] }`，
**不含 questions**）。原生 `answeredQuestionDefinition` 把这两条拼起来，整组替换成 `question-reply` 气泡，
原工具卡不再显示；`user/message` 上 `source.kind === 'user-question-reply'` 是晚回复那条路径。
面板两条都认：`askCalls` 按 `callId` 记住题面，结果回来且 `answers` 与题数一一对上才折成回执（`replyPairsOf` /
`replyValuesOf`），失败、仍在等待或条数对不上的结果都不算已答。
复制按钮用 `眉标 — 问题 / 回答：…` 的可读文本而不是原始 JSON；选中项在前、自定义答案在后，未答的那问显示「已跳过」。

## 已知边界

- 只走跨域虚拟网：没有内网直连通道，两端必须先进同一张网；网关关着就完全不监听。
- 端口是硬约定：被占用即写 `listenError` 报错，不换号；虚拟地址不是四段 IPv4 一律抛错。
- 重载时旧实例可能仍占着 `/remote-peers` 通道与 `/api/remote-peers/stream` 路由：注册失败会退避重试
  （最多 12 次 ×250ms）并写 `apply.log` 的 `rpc retry n` / `fetch retry n`。
  若面板出现 `transport failure for /remote-peers/status: HTTP 405`，通常就是宿主侧 apply 没走完——
  先看 `apply.log` 是否停在 `before listen`。
- `user-questions/request` 只能跳过，不能代为作答。

- 对端文件预览、终端等路径类入口在本地无意义，面板不提供。
- v1 面板自成一页，不接管本地侧栏的「工作空间」区域（那是一个 single 占位的插槽，
  接管就等于替换掉本地会话列表）。
- `stateDir/apply.log` 是挂载埋点（每次热重载追加一行），排障用。

## PDF / Word / Excel / PPT 预览：复刻主体的渲染链

原生 `ui-sidebar-documentpreview` 的做法分成两段，本插件按同样分段复刻：

1. **转换在 Host**：`officeKit/render(workspaceFileScopeId, path, priority)` 用 LibreOffice Kit 把
   `doc/docx/xls/xlsx/ppt/pptx` 转成 PDF 字节（`RenderedDocumentBytes`，带 `version`/`missingFonts`/
   `generation`）。对端网关是同一个 `/api` 通道，所以直接 `POST /api/officeKit/render` 即可（实测
   `sample_files/01_产品需求说明书.docx` → 200 multipart，抽出片段是 `%PDF-1.7` 227,451 B）。
   Host 侧新路由 `GET /api/remote-peers/office?id&sessionId&path` 负责转发并按 `content-type` 的
   boundary 取出第一个二进制片段，回 `application/pdf`（不落盘、不经过 JSON）。
2. **渲染在 Client**：与原生同一版本 pdfjs（6.3.289）。库与 Worker 都不进 bundle，插件自带
   `vendor/pdfjs/{pdf.min.mjs, pdf.worker.min.mjs}`（从仓库 `packages/client/ui-sidebar-documentpreview/
   node_modules/pdfjs-dist/build` 复制），由 `GET /api/remote-peers/asset?name=…` 提供：打开预览时先取库
   文本，再 `import(blob:)` 装成模块；worker 源码同样运行时取回、按构建期同样的规则处理后在普通 worker 里跑
   （`pdf.worker.min.mjs` 没有静态 `import`，只有一处 `import.meta.url`，换成字面量即可当 classic worker 用）。

`PdfPreview`（模块作用域，位置稳定，避免父组件每次 render 都换组件类型导致重挂）负责：取字节
（`file`/`office` 两条转发路由都行）、`getDocument`、逐页 canvas、缩放（`zoom` 百分比，初值按容器
宽度算）、页码跟随滚动、旋转 90°、适应宽度、下载；工具条外观对齐主体的 `pdfBar`。

**为什么不再用 `<iframe>`**：iframe 里是 Chromium/PDFium 的内置阅读器，会带自己的深色工具栏、左侧
缩略页、系统主题配色，样式不受控，和主体的 pdfjs 自绘观感差得远——`#toolbar=0` 一类 open 参数只能
去掉一部分 chrome。

## 各格式预览对照（只做预览，不做编辑）

| 扩展名 | 主体做法 | 插件现状 |
|---|---|---|
| png/jpg/jpeg/gif/webp/bmp/ico/svg | `bytes-complete` + 缩放视口（适应宽度/固定比例/拖拽） | `ImagePreview`：适应宽度、±10%、1:1、Ctrl+滚轮缩放、下载 |
| pdf | pdfjs 6.3.289 + 文本层 | `PdfPreview`：pdfjs canvas、页码、缩放、旋转、下载 |
| doc/docx/ppt/pptx | `officeKit` 转 PDF → pdfjs | 同链路：`/api/remote-peers/office` 取 PDF → `PdfPreview` |
| xls/xlsx | 客户端 `exceljs` + fortune-sheet 网格 | `ExcelPreview`：插件自带 SheetJS `vendor/xlsx/xlsx.full.min.js`（UMD 文本运行时执行），列标 + 行号 + 列宽 + 底部 Sheet 页签，只读 |
| csv/tsv | 同一套表格外观（A1/fx/列标/行号） | 自绘 `renderCsvBody`（保持原实现） |
| md/markdown | 原生 MarkdownText | 原生 MarkdownText（同渲染器） |
| code（`CODE_HIGHLIGHT_EXTENSIONS`） | shiki 语法高亮 + 行号 | 用原生 MarkdownText 的围栏代码块渲染（同一高亮引擎 + 复制工具条）；语言映射逐条照抄 `packages/util/code-language` |
| txt/log/其它纯文本 | 分页读取 + 行号 | 分页读取（`workspaceFiles/read`，4000 行），逐行渲染 |
| html/htm | `bytes-complete` + 沙箱渲染 | `srcDoc` + `sandbox="allow-scripts allow-popups allow-forms"`（无宿主同源权限） |
| mp4/webm/mov/m4v/ogv/mkv/avi | 原生不提供 | 插件加做：`<video controls>` 直连转发路由 |
| mp3/wav/m4a/flac/ogg/aac/opus | 原生不提供 | 插件加做：`<audio controls>` |
| 其余不识别容器（zip 等） | `TextPreview` 的 unsupported 空态（36px 灰化图标 + 「该格式文件暂时无法预览」 + 「打开」） | 同款空态 + 分段「打开」按钮（主格 = 本机打开，caret = 「显示文件位置」→ 路径页） |

所有渲染库都不出宿主：`GET /api/remote-peers/asset?name=pdf.min.mjs|pdf.worker.min.mjs|xlsx.full.min.js`
从插件目录 `vendor/` 读取并限白名单返回；`pdfjs/cmaps/`、`pdfjs/standard_fonts/`、`pdfjs/wasm/` 三类前缀
按文件名放行。这一条同时是首屏体积的来源：`lib/client.js` 只剩插件自身代码，库要等预览打开才取。
