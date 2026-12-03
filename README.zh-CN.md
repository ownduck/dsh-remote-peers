# dsh-remote-peers

[English](README.md) | 中文

在自己的侧栏里操作另一台机器上的 DeepSeek Harness —— 走局域网。社区 DeepSeek Harness 插件，非 DeepSeek AI 官方产品。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

一个插件，两件事，不改 DSH 本体：

1. 本机把自己的能力公开成一个带共享密钥的 HTTP 网关（监听 `0.0.0.0`，端口由系统分配）；
2. 桌面里多出一个**远程端**面板：填对端的 `ip:端口 + 密钥`，就能看到对端的全部会话
   （按对端工作区分组），读历史、发消息并流式接收、回传审批、预览与下载文件。

对端不需要另开 API。网关把请求以**对端本机操作者 Peer** 的身份派发进 DSH 自己的
`/api` 通道（`connection.createSharedFetchHandler('/api')`），所以对端暴露的能力和它的桌面完全一致。

## 安装

需已安装 DSH，并能使用 `dsh` 命令（`desktop` 或 `web`）。

```powershell
dsh plugin --profile desktop add dsh-remote-peers
# 或: dsh plugin --profile web add dsh-remote-peers
# 或: dsh plugin --profile desktop add github:ownduck/dsh-remote-peers
```

安装后重启 DSH，打开侧栏的 **远程端** 入口。

```powershell
dsh plugin --profile desktop remove dsh-remote-peers
```

两台机器都装本插件。要被访问的那台，在面板里能看到自己的局域网地址、端口与密钥；
你正在用的这台，把地址 + 密钥登记成一条他端即可。

## 能做什么

- **会话**：对端的全部会话，按对端工作区分组，已归档的置底
- **对话**：分页读历史、发消息、流式接收回复；思考行、代码块、Markdown、文件卡片都对齐宿主外观
- **附件**：`Ctrl+V` 直接粘贴，或从 `+ → 文件` 选；图片成 64×64 缩略图，其余文件成 240×64 文件卡。
  选中即开始上传到对端，发送时随正文带一张 `{ type: 'file', receiptId }` 收据
- **审批 / 提问**：在本侧批准或作答，决定回传给对端
- **文件**：右侧预览 PDF / Word / Excel / PPT / 图片 / 文本；下载落进同一份本机副本，
  **打开**、**下载**、**显示文件位置** 共用这份副本
- **运行态**：对端仍在跑的会话会一直显示运行状态，重开面板后也在
- **跨域连接**：面板顶部的「跨域网关」用 EasyTier 组一张虚拟网，两端不在同一个局域网也能互连。
  本机启用后把**连接码**发给对端，对端粘贴即接入；对端给的连接码粘进来，则反过来由本机接入对方。
  内核以 `--no-tun` 运行，免管理员、不建虚拟网卡；内核是独立的一步（先「下载内核」约 33MB 到
  `<stateDir>/easytier/`，再「启用」或直接用对方的连接码加入），之后每台机器一个转发口
  （`127.0.0.1:37500+` 虚拟地址末三位的数）直连对方网关，接入的节点就是一条普通对端记录，会话、附件、文件、审批的
  行为与局域网完全一致。
  节点清单没有中心也没有公告：每个节点直接读内核的 peer 表拿到全网虚拟地址，插件端口＝
  `37000 + 末段`，口令＝`network secret` 派生的固定串，所有节点算出同一套结果，谁都不必通知谁。
- **连接方式二选一**：局域网与跨域网关各有一个启用开关，初始都不启用（本机不监听）。同一时刻
  只能启用一种；启用哪种，节点清单、左栏入口、会话与附件就只走这种方式下的节点。切换会关掉
  另一种，但它的节点记录保留，切回来即可恢复。
- **左栏跟着端走**：左栏固定是「远程端 → 本机端 → 各端」三段。停在某个端时，「工作区」整块换成
  该端的会话树（按对端工作区分组、可折叠、置顶/归档、点一行就在主内容区打开它）；回到「本机端」
  或节点列表，这一块立刻还原成宿主自己的工作区。点左栏某个端的整行就直接进它的会话——先回这个端
  最后打开过的那条，没有记录就开列表里排序第一的那条，一条都没有就在它的默认工作区新建。
  底部还有一行切换器，本机与所有端都在里面，不管有没有 pin。

## 安全

网关上有两道闸：

