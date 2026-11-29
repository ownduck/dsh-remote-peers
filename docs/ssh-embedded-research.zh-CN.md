# 在 dsh-remote-peers 内嵌 SSH 启动与互联：可行性、架构与测试清单

> 目标场景：VertaxWork 里的纯插件 `dsh-remote-peers`，已有两条建联通道（局域网直连、EasyTier 跨域网关）。
> 现在要再叠一条 **命令行通道**：Windows 节点既作为 SSH 服务端，也能作为客户端反向访问 macOS / Linux 节点；
> 界面仍挂在「远程端」视图里。本文只做方案与工程化评估，不含实现代码。

---

## 0. 结论摘要

| 问题 | 结论 |
| --- | --- |
| 主路径 | **Windows 系统自带 OpenSSH Server**（FoD 能力 `OpenSSH.Server~~~~0.0.1.0`），一次提权安装，服务常驻、随系统自启 |
| 客户端能否自动触发 | **能，但必须过一次管理员授权**。非提权进程无法安装 capability、写 `%ProgramData%\ssh`、改服务、加防火墙规则。用「提权辅助进程 + 结构化结果回传」把 UAC 收敛成一次性 |
| 回退顺序 | 系统 capability → Win32-OpenSSH MSI/zip（离线、版本过旧、FoD 被策略禁用时）→ 插件自带纯 Node SSH 服务端（零提权，仅临时/开发用） |
| macOS/Linux 兼容 | **系统自带 `ssh` / `scp` / `sftp` 直接可用**。算法（curve25519、ed25519、rsa-sha2-256/512、aes-gcm）在 Windows 8.6+ 与 macOS/Linux 现代客户端之间互通；不需要装任何客户端软件 |
| 端口转发 / SFTP | 原生 sshd 均支持（SFTP 走 `Subsystem sftp sftp-server.exe`；`ChrootDirectory` 自 7.7 起仅对 SFTP 生效） |
| Mosh | **Windows 做服务端不可行**（无原生 `mosh-server`，Cygwin/WSL 才有）。不要把它写进产品承诺；断线续连改用 SSH keepalive + 会话内 tmux/重连封装 |
| 长期生产可用 | 系统 in-box OpenSSH（微软随 Windows Update 维护）；Win32-OpenSSH 需自管补丁节奏；内嵌第三方服务端仅在你自建服务/签名/生命周期时才算生产 |
| 最大风险 | 提权与策略阻力、FoD 离线失败、**已有 sshd 配置被覆盖**、管理员 `administrators_authorized_keys` 的 ACL 静默失效、上游 Windows 移植版发布滞后 |

---

## 1. 场景约束（决定方案形状）

- 插件是 **Host（Node，`index.mjs`）+ Client（`src/client.js`）** 两段式；Host 跑在用户桌面会话里，**没有管理员令牌**。
- 已有两类通道都只提供「插件自己的 RPC」（LAN token / 网关连接码），**都不提供通用 TCP 端口透传**；这决定了 SSH 端点是「对端真实 IP」或「EasyTier 虚拟 IP」上的真实端口，而不是隧道里的假端口。
- 用户明确要求：不改 DSH 主体源码、纯 Node 栈、不用 Python、界面像素级对齐原生、改完热更新。
- 「远程端界面」已存在 peer 视图与管理页，SSH 的入口（开关、状态、终端、密钥指纹）应挂在同一处。

由此得到三条硬约束：

1. **服务端必须系统级**（否则对端只能用插件自己的客户端连，失去「命令行通用访问」的意义）；
2. **提权只能一次**，之后所有配置动作都要能免提权校验或在同一次提权里一次做完；
3. **SSH 只承载字节流**，信任引导、端点发现、状态同步全部复用已有 RPC —— 不要在 SSH 上再叠一层自定义鉴权。

---

## 2. Windows 原生 OpenSSH Server 工程化评估

### 2.1 版本与来源矩阵

| 来源 | 位置 | 版本节奏 | 适用判断 |
| --- | --- | --- | --- |
| **in-box FoD**（系统自带） | `C:\Windows\System32\OpenSSH` | 跟随 Windows Update / 系统版本，通常落后（安装介质里可见 7.7p1、8.1p1 一类） | **首选**。微软支持、随系统补丁走 |
| **Win32-OpenSSH**（GitHub `PowerShell/openssh-portable`） | `C:\Program Files\OpenSSH` | 独立发布：9.4.0.0(2023-10) → 9.5.0.0 → 9.8.0.0/9.8.1.0(2024-10) → 9.8.2.0/9.8.3.0(2025-04)；此后未见新版本 | 需要新算法/新修复、或 FoD 不可用时用；**必须自管升级** |
| 系统版本差异 | Windows 10 1809+ / Server 2019+ 为可选功能；**Server 2025 默认已安装但默认未启用** | — | 检测要按「已安装/未安装 × 已启用/未启用」四态，不要只判断服务是否存在 |

要点：

- 微软文档明确：in-box 版本由 Windows Update 维护、稳定但只在系统更新时升级；GitHub 版功能最新但要手工升级。二者**目录不同、可共存**，检测时必须同时看两处。
- Win32-OpenSSH 最新记录停在 9.8.3.0（2025-04），上游 OpenSSH 已到 10.x。这意味着**「用 GitHub 版」等于自担补丁滞后**：需要固定版本 + SHA256 + 定期巡检，而不是「装上就忘」。

