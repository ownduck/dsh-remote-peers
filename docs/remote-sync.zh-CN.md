# 远端文件夹同步（Syncthing）

节点与本端之间保持常开的双向目录同步：两端各跑一个由插件准备的 Syncthing 实例，记录、配对、忽略列表都由插件管，用户只在面板里点开关、填路径。

## 为什么是 Syncthing

rclone 是「按需镜像」，跑一次算一次；用户要求「开着客户端就一直保持同步」，只有常驻守护进程能满足。rclone 的优势（本端单点驱动、对端零安装）换不来常驻监听，所以不采用。

## 口径（已定，实现按此）

1. **双向**。记录本身也双向镜像，两端看到同一条；冲突按 `updatedAt` 后写胜，uuid 由发起端生成。
2. **UI** 在「远程端」界面下新开「远程同步」区块：区块总开关 + 每条记录自己的开关（新建默认打开）。默认不启用，**两端都启用**才真同步。
3. **删除双向传播**；同步记录删除要二次确认，并把 folder 一起撤掉。
4. **不进回收站**：`versioning` 留空。冲突副本是 Syncthing 内建行为，保留，`maxConflicts: 5`。
5. 首同步两边都非空 → 警告 + 三选项：本端为准 / 对端为准 / 合并（默认合并）。两种单向覆盖要输入确认串二次确认，落在 `folder.type` 上：`local`→`sendonly`、`remote`→`receiveonly`、`merge`→`sendreceive`。
6. 二进制**首次启用时下载**，主路径是「本端下载校验后经 SFTP 推到对端」，对端无需外网。
7. 对端同样由插件初始化实例才能启用。
8. **端口固定派生**：同步口 `37200 + 本机当前渠道地址末段`；REST 只绑 `127.0.0.1` 临时空闲口；监听绑 EasyTier 网卡地址，不绑 `0.0.0.0`。
9. **本端客户端退出即停本端实例**（插件 dispose 时 `stopSyncDaemon`）；对端照旧。
10. 对端开了远端同步就自动接受，配置经 `/remote-peers/sync/records` 推过去。
11. `deviceId` 变化自动重建信任。
12. 同步口在 EasyTier 网内可见，靠 Syncthing 拒绝未信任设备兜底。
13. **整机绝对路径**，不区分工作区；硬挡盘根、`Windows`、`Program Files*`、`AppData`/`LOCALAPPDATA`、`ProgramData`。
14. 状态只在「远程同步」区块里看，不弹会话提醒。
15. 索引开销跟**文件数量**成正比：1GB 单个大文件几十 KB，十万级小文件才上百 MB。
16. 忽略列表：代码向默认模板，一行一条，可改、可重置；默认**不含** `.env`/`*.pem`/`*.key`，走 `/rest/db/ignores` 下发，不手改用户目录里的文件。
17. 同步对象是**目录**，递归同步其下全部内容（受忽略列表约束）。

## 实现位置（P1，Host 侧）

- `index.mjs` 的 `SYNC` 常量段：版本 `2.1.7`、平台资产名、四种 sha256、默认忽略、`syncRootDir`（`<stateDir>/syncthing`）。
- 下载与解压：`ensureSyncBinary()`（校验不过就删）＋ `ensureSyncConfig()`（无 `config.xml` 才 `generate`）。
- 实例：`startSyncDaemon()`（先接管/清理旧实例，再挑空闲口 spawn，`serve --no-browser --no-console --no-restart --no-upgrade --no-port-probing --gui-address=127.0.0.1:<port> --gui-apikey=<key>`）＋ `syncHarden()`（关发现/中继/上报，监听钉到渠道地址）＋ `stopSyncDaemon()`（REST shutdown 后按进程树杀）。
- REST 客户端：`syncApi()`；folder 落地：`ensureSyncDevice()` / `ensureSyncFolder()` / `pauseSyncFolder()`。
- 记录：`syncNormalizeRecord` / `syncRecordForPeer`（路径与「谁准」一起换边）/ `syncPushRecords` / `syncReceiveRecords`（后写胜 + 墓碑）。
- 状态聚合：`syncStatusOf()`；事件：`startSyncEvents()`（folder 状态、最近文件、错误）。
- 接口：`/remote-peers/hello` 带 `syncthing.{deviceId,syncPort}`；宿主 RPC `sync/status|enable|record/upsert|record/delete|probe`；对端 `POST /remote-peers/sync/records`、`POST /remote-peers/sync/probe`。

## 待做

- 双端真机联调（本端 + doubao）。

## 客户端（0.3.252 / 0.3.254）

「远程端」页面在「远程访问」卡片下面多了一张「远程同步」卡片：

- 标题旁是区块总开关（默认未开启）；开启才起本机实例，停用会先暂停所有 folder 再收实例。
- 一条「同步 N 条」标题行 + 按钮「添加同步」；表头为 节点 / 本机目录 / 对端目录 / 状态 / 每条记录的停用·忽略·删除。删除两端一起删，已同步的文件留在各自目录。
- 「添加同步」是弹窗：节点下拉显示「备注(机器名)」；「本机目录」走宿主系统的原生目录选择器，也可直接填绝对路径；「对端目录」是资源管理器样式的选择器（盘符条、可输入绝对路径回车跳转、可点的面包屑、点目录直接进入），走「访问」那套 SSH 通道。
- 对端的 SFTP 只有一档范围（按对端「远程访问」权限判，不给单个功能开特例）。同步要浏览整机，所以在打开对端目录前会先问一句，征得同意后给**对端内存**挂一段临时提权（默认 15 分钟）：不写 `access.json`、不改对端原来的权限档，关掉选择器即撤销。
- 新建记录两端开关默认关；添加成功后立刻问一句「现在开始同步吗」，默认高亮「启用」，只开本机这一端。
- 添加前先探两边第一层：两边都非空才弹口径确认（合并 / 本端为准 / 对端为准），默认合并；两种单向覆盖必须把对应的「覆盖对端」「覆盖本端」打全才能点开始。
- 忽略列表按记录可改（一行一条），可一键重置回插件默认；保存后经 REST 下发。