| 闸 | 默认 |
| --- | --- |
| 来源 CIDR 白名单 | 只放行私网段：`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`::1/128` |
| 共享密钥 | `x-dsh-lan-token` 头或 `Authorization: Bearer`，固定时间比较 |

密钥首次启动自动生成（43 字符），面板里可**重置**；重置后旧密钥立刻失效，别处登记过本机的他端需要重填。
跨域网关方式下口令不来自本机，而是由网络 `secret` 派生：换口令等于换 secret、等于整张网重来，
所以那里没有「重置」，只有重新发连接码。拿到连接码的人可以推出全网任何节点的口令——连接码本身就是进网权。
端口对局域网开放，Windows 弹防火墙提示时请允许**专用网络**。

网关不暴露 DSH 源码，也不携带本机任何凭证；密钥只留在对端 Host 进程内，从不下发给浏览器。

## 端点

对外（网关，需密钥）：

- `GET /remote-peers/hello` → `{ type, instanceId, port, version }`
- `POST /api/<namespace>/<method>` → 与桌面浏览器同一个信封：
  `{ type: 'client-request', rpcId, method, payload: { args: {...} } }`
- `GET /remote-peers/stream?endpoint=<ns>/<method>&payload=<urlencoded json>` → 真 SSE，逐帧转发；
  正常结束发 `event: end`，失败发 `event: error`

只在本机可达（浏览器与本机 Host 通信，对端密钥不出 Host）：

- `/remote-peers` RPC：`status`、`token/reset`、`peers/list|upsert|remove|ping`、`proxy`、`file/size(s)`、
  `open-local`、`local/copy`、`download/status|save|cancel`、`diag`
- `POST /api/remote-peers/upload?id=<peer>&sessionId=<id>[&name=<名字>][&mediaType=<类型>]` →
  请求体原样流给节点自己的 `/api/session/uploadFileBinary`，回那条路由的 `{ ok, value: { receiptId, image | file } }`
- `GET|HEAD /api/remote-peers/file?id=<peer>&path=<绝对路径>[&v=<版本>][&download=1]`
- `GET /api/remote-peers/export|markdown|stream|call|diag|vendor|office|present-open|changes`

## 已知边界

- **只打通局域网。** 目前没有 NAT 穿透或中继，两台机器必须能直接互相访问（同网段，或能维持三层可达的 VPN）。
- **侧栏工作区是「借」来的。** `sidebar.workspaces` 是宿主自己的单槽，本插件只在端页时注册一条
  更高优先级的占位，把这一块换成对端的会话树，离开端页就撤销、原生工作区自动回来。所以这一块只在
  端页内是远端树；宿主的「新建工作区」在端页内不出现，「视图选项」换成端上的三项（分组方式、排序方式、
  归档筛选），设置记在本机、切端不丢。
- **节点入口是平铺的。** `sidebar.panellist` 没有父子层级，所以各端只能和「远程端」「本机端」并列
  排成三段，做不出文件夹式菜单。
- **只做预览，不做编辑。** 各格式对齐宿主渲染链（PDF 走 pdf.js，Office 走对端 `officeKit`）。
- **附件按字节流过去。** 选中的文件直接作为本机 `/api/remote-peers/upload` 的请求体发出，网关原样转给节点，
  不再做 base64 展开，与桌面端同一条路径；占用是每份文件一条在途请求，几百 MB 的大包仍建议走文件**下载**那条路。
- **没有「轨迹」tab。** 它需要事件级调用树，本插件不重建。
- **「显示文件位置」固定约 2 秒。** 资源管理器起窗本身就要这么久，按钮固定显示 2 秒「正在打开…」，不再轮询窗口。

## 开发

```powershell
npm install
npm test          # 先构建，再跑单测 + 自足冒烟（任一检查点失败即非零退出）
npm run build     # src/client.js → lib/client.js（预览库不进 bundle，留在 vendor/）
npm run probe     # 只跑面板的无头渲染冒烟
npm run audit     # src/client.js 的死声明 / 重复块检查
npm run pack      # 打发布包到 dist/（排除口径与 npm publish 相同）
```

`npm test` 分两层：

- `tests/*.test.mjs` —— `node:test` 单测，覆盖纯函数面：网关派生（`vipIndex` / `gatewayPortOf` / `forwardPortOf` / `gatewayTokenOf`，写死向量保证两端口径不漂）、资源白名单（`resolveVendorAsset`）、`src/conversation.js` 的会话语义（模型/权限选择、指标折叠、token 与缓存格式化）、打包排除清单。
- `probes/run-all.mjs` —— 自足冒烟组（不需要运行中的宿主、EasyTier 内核或对端）：渲染页、会话菜单、打开会话、连接方式、网关身份、asset 路由、首屏体积、字形执行、vendor 库装载、排队与停止。每个检查点打 `ok`/`FAIL`，任一失败整体非零退出。需要真机的（`probe-gateway-link`、`probe-live-gateway`、`probe-ssh-*`、`probe-peer-*`、`probe-stream`、`probe-open-cache` 等）仍按需手跑。

`npm pack` / `npm publish` 都会跑 `prepack`：先以 `--minify` 构建客户端，再把 ssh2 的可选原生件（`cpu-features` 及其 MSVC 构建目录）与它的 `test` / `examples` / 文档挪开，然后切 tarball；`postpack` 由 `scripts/holdout.mjs` 放回。少了这一步，npm 会递归把 `cpu-features` 一起打包，带上约 10 MB 的 `.pdb` / `.obj` 编译中间产物。

预览库不打进 bundle：`lib/client.js` 只有插件自身代码，`pdf.min.mjs`、`pdf.worker.min.mjs`、`xlsx.full.min.js` 放在 `vendor/` 里，首次打开 PDF 或表格预览时才由插件自己的 `/api/remote-peers/asset` 路由取回（pdf.js 的 worker 源码同样在运行时取，再转成 blob worker）。升级这两个 devDependency 时从 `node_modules/pdfjs-dist/build/pdf.min.mjs`、`node_modules/pdfjs-dist/build/pdf.worker.min.mjs`、`node_modules/xlsx/dist/xlsx.full.min.js` 复制过去即可；`probes/probe-assets.mjs` 会校验白名单里的每个资源都按盘上字节长度正常回出。

结构：`index.mjs` 是 Host 面（网关、路由、本机副本）；`src/client.js` 是 Client 面入口（面板 UI 的状态、RPC 与布局），样式令牌、图标字形、预览与语义助手分别拆在 `src/theme.js`、`src/icons.js`、`src/preview.js`、`src/conversation.js`；
`scripts/build.mjs` 打客户端产物；`probes/` 是冒烟脚本；`vendor/pdfjs`、`vendor/xlsx` 是预览要用的资源。
实现细节见 [`docs/internals.zh-CN.md`](docs/internals.zh-CN.md)。

## 许可证

MIT。打包进来的第三方代码保留各自许可证：pdf.js（`pdfjs-dist`）与 SheetJS（`xlsx`）为 Apache-2.0。