### 2.2 安装与启用机制：能否被客户端自动化

| 手段 | 命令（提权） | 联网要求 | 备注 |
| --- | --- | --- | --- |
| 能力查询 | `Get-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0` | 无 | `State` = `Present` / `NotPresent` / `Installed` |
| FoD 在线安装 | `Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0` | **需要 Windows Update / FoD 源** | 离线环境会报 `0x8024402C`、`0x80072EE2` 一类 |
| FoD 离线安装 | `dism /online /add-capability /capabilityname:OpenSSH.Server~~~~0.0.1.0 /source:<挂载盘>` | 无 | 需要与系统版本/架构匹配的 FoD ISO 或 CAB |
| Win32-OpenSSH MSI | `msiexec /i OpenSSH-Win64.msi /quiet` | 需下载一次 | 装到 `C:\Program Files\OpenSSH`，自带 `install-sshd.ps1` 等价逻辑 |
| Win32-OpenSSH zip | 解压到 `C:\Program Files\OpenSSH` → `powershell -ExecutionPolicy Bypass -File .\install-sshd.ps1` | 需下载一次 | 便于离线分发与版本固定（推荐这条做「自带安装包」） |
| 启用服务 | `Start-Service sshd`；`Set-Service -Name sshd -StartupType Automatic` | 无 | 安装 FoD **不会**自动启动，必须显式启动 |

工程结论：

- **能力检测必须四态**：`Present+已启用`、`Present+未启用`、`NotPresent`、`NotPresent+已有 GitHub 版`（通过 `C:\Program Files\OpenSSH\sshd.exe` 与注册表/服务 `sshd` 的 `ImagePath` 判断实际运行的是哪一份）。
- **不要假设端口是 22**：可能已有别的 sshd/产品占用，或用户改过。安装后从 `sshd_config` 的 `Port` 与 `Get-NetTCPConnection -State Listen` 的 `OwningProcess=sshd` 反查真实端口。
- **不要把「安装成功」当成「可连」**：FoD 装完服务默认 `Manual`/未启动，防火墙规则虽然会自动创建（`OpenSSH-Server-In-TCP`），但**只在 22 端口、且可能被组策略或第三方防火墙覆盖**。

### 2.3 服务、自启与恢复

```powershell
# 提权
Get-Service sshd | Select-Object Status, StartType
Set-Service -Name sshd -StartupType Automatic
Start-Service sshd
# 崩溃自愈（可选，但建议）
sc.exe failure sshd reset= 86400 actions= restart/5000/restart/5000/restart/5000
```

- 服务以 `LocalSystem` 运行；用户会话按登录用户令牌派生，**不改桌面、不弹 UAC**。
- `sshd_config` 只在服务启动时读取：**任何配置改动都要 `Restart-Service sshd`**，且会断开一切现有会话 —— 幂等流程里要判断「改了什么」，尽量一次重启。

### 2.4 主机密钥与权限修复

| 项 | 事实 | 自动化做法 |
| --- | --- | --- |
| 主机密钥 | 首次启动时 sshd 生成/使用 `%ProgramData%\ssh\ssh_host_*_key`；缺失会自建 | 安装后校验四类密钥存在且 ACL 仅 SYSTEM/Administrators；缺失则 `ssh-keygen -A`（用安装目录里的 `ssh-keygen.exe`） |
| 普通用户公钥 | `%USERPROFILE%\.ssh\authorized_keys` | 写入时保持「仅该用户 + SYSTEM」 |
| **管理员公钥** | 属于 Administrators 组的用户改用 `%ProgramData%\ssh\administrators_authorized_keys` | 必须 `icacls ... /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F"`；**ACL 不对时鉴权静默失败**，日志只报 `Failed publickey` |
| 配置校验 | `sshd -t` 语法检查、`sshd -T` 打印生效配置 | 每次改配置后先 `-t`，失败立即回滚备份 |

> 这条是踩坑率最高的：管理员账号把公钥写进 `~/.ssh/authorized_keys` 会**完全不生效**，而现象只是「连不上」。

### 2.5 端口、监听与防火墙

```powershell
# 只在规则不存在时创建；并限定来源网段（LAN + EasyTier 虚拟网段）
New-NetFirewallRule -Name 'dsh-remote-peers-ssh' -DisplayName 'dsh-remote-peers SSH' `
  -Enabled True -Direction Inbound -Protocol TCP -Action Allow `
  -LocalPort <port> -RemoteAddress '192.168.0.0/16','10.126.126.0/24'
```

- 默认 ListenAddress 为全接口。**优先「全接口监听 + 防火墙按网段收敛」**，不要写死 `ListenAddress 192.168.x.x`（换网即失效）。
- 若 22 已被占用：**不要抢 22**。改成插件专用端口（例如 `4022`），并在 `sshd_config` 里加受管块；端口要同步到 RPC 广播，客户端按对端上报的端口连接。
- 企业环境可能由 GPO/第三方 EDR 统一管理防火墙：创建规则可能被拒绝或被我方策略覆盖 → 必须能读出「规则存在但未生效」并给出可操作提示，而不是只报「连接超时」。

### 2.6 幂等执行模型（核心）

把每个动作拆成 **detect → act → verify** 三段，全部可重复执行、无副作用：

| 步骤 | detect | act | verify |
| --- | --- | --- | --- |
| 1 能力 | `Get-WindowsCapability` 状态 + `sshd.exe` 实际路径/版本 | FoD 安装 / MSI / zip | 再次查询 + `sshd.exe -V` |
| 2 服务 | `Get-Service sshd` 状态与启动类型 | `Set-Service Automatic` + `Start-Service` | `Status=Running` 且 `StartType=Automatic` |
| 3 配置 | 读 `sshd_config`（含受管块标记） | 有差异才写受管块（先备份） | `sshd -t` 通过 |
| 4 主机密钥 | 四类 `ssh_host_*_key` + ACL | `ssh-keygen -A` / 修 ACL | 文件存在 + `icacls` 输出符合 |
| 5 授权密钥 | 目标文件里是否已有带注释的 key | 追加（去重）| 注释行存在 + ACL 正确 |
| 6 防火墙 | 规则是否存在、端口/来源是否匹配 | 创建/更新 | `Get-NetFirewallRule` 的 `Enabled`/`LocalPort`/`RemoteAddress` |
| 7 端口与可达 | `Get-NetTCPConnection` + 本机 `Test-NetConnection` | 重启服务（仅当配置变过） | 端口在听 + 回环自连成功 |

**受管块而非整文件覆盖**：在 `sshd_config` 末尾维护

```
# >>> dsh-remote-peers managed block >>>
Port 4022
PubkeyAuthentication yes
PasswordAuthentication no
AllowUsers <本机 DSH 用户>
Subsystem sftp sftp-server.exe
MaxAuthTries 3
LoginGraceTime 30
# <<< dsh-remote-peers managed block <<<
```

- 只删/改自己的标记块，绝不重写用户原有行；
- 已有 `Port` 行与本块冲突时**不静默覆盖**：要么沿用原端口（推荐，读原值上报），要么明确报「端口冲突，需人工确认」；
- 已有 `ForceCommand`/`Match`/`ChrootDirectory` 时禁止插入会改变语义的指令，走「适配模式」：只加密钥、只保证服务与防火墙。

### 2.7 提权模型对比（客户端怎么「自动」触发）

| 方案 | 交互成本 | 可持续性 | 风险 | 判断 |
| --- | --- | --- | --- | --- |
| `Start-Process -Verb RunAs` 拉起提权 PowerShell/助手 | 每次一个 UAC；可合并成「安装/修复」一次 | 好 | 只有一次就够；结果用临时 JSON 回传 | **推荐主路径** |
| 安装时创建「最高权限」计划任务，之后 `schtasks /run` | 首次一次 UAC | 很好，后续零提示 | 同账号可反复触发高权动作，须限定任务内容与 ACL | 推荐的**长期免打扰**形态 |
| 自建常驻 Windows 服务（自己的配置服务） | 一次安装 | 最好 | 要签名、要自管升级/卸载，成本最高 | 产品化阶段再上 |
| Win11 24H2 `sudo` | 仍会弹确认（默认模式） | 一般 | 版本门槛 + 策略风险 | 只做「检测到可用则加速」，不作依赖 |
| 全程不提权：内嵌纯 Node SSH 服务端 | 零 | 仅客户端在运行时可用 | 非系统服务、无 SFTP/系统集成、JS 加密实现 | **回退方案**，见 §3 |

结论：**「一次提权 + 之后只读校验」**。凡是能免提权读到的（服务状态、端口、`sshd -t` 之外的配置文本、防火墙规则）都在普通权限下做校验，只有真正写操作才进提权助手。

---

## 3. 第三方开源方案对比

| 方案 | 语言/形态 | 跨平台 | 可嵌入自有客户端 | 密码/公钥 | SFTP | 端口转发 | Mosh | 许可 | 维护活跃度 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Win32-OpenSSH** | C，完整 sshd/ssh | Windows | 作为**进程**嵌入（非库） | 是 / 是 | 是 | 是 | 否 | BSD 系 | 发布节奏慢（9.8.3，2025-04） | 生产可用，需自管补丁 |
| **系统 in-box OpenSSH** | 同上 | Windows | 进程 | 是 / 是 | 是 | 是 | 否 | BSD 系 | 随 Windows | **首选** |
| **Apache MINA SSHD** | Java 库 | 全平台（需 JVM） | 是（100% Java，server+client） | 是 / 是 | 是（`sshd-sftp`） | 是（RFC4254，默认关闭需显式配 `ForwardingFilter`） | 否 | Apache-2.0 | 活跃 | 合规好，但引入 JVM 与我们的纯 Node 栈冲突 |
| **russh** | Rust 库 | 全平台 | 是（server/client，含 SFTP 示例） | 是 / 是 | 是（示例级） | 是（`direct-tcpip` / `forward-tcpip`） | 否 | MIT/Apache 双 | 活跃（0.6x） | 若要做「自研服务端」首选；需 Rust 工具链与签名分发 |
| **gliderlabs/ssh** | Go 框架 | 全平台 | 是 | 是 / 是 | 需另配 `pkg/sftp` | 是（`direct-tcpip`） | 否 | MIT | 活跃 | 轻量自研服务端可选；功能面窄 |
| **libssh** | C 库 | 全平台 | 是 | 是 / 是 | 是 | 是 | 否 | LGPL-2.1 | 活跃 | 动态链接可用；静态链接有许可义务；Windows 构建链成本高 |
| **Dropbear** | C，POSIX | **无原生 Windows** | 否 | 是 / 是 | 有限 | 有 | 否 | MIT 系 | 活跃 | 只适合 Linux/macOS 节点 |
| **Cygwin OpenSSH** | POSIX 仿真 | Windows（Cygwin 环境） | 否（要整套 Cygwin） | 是 / 是 | 是 | 是 | 借助 Cygwin 勉强 | GPL 混合 | 一般 | 不推荐进产品 |
| **Bitvise SSH Server** | 闭源商用（个人免费） | Windows | 否 | 是 / 是 | 是 | 是 | 否 | 专有 | 商业维护 | 不作为开源依赖；仅作对照 |
| **PowerShell Remoting (WinRM)** | 系统组件 | Windows | — | Kerberos/NTLM/CredSSP | 无 | 无 | 否 | 系统 | — | 仅命令执行场景的替代，不满足 SFTP/转发 |

**Mosh 的硬事实**（决定产品文案）：

- mosh 官网：**没有原生 Windows 可执行文件**，Windows 上只能用 Chrome 版或 Cygwin；`mosh-server` 也不是 Windows 原生服务。
- 第三方 `mosh-platform` 明确写着：Windows 端只有客户端，`mosh-server.exe` 在 Windows 上只会打印「不支持」。
- Eternal Terminal 同理：Windows 只能跑在 WSL 里。
→ 结论：**Windows 节点不承诺 mosh**。需要「断线不丢」时，用 SSH `ServerAliveInterval` + 客户端自动重连 + 远端 tmux（若对端是 Linux/macOS）替代；跨 Windows↔Windows 则回到「插件自己的终端会话」更合适。

---

## 4. 跨平台兼容性验证要点

### 4.1 macOS / Linux 自带客户端 → Windows sshd

| 能力 | 预期 | 说明 / 注意 |
| --- | --- | --- |
| `ssh user@host` 密码登录 | 通 | Windows 本地账户口令；域账户走 GSSAPI（支持范围随 Windows 版本不同，旧版不具备，需实测） |
| 公钥登录 | 通 | 管理员走 `administrators_authorized_keys`，普通用户走 `~/.ssh/authorized_keys` |
| 算法协商 | 通 | ed25519 / ecdsa / rsa-sha2-256/512；现代客户端默认禁用 `ssh-rsa`(SHA-1)，Windows 8.x 起支持 rsa-sha2 |
| `scp`（OpenSSH 9+ 默认走 SFTP） | 通 | 依赖 `Subsystem sftp sftp-server.exe` 未被注释 |
| `sftp` | 通 | `ChrootDirectory` 仅 SFTP 生效（7.7+）；不做 chroot 时是全盘用户权限 |
| `ssh -L` / `-R` / `-D` | 通 | 服务端需 `AllowTcpForwarding yes`（默认 yes）；`GatewayPorts` 控制 `-R` 绑定 |
| `ssh -t` 交互 | 通但有差异 | ConPTY 下的 Ctrl+C、全屏 TUI、编码（UTF-8/GBK）需单独验收 |
| `ssh host cmd` 非交互 | 通 | 走默认 shell（`cmd.exe` 或 `DefaultShell`）；退出码语义与 Unix 不完全一致 |
| X11 / tun 隧道 | **不通** | Windows 端无 X11 forwarding，也没有可用的 tun 设备（`PermitTunnel` 实际不可用），不要承诺 |
| `sshfs` | 通 | 只要 SFTP 可用；性能一般 |
| mosh | **不通** | 见 §3 |

### 4.2 反向（Windows 作为客户端访问 macOS/Linux）

- Windows 10/11 自带 `ssh.exe`/`scp.exe`（可选功能 `OpenSSH.Client`），可直接连 macOS/Linux；
- 私钥放 `%USERPROFILE%\.ssh`，注意 ACL 与换行；
- Windows 的 `ssh-agent` 是可选服务（`Start-Service ssh-agent`），产品内不必依赖它 —— 插件自己保管密钥更可控。
- 若对端想用 mosh/ET：Windows 侧只能当客户端（且 mosh 仍无原生客户端），不建议纳入本期。

### 4.3 互操作最容易翻车的三处

1. **端口不是 22 却没告诉客户端** → 连接被拒，现象像「服务没起」；
2. **管理员密钥写错文件/ACL** → 密码能登、公钥不能，日志只有 `Failed publickey`；
3. **`Subsystem sftp` 被注释** → `scp` 在 OpenSSH 9+ 上直接失败（老 `scp -O` 才走 legacy 协议）。

---

## 5. 推荐架构

### 5.1 分层

```
┌──────────────────────────── VertaxWork 客户端（Web/Electron UI） ────────────────────────────┐
│ 远程端视图                                                                                  │
│  ┌───────────────┐   ┌──────────────────────────┐   ┌──────────────────────────────────┐    │
│  │ SSH 状态卡     │   │ 终端面板（xterm 风格）      │   │ 密钥/端口/网段 详情与「修复」入口   │    │
│  └───────┬───────┘   └────────────┬─────────────┘   └───────────────┬──────────────────┘    │
└──────────┼────────────────────────┼─────────────────────────────────┼───────────────────────┘
           │ 现有 RPC（LAN token / 网关）                                │
┌──────────▼────────────────────────▼─────────────────────────────────▼───────────────────────┐
│ 插件 Host（Node，index.mjs）                                                                │
│  ├─ ssh-service：状态机（detect/act/verify）、端口/密钥/防火墙、日志聚合、错误码映射          │
│  ├─ ssh-client：调用系统 ssh 或用纯 JS 客户端，把会话字节流经 RPC 转发给终端面板              │
│  ├─ ssh-elevate：一次性提权助手（生成脚本 → RunAs → 回读执行结果 JSON）                      │
│  └─ trust-bootstrap：用已有 RPC 交换公钥/端点/主机指纹（不做 TOFU）                          │
└──────────┬──────────────────────────────────────────────────────────────────────────────────┘
           │ 真实 TCP（LAN 192.168.x / EasyTier 10.126.126.x）
┌──────────▼──────────────────────────────────────────────────────────────────────────────────┐
│ Windows 节点                                                                                 │
│  系统 sshd（首选）  /  Win32-OpenSSH（回退）  /  插件内嵌 Node ssh 服务（最后回退）            │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 5.2 组件职责

| 组件 | 职责 | 不做 |
| --- | --- | --- |
| `ssh-service` | 四态检测、幂等安装/修复、端口与防火墙、配置受管块、`sshd -t` 校验、事件日志摘要 | 不直接改用户原有配置行 |
| `ssh-elevate` | 一次 UAC；脚本 + 参数 + 结果 JSON；幂等；可重入；失败回滚 | 不常驻、不做守护 |
| `trust-bootstrap` | 本端生成 ed25519 密钥对；经 RPC 把公钥交给对端；对端回传主机公钥指纹与端口 | 不在 SSH 上做二次鉴权 |
| `ssh-client` | 连接（优先系统 `ssh.exe`，缺省走纯 JS 客户端）、会话复用、keepalive、重连 | 不覆盖用户 `~/.ssh/config` |
| UI（远程端视图） | 开关、状态（未安装/未启用/就绪/端口冲突/策略阻止）、指纹、终端、诊断导出 | 不弹独立窗口、不重启客户端 |

### 5.3 信任引导（关键设计）

现有 RPC 已经互认（LAN token / 网关连接码），因此：

1. A 端生成密钥对（`ssh-ed25519`，注释带 peerId + 时间），把**公钥**经 RPC 发给 B；
2. B 端把公钥写入正确文件（管理员 → `administrators_authorized_keys`；否则 → 用户 `authorized_keys`），并修 ACL，回传「写入结果 + sshd 实际端口 + 主机公钥指纹 + sshd 版本」；
3. A 端把指纹写入自己的 `known_hosts`（**带 out-of-band 指纹校验，等价于跳过 TOFU**），首次连接即 `StrictHostKeyChecking=yes`；
4. 撤销 = 从对端删除带 peer 注释的 key 块 + 本地删 known_hosts 行。

好处：**没有密码、没有 TOFU 窗口、没有首次人工确认**，且与「两类通道」解耦 —— 通道只负责把公钥送达。

### 5.4 部署流程分层与失败回退

```
T0 检测
 ├─ 系统 sshd 可用且版本 >= 8.6 ────────────────→ 采用（记 in-box）
 ├─ GitHub 版可用 ─────────────────────────────→ 采用（记 win32，锁版本）
 ├─ 未安装
 │   ├─ 能联网 / FoD 源可用 → FoD 安装（一次提权）
 │   ├─ 离线但有 FoD 源 → DISM 离线安装
 │   └─ 都不行 → 自带 Win32-OpenSSH zip（校验 SHA256）→ install-sshd.ps1
 └─ 提权被拒 / 企业策略禁止 / 端口全被占
     └─ 内嵌 Node SSH 服务端（零提权，仅监听 LAN/EasyTier，临时形态）
```

回退判定要写死成状态机，不是「try/catch 一把梭」：

| 失败点 | 判定信号 | 回退动作 | 用户可见文案 |
| --- | --- | --- | --- |
| FoD 安装失败 | `Add-WindowsCapability` 抛 `0x8024402C/0x80072EE2` | 转 DISM 离线 → 转 Win32-OpenSSH | 「系统组件安装需要联网或离线源，正在改用自带安装包」 |
| 提权被取消 | RunAs 退出码 1223 / 无结果文件 | 停止写操作，保留只读状态 | 「已取消管理员授权，SSH 未启用」 |
| 端口冲突 | 目标端口已被非 sshd 进程监听 | 自动换端口（4022→4023…）并上报 | 「22 被占用，已改用 4022」 |
| 配置校验失败 | `sshd -t` 非 0 | 回滚备份、恢复服务 | 「配置未通过校验，已回滚」 |
| 防火墙被策略压制 | 规则存在但 `Enabled=False` 或被 GPO 覆盖 | 报告 + 导出诊断 | 「防火墙规则被系统策略覆盖，请检查组策略」 |
| 公钥登录失败 | 事件日志 `Failed publickey` 且文件/ACL 异常 | 自动修 ACL 后重试一次 | 「已修复授权文件权限，正在重试」 |

### 5.5 日志与错误回显

分三层，**统一错误码**，UI 只展示「人话 + 下一步」，细节进诊断包：

1. **步骤结果**（结构化 JSON）：`{step, ok, code, detail, durationMs}`，落在 `F:\data\var\dsh\remote-peers\ssh-state.json`（与现有 state 同目录、同幂等风格）；
2. **系统侧证据**：`sshd -t/-T` 输出、`Get-NetFirewallRule` 摘要、`Get-NetTCPConnection`、`OpenSSH/Operational` 事件日志最近 N 条、`sshd.exe -V`；
3. **UI**：状态卡（未安装/未启用/就绪/降级/受阻）+ 「一键修复」+「导出诊断」。

错误码建议（与现有 `remote-peers/*` 命名一致）：

```
ssh/not-supported        系统版本低于 1809 或缺少 FoD
ssh/fod-offline          能力安装需要联网/离线源
ssh/elevation-denied     提权被取消或拒绝
ssh/port-in-use          端口被其它进程占用
ssh/config-invalid       sshd -t 失败（附行号）
ssh/key-acl-invalid      授权文件 ACL 不符
ssh/firewall-blocked     规则被策略覆盖
ssh/service-not-running  服务未启动/启动失败
ssh/version-stale        in-box 版本过低且不允许升级
ssh/embedded-only        仅内嵌服务可用（降级）
```

### 5.6 安全加固基线（默认值即产品默认值）

- 只允许公钥；`PasswordAuthentication no`（如需应急密码登录，做成显式「临时开启 5 分钟」开关并记录审计）。
- `AllowUsers <当前 DSH 用户>`；`MaxAuthTries 3`；`LoginGraceTime 30`；`ClientAliveInterval 60`。
- 防火墙按网段收敛（LAN + EasyTier 虚拟网段），**不开 Any**。
- 主机密钥 pin 在本地 known_hosts；指纹变更即报「主机身份变化」并要求重新确认。
- 密钥文件 ACL：仅当前用户/SYSTEM 可读；私钥不落日志、不进诊断包。
- 会话审计：记录「谁、从哪个 peer、何时、执行了什么」（`sshd` 事件日志 + 插件自己的连接记录）。

---

## 6. 关键风险清单

| # | 风险 | 影响 | 概率 | 缓解 | 检测手段 |
| --- | --- | --- | --- | --- | --- |
| R1 | 管理员密钥文件 ACL 不合规 | 公钥登录全失败，且无明确报错 | 高 | 写入后立刻 `icacls` 校验 + 自检连接 | `Failed publickey` 日志 + ACL 断言 |
| R2 | 覆盖用户已有 `sshd_config` | 断掉既有运维通道 | 中高 | 只维护受管块 + 备份 + `sshd -t` + 回滚 | 配置 diff、服务重启前快照 |
| R3 | FoD 离线不可用 | 无法安装系统组件 | 中 | DISM 离线源 / 自带 Win32-OpenSSH | 错误码 `0x8024402C` 等 |
| R4 | 企业策略 / EDR 拦截 | 服务起不来、端口被挡 | 中 | 明确错误码 + 诊断包 + 提示找 IT | 防火墙规则状态、服务启动错误 |
| R5 | 上游移植版补丁滞后 | 长期安全债务 | 中 | 固定 SHA256、季度巡检、能升级到 in-box | 版本比对（`sshd -V` vs 上游） |
| R6 | 端口与其它 sshd 冲突 | 随机性连接失败 | 中 | 探测 + 自动换端口 + 上报 | `Get-NetTCPConnection` |
| R7 | 明文密码被启用 | 暴力破解 / 横向移动 | 中 | 默认关闭密码、仅临时开关 | 生效配置 `sshd -T` 断言 |
| R8 | ConPTY/编码差异 | TUI 花屏、Ctrl+C 行为异常 | 中 | 固定 UTF-8、终端能力探测、首屏自检 | 交互冒烟（vim/top/Ctrl+C） |
| R9 | 每次改动都要 UAC | 体验崩坏 | 高（若设计不当） | 一次提权 + 计划任务免打扰 | UAC 触发计数（应为安装期 1 次） |
| R10 | 会话断开即丢状态 | 长任务中断 | — | keepalive + 重连 + 远端 tmux（Unix 侧） | 断网演练 |
| R11 | 把 mosh 写进承诺 | 功能不可交付 | 高（若误承诺） | 明确「Windows 无 mosh」 | 文档/UI 文案评审 |
| R12 | 私钥/诊断包泄密 | 凭据外泄 | 低但严重 | 诊断包脱敏、私钥不出进程内存 | 诊断包内容扫描 |
| R13 | 内嵌 Node SSH 服务端被误当生产 | 安全/稳定性事故 | 中 | UI 明确「临时模式」+ 自动过期 | 状态卡标识 + 默认 24h 失效 |

---

## 7. 可验证测试清单

> 所有命令在目标 Windows 上执行；标 ★ 的需要管理员权限。通过标准写成「可观测结果」，便于自动化断言。

### 7.1 安装与幂等

| ID | 场景 | 步骤 | 预期 |
| --- | --- | --- | --- |
| T01 | Win10 1809/21H2 未安装 | 检测 → 安装 | `Get-WindowsCapability` 由 `NotPresent` 变 `Present/Installed`；服务存在 |
| T02 | Win11 22H2+ 预装未启用 | 只启用 | 不重装；`sshd` 由 `Stopped` 变 `Running`，`StartType=Automatic` |
| T03 | Server 2019/2022 未安装 | 检测 → 安装 | 与 T01 同；额外验证 `ChrootDirectory` 生效（SFTP） |
| T04 | Server 2025 默认已装未启用 | 启用 | 识别为「已安装」，只启动服务 |
| T05 | 无外网 + 无 FoD 源 | 安装 | 报 `ssh/fod-offline`，并提示离线 DISM 或自带包 |
| T06 | 离线 DISM 源 | `/source:<盘>` 安装 | 安装成功，`RestartNeeded=False` |
| T07 | Win32-OpenSSH zip 回退 | 解压 + `install-sshd.ps1` | `C:\Program Files\OpenSSH\sshd.exe` 存在且服务指向它 |
| T08 | 连续执行安装 3 次 | 幂等 | 无重复规则、无重复受管块、服务不重启（配置未变时） |
| T09 | 升级 in-box → GitHub 版 | 备份配置 → 升级 | 端口/密钥/授权文件保持，旧服务停、新服务起 |

### 7.2 提权与失败路径

| ID | 场景 | 步骤 | 预期 |
| --- | --- | --- | --- |
| T10 | 用户取消 UAC | 触发安装后点「否」 | 不产生半成品状态；UI 显示「已取消」；无残留服务/规则 |
| T11 | 提权后中途失败（模拟端口占用） | 安装 | 自动换端口成功；或回滚并保持原状（二选一，行为固定） |
| T12 | 计划任务免打扰形态 | 首次建任务 → 二次修改配置 | 第二次无 UAC，任务返回结构化结果 |
| T13 | 非管理员账号（标准用户） | 打开 SSH 开关 | 明确提示「需要管理员授权」，不静默失败 |

### 7.3 配置与安全

| ID | 场景 | 步骤 | 预期 |
| --- | --- | --- | --- |
| T14 | 已有 sshd_config 含用户自定义行 | 安装 | 原有行不变；仅新增受管块；`sshd -t` 通过 |
| T15 | 配置语法错误注入 | 改错一行 → 应用 | `ssh/config-invalid`，自动回滚，服务仍 Running |
| T16 | 管理员密钥 ACL 破坏 | `icacls` 加 Everyone 读 → 连接 | 检测到并自动修复；修复后登录成功 |
| T17 | 密钥去重 | 同一 peer 重复下发公钥 | `administrators_authorized_keys` 只有一条该注释 |
| T18 | 撤销后重连 | 删除 key → 连接 | 明确 permission denied，且 UI 状态变「未授权」 |
| T19 | 密码登录关闭 | `sshd -T` 断言 | `passwordauthentication no` |
| T20 | 主机指纹变更 | 替换 host key → 连接 | 客户端拒绝并告警「主机身份变化」 |

### 7.4 网络与防火墙

| ID | 场景 | 步骤 | 预期 |
| --- | --- | --- | --- |
| T21 | 22 被其它 sshd 占用 | 安装 | 选备用端口，规则同步，连接成功 |
| T22 | 防火墙规则缺失 | 删除规则 → 连接 | 连接超时；「修复」后恢复 |
| T23 | 规则被 GPO 覆盖 | 组策略禁用入站 | `ssh/firewall-blocked` + 诊断 |
| T24 | 仅 EasyTier 可达 | 关闭 LAN，走网关 | 经 `10.126.126.x` 连接成功 |
| T25 | 仅 LAN 可达 | 关闭网关 | 经 `192.168.x` 连接成功 |
| T26 | 网段收敛生效 | 从第三个网段发起 | 被防火墙拒绝（`RemoteAddress` 生效） |

### 7.5 跨平台互操作

| ID | 场景 | 客户端 | 预期 |
| --- | --- | --- | --- |
| T27 | 公钥登录 | macOS 14/15 自带 ssh | 一次成功，`ssh -v` 显示 ed25519 |
| T28 | 公钥登录 | Ubuntu 22.04/24.04 | 同上 |
| T29 | `scp` 上传/下载 | macOS（OpenSSH 9+，默认 SFTP） | 双向成功；无 `-O` 也成功 |
| T30 | `sftp` 列目录/上传 | Linux | 成功；`ChrootDirectory` 生效时不可越界 |
| T31 | `ssh -L` 本地转发 | macOS | 本地端口可访问远端服务 |
| T32 | `ssh -R` 反向转发 | Linux | 远端端口可回连（受 `GatewayPorts` 约束） |
| T33 | `ssh -D` SOCKS | macOS | 浏览器可经代理出网 |
| T34 | `ssh host "命令"` | Linux | 默认 shell 执行，退出码合理 |
| T35 | 交互 TUI | macOS（vim / top） | 渲染正常、Ctrl+C 行为可接受、UTF-8 中文正常 |
| T36 | 并发会话 | 两个客户端同时连 | 互不影响；资源占用可接受 |
| T37 | 断网重连 | 拔网 30s 后恢复 | keepalive 探活；重连成功（会话内状态按设计丢失或保留） |
| T38 | Windows → macOS/Linux | Windows 自带 `ssh.exe` | 公钥登录成功，`scp` 可用 |

### 7.6 生命周期

| ID | 场景 | 步骤 | 预期 |
| --- | --- | --- | --- |
| T39 | 重启系统 | 重启 | `sshd` 自动 Running；连接恢复 |
| T40 | 卸载/关闭开关 | 关闭 SSH | 只停服务/撤规则/保留密钥（可配「彻底清理」） |
| T41 | 插件升级 | 换新版本 | 状态文件兼容；无需二次提权 |
| T42 | 对端离线 | 停对端 sshd | UI 显示离线，且不阻塞其它功能 |

---

## 8. 哪些方案适合长期生产

| 结论 | 方案 | 理由 |
| --- | --- | --- |
| **长期生产（首选）** | 系统 in-box OpenSSH Server | 微软支持、随 Windows Update、无额外组件生命周期 |
| **长期生产（可接受）** | Win32-OpenSSH（固定版本 + SHA256 + 季度巡检） | 能力完整、离线可分装；代价是自管补丁 |
| **长期生产（仅当自建服务/签名时）** | russh / Apache MINA / libssh 自研服务端 | 生态与协议成熟，但你要负责签名、升级、漏洞响应 |
| **特定/临时** | 插件内嵌纯 JS SSH 服务端（`ssh2`） | 零提权、随客户端生命周期；不适合常驻与生产承诺 |
| **特定/临时** | Cygwin OpenSSH、WSL 内 sshd | 环境重、许可与维护复杂，仅应急 |
| **不建议** | 自研 tcp 转发替代 SSH、把 mosh 纳入承诺 | 失去「通用命令行访问」价值 / 功能不可交付 |

---

## 9. 与现有插件怎么接（不写代码，只定边界）

1. **不改 DSH 主体**：SSH 相关全部在 `index.mjs`（Host）与 `src/client.js`（UI）里，复用现有 `api.call`。
2. **状态落盘**沿用 `F:\data\var\dsh\remote-peers\` 风格：新增 `ssh-state.json`（每 peer 一条：状态、端口、指纹、版本、最后校验时间）。
3. **提权助手**：Host 生成一次性脚本 + 参数文件 + 结果文件路径，`Start-Process -Verb RunAs`；UI 只读结果，不解析 stdout 文本。
4. **终端面板**：Host 侧维持 SSH 会话（系统 `ssh.exe` 或纯 JS 客户端均可），把 stdout/stderr 以分块事件推给现有面板；窗口关闭即断，重连按需。
5. **开关粒度**：按 peer 独立（「为这台节点启用 SSH」），而不是全局；与「连接方式二选一」正交（LAN / 网关都能跑 SSH）。
6. **版本与热更新**：client 改动必须 bump `package.json`；Host 改动需重载一次 —— SSH 状态机在 Host，**升级时不要重启客户端**，用插件重载路径。

---

## 10. 参考

- 微软：OpenSSH for Windows 入门（安装/启动/防火墙规则） — https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse
- 微软：OpenSSH Server 配置（`sshd_config`、`administrators_authorized_keys` ACL、`ChrootDirectory`、`DefaultShell`、GSSAPI 范围） — https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_server_configuration
- 微软：FoD 离线安装（DISM `/source`） — https://learn.microsoft.com/en-us/troubleshoot/windows-server/system-management-components/cant-install-openssh-features
- 微软：in-box 与 GitHub 版差异、升级路径 — https://learn.microsoft.com/en-us/troubleshoot/windows-server/system-management-components/upgrade-in-box-openssh-to-latest-openssh-release
- Win32-OpenSSH 发布记录（9.8.3.0 / 2025-04 之后无新版本） — https://github.com/PowerShell/Win32-OpenSSH
- CVE-2024-6387（regreSSHion）：Windows 不受影响；影响 glibc 版 8.5p1–9.7p1 — https://blog.qualys.com/vulnerabilities-threat-research/2024/07/01/regresshion-remote-unauthenticated-code-execution-vulnerability-in-openssh-server
- Mosh 官方：Windows 无原生可执行文件 — https://mosh.org/
- mosh-platform：Windows 只有客户端，`mosh-server.exe` 不支持 Windows — https://lib.rs/crates/mosh-platform
- Eternal Terminal：Windows 仅 WSL — https://eternalterminal.dev/download/
- Apache MINA SSHD（纯 Java，SFTP/转发，转发放默认关闭） — https://mina.apache.org/sshd-project/
- russh（Rust，server/client、SFTP、端口转发） — https://crates.io/crates/russh
- Sudo for Windows（Win11 24H2+，默认仍弹确认） — https://learn.microsoft.com/en-us/windows/advanced-settings/sudo/
