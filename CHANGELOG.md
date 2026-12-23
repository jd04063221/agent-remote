# 更新日志（Changelog）

本项目所有重要变更均记录于此文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本（Semantic Versioning）](https://semver.org/lang/zh-CN/)。

## [0.1.6] - 2026-12-23

### 新增（Added）
- **完整 Hive 多 Agent 协作群模式（对标 `dsh-Go`）**：
  - `@agent-remote/hive`：新增 append-only `Feed`（`k`/`x` 压缩、`epoch`/`mark` 分叉校验、UTF-8 字节预算）、5 帧多跳节点 `HiveNode`（BFS 双向名片路由、崩溃安全 journal 去重、冲突节点退役、分级流控与多读者 `#ackCopy`）、双语主题席位命名与 `@mention` 解析（`names.ts`）、`AskTreeBudget`（20 次提问上限、跨机借出与环检测）和 `RoomRelayBudget`（默认 60 轮自动暂停）。
  - **跨语言 Go 对拍**：新增 `apps/remote-node/internal/hive/room.go` 与 `room_test.go`（零外部依赖，直接运行共享语料 `packages/hive/src/fixtures/room-conformance.json` 的全部 12 组一致性用例与随机排列不变性测试）；`probe` 能力位新增 `"hive": 1`。
  - **Hub 运行时与 API**：`HubStore` 新增 `hive_rooms` / `hive_room_records` 表与 30 天 TTL 清理；新增 `HiveRoomManager` 与 REST 接口（`/api/hive/rooms*`、`/api/hive/second-look`、`/api/hive/frames`）以及绑定调用方身份的 5 个 MCP 协作工具（`peers`、`send`、`wait`、`read`、`work`）。
  - **Web 工作台与 CLI**：Web 新增侧栏 FTS5 搜索、主机 `probe.protocolVersion` / `features` 标签、Hive 协作群建群弹窗、群席位栏（`seatMode` 热切、`@mention` 快捷插入、跳转底层会话）、群聊/交互式 `Ask` 卡片、时间回放滑块、任务看板与单线程「叫人看看」（Second Look）；CLI 新增 `ar search`、`ar hive list|show`、`ar doctor` 协议与能力位输出，以及 `ar chat` 的 `/search` 与 `/compact`。
  - **配置项**：`config.toml` 新增 `[hive]`、`[compaction]`、`[tool_plane]` 与 `hub.max_subagent_depth`（全部向后兼容、带默认值）。

### 修复与加固（Fixed & Security）
- **修复 `@agent-remote/hive` 房间折叠器算法缺陷**：将扁平 `base` 分组改为与 `dsh-Go` 一致的因果链 DFS `follow()` 叠加折叠（保留未重复字段、隔离 `on` 环与非法状态、非胜出分支 `done` 写入 `others`）；修复 `compareRecords` 全序比较、`nextLamport(records, node)`、早到 `answer` 绑定、`seat` 先占先得、`open` 首条标题冻结、`seat: null` 清空与 `report` 深拷贝。
- **加固 `tool-plane` 输出保留与 Spill 生命周期**：`LocalSpillStore` 强制按 `sessionId` 摘要隔离读取、支持 >512KB UTF-8 码点安全分段读取、修正取回提示仅使用 `read_spill`、`safeSegment` 改用线性字符扫描（消除 `js/polynomial-redos` 告警）、新增 `deleteSession` 与 `pruneStale`；`list_dir`/`glob`/`grep`/`run_command`（4MiB 捕获上限）全面接入 spill 与头尾保留；`read_spill` 送审目标改为 `spill:<basename>`；线程删除时自动清理 spill 目录。
- **修复 `subagent-orchestrator` 委派深度**：`call_remote_model` 补充 `canDelegate` 深度上限校验并传递 `depth`；`threads` 表新增 `depth` 列并在 `ensureRuntime` 接入 `resolveDepth`。
- **修复 `compaction` 码点安全与子代理结论保留**：`firstLine` 改为 Unicode 码点安全截断，`formatLocalHistoryContext` 接入配置预算并保留子代理首行结论。
- **修复 `transport` 协议版本检查**：`TailnetDirectClient.probe()` 校验 `probe.protocolVersion` 并导出 `hasNodeFeature` 辅助函数。
- **修复 FTS5 全文检索**：修复中英文混合词（如 `"重构auth"`）查询拆分不匹配索引的 bug；`deleteThread` 改为 `BEGIN IMMEDIATE` 事务保证主表与 FTS 同步；`/api/search` 新增 `threadId`、`kind`、`offset` 过滤分页；记录 FTS 异常日志而非静默吞错。

## [0.1.5-e] - 2026-12-01

### 安全修复（Security）
- **清零 GitHub Code Scanning 告警（`js/shell-command-constructed-from-input` ×4、`js/shell-command-injection-from-environment`、`js/redos`）**：
  - `LocalProcessChannel` 不再保留 `cmd.exe /c` 兜底，任何情况下都不经 shell 拼接命令行。Windows 上 npm/pnpm `.cmd` shim 解析到真实目标（Node 包 → `node <script>`；原生包 → 其打包的 `.exe`，新增支持）。
  - **行为变更**：既不是 npm/pnpm shim 的 `.cmd` / `.bat` 包装脚本会被明确拒绝（必须经 `cmd.exe` 重新解析参数，无法保证安全），报错提示改指向真实 `.exe` 或 Node 入口脚本；拒绝时不再遗留 `ar-local-sess-*` 临时目录。
  - ReDoS 回归测试中的灾难性正则改为运行时组装，不再作为静态正则字面量被扫描为仓库自身缺陷（测试仍用它验证 `grep` 预算终止）。

### 配置与文档（Config & Docs）
- 新增 `AGENTS.md`，记录发布顺序：只推送 `main`，待该提交上的 `CI` 与 `CodeQL` 全部成功且无 open 告警，再打 tag 发布。

### 测试与 CI（Tests & CI）
- `tool-plane` 沙箱路径测试改用与实现一致的 `fs.realpathSync.native` 做比较，修复 Windows CI 上 8.3 短路径（`RUNNER~1` 与 `runneradmin`）导致的 2 个用例失败。

## [0.1.5-d] - 2026-12-01

### 安全修复（Security）
- **修复 Windows 8.3 短名绕过 `.git` 保护（已复现漏洞）**：
  - `WorkspaceSandbox` 改用 `fs.realpathSync.native` 归一化路径，`GIT~1/hooks/pre-commit`、`.GIT` 大小写变体与符号链接统一解析为真实路径后再做保护区判断，`accept-edits` / `auto` / `workspace-full` 下均无法再写入 git 元数据。
- **修复桌面端无法启动 npm 安装的 Agent CLI（高优先级回归）**：
  - Electron 主进程内 `process.execPath` 指向桌面程序自身；运行 `.js` / `.cjs` / npm `.cmd` shim 时自动注入 `ELECTRON_RUN_AS_NODE=1`，避免启动第二个应用实例而不是 CLI。
- **修复非 npm `.cmd` / `.bat` 参数注入（已复现）**：
  - 兜底路径从 PowerShell 拼接改为 `cmd.exe /d /s /c` 配合 `windowsVerbatimArguments`，每个参数强制独立引号；`%`、换行与 NUL 无法在引号内中和，直接拒绝并提示改用真实可执行文件或 Node 入口脚本。
- **`grep` / `glob` 正则移入可终止 Worker 线程（已复现 ReDoS 阻塞）**：
  - 远端 Agent 提供的正则不再在 Hub 事件循环上求值；超出预算即终止 Worker 并返回 `search time budget reached` 提示，Hub 的其它线程、UI 推送与网络收发保持响应。预算可通过 `AGENT_REMOTE_SEARCH_BUDGET_MS` 调整（1s–60s）。
- **ACP 权限识别不再信任模型可控的 `title`（已复现绕过）**：
  - `session/request_permission` 仅信任 `serverName` / `toolName` / `name` 等结构化标识；`title` 只在 Agent 完全未提供结构化身份时按纯工具标识符匹配（含 Shell 元字符的文本一律视为不可信）；`execute` / `edit` / `delete` / `read` / `search` / `fetch` / `move` 等远程内置工具类型直接拒绝。
- **Hub 校验收紧**：
  - `Origin` 端口必须与本 Hub 实际绑定端口一致（`http://localhost` 不再被当作同源）；`Content-Type` 改为严格媒体类型解析（`text/plain; x=application/json` 不再放行）；会话 Cookie 按端口命名（`ar_session_<port>`），多个本地 Hub 不再互相顶掉登录。
- **远端节点 `pubkey` 模式 Host 绑定可强制执行**：
  - 新增 `--expected-hosts` / `AGENT_REMOTE_EXPECTED_HOSTS`；配置后签发 Host 与节点声明不一致的签名一律拒绝（未配置时启动日志明确提示 Host 绑定无法校验）。会话归属改用 Ed25519 公钥指纹（`KeyID`），不同密钥即使共享同一注释也不共享会话。
- **远端节点环境变量过滤与会话存活检测**：
  - 客户端 `spawn_session` 传入的 `LD_PRELOAD`、`DYLD_INSERT_LIBRARIES`、`NODE_OPTIONS`、`BASH_ENV`、`PATH`、`GIT_SSH_COMMAND` 等代码加载/执行劫持类变量一律丢弃；WebSocket 增加 30s Ping、90s 读超时与 16MiB 读上限，失联连接自动断开并交由失联会话回收器处理。

### 可靠性修复（Fixed）
- **多进程共享 SQLite 的线程归属**：
  - 线程表新增 `active_instance_id` / `active_heartbeat_at` 与 20s 心跳；Hub 启动时的崩溃复位只回收无存活归属的 `running` / `waiting_approval` 线程，桌面端与 `ar hub` 同时使用同一数据库时不再互相取消正在进行的轮次。
- **断线续传闭环**：
  - 已完成握手并持有会话的客户端在单次连接失败后不再被销毁，继续指数退避重连；环形缓冲溢出改由 `session_ready.replayDroppedFrames` 结构化上报，Hub 落为 `system_notice` 提示输出缺口；传输层用 zod 模式校验 `MuxFrame` 与 `session_ready`。
- **协议版本协商**：`hello_ack` 增加 `protocolVersion`；Hub 与节点版本不一致时在主机错误中给出明确提示。
- **模型切换失败可见**：`setModelAndEffort` 返回警告并在线程内以 `system_notice` 展示，不再静默沿用旧模型或旧思考档位。
- **本地 MCP 故障隔离**：单个服务器启动失败只影响自身，其余服务器继续挂载，失败进程即时回收并在线程内提示。
- **无痕模式如实标注**：`gemini` / `kiro` / `factory-droid` 在 UI 中以 `*` 徽标和线程内提示说明仅临时工作目录隔离；完整远端无痕仍为 `agy` / `opencode` / `claude` / `codex`。
- **CLI 健壮性**：`ar chat` 加载 `config.toml` 中的权限规则；`ar` 所有子命令补齐 `unhandledRejection` / `uncaughtException` 兜底日志。

### 配置与文档（Config & Docs）
- 移除未实现的 `expose_over_tailscale`、`task_presets` 配置项（旧配置中的未知键仍被忽略）；`ssh_args` 接入 SSH 通道并写入示例配置。
- 对齐 `SECURITY.md`、`docs/architecture.md`、`docs/usage.md`、`docs/tailscale-deploy.md`：补充 `--expected-hosts`、环境变量过滤、节点心跳与权限模式实际边界，移除未实现特性表述。

### 测试与 CI（Tests & CI）
- 新增回归测试：8.3 短名与 `.GIT` 变体、`.cmd` 参数注入、Electron 运行时、ACP 权限识别、`--expected-hosts` / 公钥指纹、环境变量过滤、线程归属与心跳、Hub Origin / Content-Type / Cookie、ReDoS 预算、重放缺口、协议版本。
- 无 Go 二进制时集成测试改为显式跳过（CI 设置 `AGENT_REMOTE_REQUIRE_GO_E2E=1` 时缺失即失败）；依赖真实 `agy` 账号的全链路 E2E 改为 `AGENT_REMOTE_LIVE_E2E=1` 显式开启。
- 修复 Windows 上两个 Go 测试：`tailscaled-whois` Unix socket 用例在 Windows 显式跳过；无痕隔离用例同步设置 `USERPROFILE` 以真正断言。

## [0.1.5-c] - 2026-11-30

### 安全加固（Security）
- **Go 远端节点服务端可执行文件白名单（收窄远端命令与路径注入面）**：
  - `agent-remote-node` 的 `spawn_session` 与 `catalog_req` 不再接受客户端传入任意可执行路径，改为服务端白名单校验：默认仅允许启动 7 个内置 Coding Agent CLI（`agy`、`opencode`、`claude`、`codex`、`gemini`、`kiro-cli`、`droid`）及其服务端解析路径，并新增 `--allowed-bins` / `AGENT_REMOTE_ALLOWED_BINS` 启动参数供管理员显式授权自定义可执行路径；非白名单命令（如 `/bin/sh`）直接拒绝并返回 `disallowed_command`。
  - 同步收紧 `ResolveBinary`（拦截 `..` 与控制字符并校验 `filepath.Rel` 边界）、`resolveWorkBaseDir`（仅使用常量 Snap 包映射）与 `mcpbridge` 响应头（强制 `Content-Type: application/json; charset=utf-8` + `X-Content-Type-Options: nosniff`），并修复 `pubkey.go` 公钥指纹命名与无符号整数字段比较。
- **Web 前端同源 API 路径段强编码（消除 `js/request-forgery` 告警）**：
  - `apps/web` 的 `api()` 辅助函数重构为严格分段模式 `api(segments, init)`，所有请求统一强制以 `/api/` 常量前缀拼装并对每个路径段执行 `encodeURIComponent`，杜绝动态 ID 或用户输入导致的前端请求路径穿越与伪造。
- **SSH 通道与本地 HTTP MCP 纵深加固**：
  - 修复 `packages/transport/src/ssh-channel.ts` 临时文件写入命令在双引号内使用单引号转义的问题，改为单引号包裹路径段防止 `$` / 反引号展开。
  - 修复 `packages/tool-plane/src/http-mcp-server.ts` 转发请求头构造潜在原型污染风险（改用 `Object.create(null)` 并显式过滤 `__proto__` / `constructor` / `prototype`）。

### 文档与测试（Docs & Tests）
- 补充 Go 远端节点非白名单命令拦截回归测试与跨机模拟 `--allowed-bins` 集成测试。
- 同步更新 `SECURITY.md` 与 `docs/tailscale-deploy.md` 中的服务端可执行文件白名单与 `--allowed-bins` 说明。

## [0.1.5-b] - 2026-11-30

### 安全加固（Security）
- **本地 Hub 全链路鉴权与 CSRF / DNS Rebinding 防护**：
  - Hub 每次启动自动生成 256-bit 随机令牌（支持 `AGENT_REMOTE_HUB_TOKEN` 覆盖），所有 `/api/*` 与 `/ws` 必须通过 `Authorization: Bearer` 或 `HttpOnly; SameSite=Strict` Cookie 鉴权；`GET /?token=<token>` 自动换取 Cookie 并 302 跳转至 `/`，`POST /api/auth/session` 支持解锁页手动登录。
  - 移除 `Access-Control-Allow-Origin: *`，拒绝预检 `OPTIONS`，严格校验 `Host`、`Origin` 以及写请求 `Content-Type: application/json`（阻断 `text/plain` 跨站 CSRF 与 DNS Rebinding）；WebSocket `/ws` 改为显式 `noServer` 升级校验并挂载 `error` 监听。
  - `ar ui` 打印带令牌的直达 URL 并在非回环绑定时输出安全警告；Electron 桌面端自动加载认证 URL、限制新窗口仅放行 `http(s)` 外链并禁止主窗口跳转至非本地 Hub 域名，Web 端在未认证时展示 Hub API Token 解锁界面；SQLite 数据目录与库文件在 POSIX 上强制收紧至 `0700` / `0600`。
  - 修复 Hub 静态资源服务（`webDistDir`）潜在目录穿越与符号链接逃逸问题：强制 `realpathSync` 目录边界校验、拒绝非法编码与空字节并添加 `X-Content-Type-Options: nosniff`。
- **CodeQL 安全与代码质量加固**：
  - 全面消除 `apps/web` Markdown 解析、`packages/tool-plane` 策略引擎、`packages/protocol` / `transport` / `drivers` 及 `scripts/extract-release-notes.mjs` 中的多项多项式级 ReDoS 正则回溯隐患，并修复 `worktree.ts` 分支名参数/路径边界与 `hub.ts` 冗余条件分支。
  - Go 远端节点补充 `snap` 目录名安全校验、`materializeFiles` `filepath.Rel` 二次边界验证、`probe` 路径控制字符拦截、`mcpbridge` 响应头白名单与 `nosniff`，并限制 HTTP 响应体读取上限与避免在 HTTP 鉴权错误中反射不可信请求头。
  - GitHub Actions CI 补充顶层最小权限 `permissions: contents: read`，Release 与 CI 工作流中所有 `${{ ... }}` 表达式全部迁移至 `env:` 环境变量并校验 Release Tag 格式以消除工作流脚本注入风险。
- **Go 远端节点（`agent-remote-node`）防跨源、会话归属隔离与防重放加固**：
  - `CheckOrigin` 不再恒为 `true`：默认拒绝带浏览器 `Origin` 头的跨站 WebSocket 连接（仅放行原生客户端或 `--allowed-origins` 白名单）。
  - 为每个远端会话记录创建者身份 `owner`，`session_stdin`、`session_kill`、`session_resume` 与 `mcp_rpc_res` 均强制校验会话归属。
  - `pubkey` 模式将时间偏斜收紧至 `±60s`、Nonce 去重窗口延长至 `300s`（消除重放空窗），并将 Ed25519 签名绑定至规范化 `Host` 防止跨主机中继；`tailscale-serve` 模式支持叠加 `--token` 二因子校验并在未设二因子时打印多用户主机提示。
- **权限模型、沙箱、子代理审批门禁与命令注入修复**：
  - 修复 `default` 模式下通过 `dispatch_subagent` 委派子代理绕过人工审批的漏洞：子代理严格继承父线程权限模式并通过父线程审批队列（审批卡展示所属线程、子代理名称及调用参数）。
  - 重写 `auto` 模式只读命令解析器，彻底禁止 Shell 拼接/替换元字符（`;`、`&&`、`||`、`$()`、反引号、重定向）以及 `git branch -D` / 新建分支参数；强化破坏性命令与敏感宿主路径拦截（拦截 `rm -fr /`、`rm -rf ~`、`(sudo ...)`、`~/.ssh`、`id_ed25519`、`/etc/shadow`）。
  - 修复 `WorkspaceSandbox` `.git` 路径校验大小写敏感问题（跨平台拦截 `.GIT/hooks/pre-commit`）；`grep` / `glob` 遵守 `read` deny 规则（不再泄露 `.env` 等禁读文件）；畸形 `deny` 规则改为 fail-closed 而不是静默忽略；联邦 MCP 审批卡展示参数摘要并按参数签名隔离“本会话允许”范围。
  - 修复 ACP `session/request_permission` 通过序列化 `toolCall` 导致模型可控参数欺骗本地 MCP 识别的问题，改为仅校验结构化工具标识字段；同步修正 ACP `initialize` 能力声明（`terminal: false`）、`fs/read_text_file` 返回纯文件原文（不带行号头），并为 `ar acp` 补齐向 Zed/JetBrains 转发原生 `session/request_permission` 审批与真实版本号透传。
  - 消除 Windows `LocalProcessChannel` 经 `cmd.exe` 拼接参数引发的命令注入（全平台 `shell: false`，直接解析 `.cjs`/`.js`/npm `.cmd` shim 交由 `node` 执行或通过环境变量传递给 PowerShell）；将 Claude 恢复历史移出 `--append-system-prompt` CLI 参数改为 stdin JSON 传递；SSH 通道禁止 `-` 开头目标并加 `--`，改由 stdin base64 bootstrap 传输脚本与 Token 避免 `ps` 泄露；`ar node deploy-script` 默认绑定 `127.0.0.1`、严格转义参数并为 `token` 模式自动生成 `0600` 权限 `node.env`；`ar exec` 默认遵循 `config.toml` 的 `default_mode` 与权限规则。

### 架构与可靠性修复（Fixed）
- **Hub 线程状态单一事实来源（SSOT）与事件存储优化**：
  - 消除闭包持有旧 `ThreadRecord` 整行覆盖数据库的问题：改为针对列原子更新（`updateThreadStatus` / `addThreadUsage` / `updateThreadRemoteSession`），多轮 Token 准确累加，不再在中途误播 `idle`，删除运行中线程不再复活或残留 `turn_cancelled`。
  - 修复 `listEvents` 只取最早 500 条的问题：改为取最近 500 条并按时间正序返回（支持 `limit` / `beforeId` 分页）；新增流式 `text_delta`/`thought_delta` 内存合并落盘以消除每 token 同步 SQLite 写阻塞；启动时自动将上次崩溃遗留的 `running`/`waiting_approval` 线程复位为 `idle`，并同步更新 `config.toml` 主机/Profile 变更。
- **断线续传闭环与并发阻塞修复**：
  - `TailnetDirectClient` 修复单次重连失败后停止重试的问题，改为指数退避持续重连 + 25s 周期心跳检测 + 按 `seq` 去重重放帧 + 缺失 `payload` 防崩溃校验。
  - Go 远端节点改为异步并发处理 `probe_req` / `catalog_req` / `quota_req` / `spawn_session` / `session_resume`（防慢探测堵死会话）、对 EventRing 重放与实时输出加锁并在环形缓冲溢出时显式告警、新增失联会话超时回收器（`--detached-session-ttl`，默认 `10m`）以及断线重连期 MCP 回调等待窗口。
- **本地工具、进程健壮性与 UI/Desktop 细节修复**：
  - 修复 `edit_file` 对替换文本 `$&`/`$$` 特殊序列误解析、CRLF 文件多行匹配失败、审批期间文件被外部修改后静默覆盖（新增 SHA-256 TOCTOU 冲突校验）。
  - 将 `grep` / `glob` 改为异步 `fs.promises` 分片让出事件循环并设正则长度与耗时预算；修复 Hub JSON 请求体与 `run_command` 按块解码 UTF-8 导致中文乱码的问题（改为 `Buffer.concat` 与 `StringDecoder`）。
  - 补齐 `http-mcp-server` 请求中途断开防护、`mcp-federation` 缺失本地二进制 `error` 监听、Codex 工具回调异常捕获、SSH 主机不误探本机模型目录、编辑/失败主机时清理关联 runtime、失败路径清理 MCP/临时目录资源、Electron 启动失败弹窗退出，以及全仓库统一未捕获异常兜底日志。
  - Web UI 在无痕模式选择 `gemini`/`kiro`/`factory-droid` 时给出明确边界提示，并渲染思考档位降级通知（`system_notice`）。

### 测试、CI/CD 与文档（Tests, CI & Docs）
- 补齐 Windows 跨平台测试兼容（`acp-cwd` `file://` URI、`tool-plane` Windows PowerShell 冷启动超时余量、Go/TS 直接运行 `.cjs` 测试脚本）并新增全套安全与一致性回归测试。
- CI（`.github/workflows/ci.yml`）扩展至 `ubuntu-latest`、`macos-latest`、`windows-latest` 三平台矩阵并运行 `typecheck`；Release（`.github/workflows/release.yml`）收紧最小权限、增加发版前测试门禁并锁定 `electron@45.5.0` 与 `electron-builder@26.18.0` 版本。
- 同步对齐全部文档（`README.md`、`SECURITY.md`、`docs/architecture.md`、`docs/usage.md`、`docs/tailscale-deploy.md`），移除未实现特性表述并明确实际安全边界。

## [0.1.5a] - 2026-11-28

> [!WARNING]
> **历史版本撤回说明（为什么取消此前的 `v0.1.1` – `v0.1.5` 全部已发布版本）**
>
> 近期社区多起关于第三方客户端读取订阅额度触发账号风控/封号的报道显示：提取消费级订阅 CLI 的本地 OAuth 凭据并由第三方客户端直连未公开的内部额度接口，属于极高风险行为（Google Antigravity 与 Anthropic Claude 均对此类第三方 OAuth 探测采取严格风控）。
>
> 经逐行安全审计确认：
> - 本项目此前对 **Antigravity (`agy`)** 从未读取 OAuth 凭据或直连未公开额度接口；
> - 但此前已发布的 `v0.1.1` – `v0.1.5` 版本中，Go 远端节点（`apps/remote-node/internal/quota`）包含**读取 Claude Code 本地 `~/.claude/.credentials.json` / macOS Keychain 凭据并直连 Anthropic 未公开端点 `https://api.anthropic.com/api/oauth/usage`** 的逻辑。
>
> 为彻底消除所有历史安装包与远端二进制带来的潜在账号风控风险，避免用户误下载旧版，我们**已主动取消并下架此前发布的全部历史版本（`v0.1.1`、`v0.1.2`、`v0.1.3`、`v0.1.4`、`v0.1.5`）**，统一以本安全加固版本 **`v0.1.5a`** 作为全新基线发布。强烈建议此前安装过任意旧版本的用户立即升级本地客户端与远端 `agent-remote-node` 至 `v0.1.5a`。

### 安全加固与清理（Security & Fixed）
- **彻底移除消费级订阅 OAuth 凭据提取与未公开额度接口探测**：
  - 删除 Go 远端节点中读取 `~/.claude/.credentials.json`、调用 macOS `security find-generic-password` 提取 Keychain 凭据以及请求 `https://api.anthropic.com/api/oauth/usage` 的全部代码；
  - 对 `antigravity` 与 `claude` 在 Hub 与 Web/桌面端彻底禁用远端 OAuth 额度探测（隐藏“刷新”按钮并本地直接拦截），确保零凭据读取、零非官方接口请求、零后台轮询，仅被动统计官方 CLI 正常对话事件返回的 Token 消耗与费用；
  - 仅保留对 **Codex 官方 `codex app-server` 原生 `account/rateLimits/read` RPC** 以及用户自带按量付费 API Key（`DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY`）官方余额接口的支持。
- **加固 Antigravity (`agy`) 无痕隔离与本机模型刷新**：
  - 无痕隔离模式下对 `antigravity-oauth-token` 与 `installation_id` 强制要求真实软链接（严禁复制为临时副本），防止 `agy` 刷新令牌时出现临时副本与主凭据分叉；
  - 本机直连模式下刷新 `agy` 模型清单优先调用官方 `agy models` 子命令，避免额外创建不必要的远端 ACP 会话。

### 完整核心能力（包含此前 `v0.1.5` 全部更新）
- **跨平台桌面端系统托盘 / 状态栏驻留与自定义图标**：Windows / macOS / Linux 点击关闭（`×` / `Alt+F4` / `Cmd+W`）默认隐藏至系统托盘/顶部状态栏，右键托盘菜单选择「退出 agent-remote」才完全退出；内置单实例防重开锁与多分辨率三端自定义应用/托盘图标。
- **彻底修复 Windows 退出残留进程与重开报错**：强制关闭 HTTP Keep-Alive 与 UI WebSocket 连接、清理 Windows 子进程树与管道、开启 SQLite `WAL` + `busy_timeout`，并加入退出看门狗与端口 `3775` 冲突自动恢复机制。
- **局域网 / OpenVPN / WireGuard 节点原生安全认证**：Go 远端节点新增 `--auth-mode pubkey`（Ed25519 公私钥防重放签名、`authorized_keys` 免重启热加载）与 `--auth-mode token --token`；GUI 支持一键生成 Ed25519 密钥对、导入现有 OpenSSH 私钥及一键生成 256 位 `ar_sk_` API 密钥，裸局域网/VPN `IP:端口` 自动补全为 `ws://.../v1/ws`。
- **真无痕零留痕隔离与非无痕无缝续接**：`agy` / `opencode` / 联邦子代理真无痕模式零远端对话留痕；非无痕优先 `session/resume` 跨重启续接同一会话并自动重绑 MCP 通道；强化多轮本地历史回放与 Quota-Saver 子代理委派引导。
- **6 档完整权限体系、完整 GFM Markdown 渲染与长任务零 600s 超时**：支持 `plan` → `default` → `accept-edits` → `auto` → `workspace-full` → `full-access`，内置 Windows 便携 `.zip` 与三端内置 `ar` / `agent-remote` CLI。

## [0.1.5] - 2026-11-27

### 新增（Added）
- **跨平台桌面端系统托盘 / 状态栏驻留与自定义图标**：
  - Windows / macOS / Linux 点击窗口关闭（`×` / `Alt+F4` / `Cmd+W`）默认隐藏进入系统托盘 / 顶部状态栏，本地 Hub 与远端任务持续后台运行；完全退出需右键点击托盘图标选择「退出 agent-remote」（macOS 同步支持标准 `Cmd+Q` 与原生全屏安全退出后再隐藏，极简无托盘桌面自动安全降级）。
  - 新增桌面单实例防重开锁（窗口在托盘隐藏时再次启动自动唤醒已有窗口，不再冲突端口 `3775`）。
  - 生成并内置全新跨平台应用与托盘图标资产（Windows 多分辨率 `.ico`、macOS `.icns` 及自适应明暗主题的 `Template` 菜单栏图标、Linux `.png`），托盘菜单自动按系统语言切换中/英文。
- **局域网 / OpenVPN / WireGuard 节点原生认证（Ed25519 公私钥 + 随机 API 密钥）**：
  - Go 远端节点新增 `--auth-mode pubkey`（读取 `~/.config/agent-remote/authorized_keys` 或 `--authorized-keys`，兼容标准 `ssh-ed25519` 与 `ed25519:` 格式，支持免重启热加载），每次建连现场以 `timestamp + nonce` 做 Ed25519 防重放签名，私钥不离本机，即使走局域网/VPN `ws://` 也无明文泄露风险。
  - 新增 `--auth-mode token --token` 友好别名（兼容 `dev-token`），Web / 桌面端添加主机弹窗支持**一键生成 Ed25519 密钥对**、导入已有 PKCS#8 / OpenSSH `~/.ssh/id_ed25519` 私钥、**随机生成 256 位 `ar_sk_` API 密钥**，并提供一键复制公钥与远端启动命令；裸局域网/VPN `IP:端口` 地址（如 `192.168.1.50:19420`）自动补全为 `ws://.../v1/ws`。

### 修复（Fixed）
- **真正零留痕的远端无痕模式（`ephemeralRemote`）与非无痕无缝会话续接**：
  - Go 远端节点与本地子进程通道按会话隔离 Antigravity（`--gemini-dir <workdir>/.ephem-gemini`）与 OpenCode（隔离 `XDG_DATA_HOME` 并兼容 Windows `%LOCALAPPDATA%` / `%APPDATA%` 登录态保护），会话结束立即销毁临时目录，确保真实 `conversations/` 目录零新增记录；所有联邦子代理默认启用无痕隔离。
  - 非无痕模式下优先通过 ACP `session/resume`（回退 `session/load`）精确恢复同一远端对话并自动重绑重启后的新 MCP 通道；会话意外断开时自动剔除僵尸 runtime，并增加 3.5s 取消宽限窗口，避免同一任务在远端碎裂为多段对话。
  - 统一多轮上下文回放（24K 字符窗口 + 子代理结果摘要）与强化 Quota-Saver 本地委派规则提示词，确保远端大脑跨重启记忆连贯且主动通过 `dispatch_subagent` 委派本地代码遍历任务。
- **彻底解决 Windows 退出后残留 Node/Electron 进程导致重开 GUI 报错的问题**：
  - `AgentRemoteHub.close()` 与 `LocalHttpMcpServer.close()` 主动调用 `ws.terminate()` 与 `closeAllConnections()` 瞬时释放 HTTP Keep-Alive 连接与端口 `3775`；修复端口被占时 `WebSocketServer` 二次抛出未捕获 `EADDRINUSE` 异常的问题。
  - 统一清理 Windows 本地/SSH/MCP 子进程管道并 `unref()` `taskkill` 与定时器，为 SQLite 启用 `WAL` + `busy_timeout`，在 Electron 退出阶段加入 `300ms` 零延迟 `unref` 看门狗兜底 `app.exit(0)`，并在端口 `3775` 被外部占用时自动重试并安全回退空闲端口。
- **深度审计边界修复与界面体验优化**：
  - 修复并发发送与取消 `graceTimer` 竞态、防止运行中误触 `Ctrl+Enter` 重复发消息；
  - 修复 Tailnet 客户端 `ManagedChannel.kill()` 通道表泄漏，并为 `handleMcpReq()` 补齐断线重连可靠回包（`sendReliable`）；
  - Web UI 将 `file://` 文件引用安全渲染为行内代码徽章，消息流仅在接近底部时自动滚底，不再打断向上翻阅历史。

## [0.1.4] - 2026-11-26

### 新增（Added）
- **Web / 桌面端完整 GFM Markdown 渲染**：新增零依赖、XSS 安全的纯 React Markdown 解析与渲染组件（`MarkdownContent`），专门兼容中文标点加粗（如 `类似**应该加重**这类`、`**“重要”**：`）与流式未闭合输出，支持标题、粗体/斜体/删除线、围栏代码块与一键复制、表格（含反引号内 `|` 联合类型与横向滚动）、任务列表与引用提示框，全面覆盖主模型回复、思考过程、子代理实时流与分屏对比面板。
- **6 档完整权限体系（新增“工作区完全权限”与“完全权限·无沙盒”）**：
  - `workspace-full`（**工作区完全权限**）：严格限定在当前工作区沙盒内（保护 `.git/hooks`），工作区内读写、删除、任意脚本/构建/测试命令及本地 MCP 全部免审批自动放行；
  - `full-access`（**完全权限·无沙盒**）：解除工作区目录沙盒限制，放行全机路径读写与全部命令（含 `sudo`）及本地 MCP（仅保留 `rm -rf /`、`mkfs`、`format`、fork bomb 极端毁灭操作兜底）；
  - 支持会话中途动态切换沙盒边界，非只读子代理（如 `implementer`）同步继承对应高权限档位。
- **Web / 桌面端版本号常驻显示**：在左侧栏 `agent-remote` 品牌下方及浏览器标签/桌面窗口标题实时展示当前版本号（自动从 Electron `app.getVersion()`、CLI 或 Hub 读取）。
- **自动化版本对比发布说明**：新增 `scripts/extract-release-notes.mjs` 并接入 Release 工作流，每次打 tag 自动在 GitHub Release 页面生成相对上一版本的中文改进说明、提交明细与完整代码对比链接。

### 变更（Changed）
- **Windows 便携版改为 `.zip` 压缩包**：将 Windows 便携版产物由单文件便携 `.exe` 改为 `agent-remote-0.1.4-windows-x64-portable.zip`（免启动二次解压、减少杀软误报，解压后可直接调用内置 `resources/bin/ar.cmd`）；NSIS 安装包仍为 `agent-remote-0.1.4-windows-x64-setup.exe`。
- **全端统一 6 档权限顺序与命名**：Web / 桌面端、`ar chat`、`ar exec`、`ar acp`、`config.toml` 与文档统一按权限由低到高排列：`plan` → `default` → `accept-edits` → `auto`（更名为“工作区安全自动”）→ `workspace-full` → `full-access`；`ar acp`（Zed / JetBrains）同步暴露 6 档模式列表并支持 `session/set_mode` 动态切换。

### 修复（Fixed）
- **修复长任务 / 长脚本超过 10 分钟触发 `ACP request "session/prompt" timed out after 600000ms` 报错，并打通全链路 5 处超时限制**：
  - 移除 ACP `session/prompt` 与 Codex `turn/start` 的 600s 墙钟上限（远端进程退出或点击“停止/强制停止”仍立即终止）；
  - Go 远端节点 MCP 桥接单次工具调用超时从 `10m` 放宽至 `2h`；
  - 本地 HTTP MCP Server 显式关闭 Node.js 默认 5 分钟 `requestTimeout`，消除本地 `opencode` / SSH 长工具调用 5 分钟被强断的隐患；
  - `run_command` 改为默认 5 分钟无输出空闲超时（只要脚本持续打印日志即自动续期，单次硬上限提升至 60 分钟；卡死无输出仍按时中止）；本地 MCP 联邦工具调用超时从 60s 提至 10 分钟。
- **修复 `v0.1.3` 下调用 MCP 或执行脚本仍弹窗要求手动确认的问题**：`workspace-full` 与 `full-access` 直接放行脚本、删除与全部 MCP 工具并跳过 `config.toml` 中的 `ask` 规则（仍保留显式 `deny` 规则）；ACP `session/request_permission` 补充识别 `toolCall.kind === "mcp"` 与 `local_mcp__`。

## [0.1.3] - 2026-11-25

### 新增（Added）
- **子代理实时流式进度与主工具状态**：新增 `subagent_status`、`subagent_stream`（实时思考链与文本输出流）、`subagent_tool` 以及主模型 `tool_activity` WebSocket 事件；工作台统一 Subagent 卡片支持实时查看运行状态、工具调用明细与流式输出。
- **可搜索、可滚动的模型选择器（`<ModelPicker />`）**：解决 OpenCode 等 230+ 模型列表在下拉框中无法滚动、难以查找的问题，支持关键字检索与按 Provider 分组浏览。
- **两段式任务与子代理取消（Stop / Force Stop）**：每次对话轮次使用独立 `AbortController`，点击停止会同步终止运行中的联邦子代理并拒绝挂起审批；若 1.2s 内远端未响应或再次点击“强制停止”，立即断开卡死会话并在下一轮基于本地 SQLite 历史无感续聊。
- **跨主机端到端模拟测试**：新增真实拉起 Go `agent-remote-node` 的集成测试（`apps/hub-server/src/cross-host-sim.test.ts`），覆盖“远端 `agy` 读本地项目 → 派发任务至本地 `opencode` → 实时流式回传 → 同线程中途动态切换路由”完整链路。

### 变更（Changed）
- **动态思考深度档位**：移除固定 5 档与虚构的 `max` 档位；Composer、Blueprint 编辑弹窗、Subagent 抽屉与后端统一按当前所选模型的真实 `supportedEfforts` 动态渲染与校验。
- **主主机优先的子代理路由**：移除默认蓝图中写死的 `deepseek/deepseek-4.1-flash`（并对既有 SQLite 数据库自动迁移）；未显式指定目标主机/模型时优先使用主模型所在主机与 Agent，显式指定时精准路由至目标主机。
- **远端 `agy` / `opencode` 的 `auto` 蓝图默认走联邦子代理**：确保默认未修改蓝图时主模型即可获得 `dispatch_subagent` 工具，且在会话中途修改蓝图或抽屉覆盖配置后，下一轮立即按最新配置生效。
- **版本统一升级**：CLI（`ar --version`）、Desktop preload 与 Go `agent-remote-node`（`/healthz`）版本号统一更新为 `0.1.3`。

### 修复（Fixed）
- 修复 `PolicyEngine` 在默认模式下将内部 `dispatch_subagent` / `call_remote_model` 拦截为审批请求导致委派阻塞的问题（子代理内部所有文件与命令工具仍独立受本地沙盒与策略审批保护）。
- 修复本地 `opencode` 子代理收不到角色系统提示词与本地工作区/MCP 指引的问题，派发时自动注入精简的 `[Subagent Role]` 与 `[Workspace Context]`。
- 修复 ACP 会话多项运行期兼容性问题：
  - `session/request_permission` 改为检索完整序列化 `toolCall`，避免漏判 `call_remote_model` 或非 `title` 字段中的 MCP 工具调用；
  - 对 `opencode` 关闭 `blockRemoteBuiltins`（其内置 FS/Shell 工具已由 `OPENCODE_CONFIG_CONTENT` 全部禁用）；
  - `setModelAndEffort` 增加 `session/set_model` 回退并将 `thought_level` 独立容错，兼容 OpenCode ACP 协议；
  - `fs/read_text_file` / `fs/write_text_file` 自动将远端 Linux 空工作目录或本地临时目录路径折算到本地项目相对路径，避免误报 `SandboxViolationError`。
- 修复本地 HTTP MCP Server 对 MCP `2025-03-26` Streamable-HTTP 规范的兼容性（`GET /mcp` 返回 `405`、`DELETE /mcp` 返回 `204`、无 `id` 的 `notifications/*` 返回 `202`）。
- 修复 `LocalProcessChannel` 缺失进程 `error` 事件监听导致本地未安装目标 CLI 时 Electron 崩溃的问题，补齐 Windows 含空格可执行文件路径引号转义，并在进程退出时自动清理 `ar-local-sess-*` 临时目录。
- 放宽 OpenCode `OPENCODE_CONFIG_CONTENT` 中的本地 MCP 权限匹配前缀，同时保持所有内置工具严格禁用。

## [0.1.2] - 2026-11-25

### 新增（Added）
- **桌面端安装包内置 `ar` / `agent-remote` CLI**：直接复用 Electron 内嵌 Node 运行时（`ELECTRON_RUN_AS_NODE=1`），Windows NSIS 安装包自动写入/卸载用户级 `PATH`，Linux `.deb` 包自动注册 `/usr/local/bin/ar` 与 `/usr/local/bin/agent-remote`，CI 同步加入三平台 CLI 冒烟测试。
- **Host / Profile / Thread 编辑与二次确认删除**：支持在 Web / 桌面端直接编辑或删除已添加的远端主机、Agent Profile 与历史会话线程。
- **多语言界面（i18n）**：内置简体中文（`zh-CN`）、繁体中文（`zh-TW`）、English（`en`）、日本語（`ja`），支持自动检测浏览器/系统语言与顶部一键切换。
- **Tailscale Tailnet 远端节点部署指南**：新增 `docs/tailscale-deploy.md`，涵盖 Linux / Snap / macOS / Windows 节点部署与 `tailscale serve --bg` 配置步骤。

### 修复（Fixed）
- 修复桌面端添加远端 Host 后一直停留在 `Connect` 状态的问题：自动将 `https://<host>` 规范化为 `wss://<host>/v1/ws`、增加 12 秒连接超时、透传 HTTP 401/404 错误响应详情、在修改或出错时清理过期客户端缓存，并将 Go 远端节点的 CLI 探测改为并发执行以缩短连接耗时。
- 修复 macOS Apple Silicon 打包跳过 ad-hoc 签名及 CI 冒烟测试在 `pipefail` 下因 `head` 触发 `SIGPIPE` 失败的问题。
- 升级 `zod` 至 `^4.6.6`、`vitest` 至 `^4.1.12` 并完成 v4 适配，消除全部依赖安全告警。

## [0.1.1] - 2026-11-25

### 新增（Added）
- **跨平台本地 × 远端全矩阵适配**：补齐 Windows PowerShell UTF-8 编码、`.cmd`/`.ps1` 启动与进程树清理、Linux Snap 共享工作目录与 SSH 工作目录兼容、macOS Keychain Claude 额度读取、`launchd`/`systemd` 一键部署脚本生成、全部 7 款 Agent 的 `ar acp` 桥接支持以及 Web 端默认工作目录填充。

### 修复（Fixed）
- 修复 Linux `.deb` 安装包的 `executableName` 与非 scoped 包名配置、区分 Windows 安装包与便携版产物命名，并为 `electron-builder` 显式传入 `--publish never`。

## [0.1.0] - 2026-11-25

### 新增（Added）
- **核心架构与 Go + TypeScript Monorepo**：建立“远端大脑 × 本地双手”分布式多 Agent 控制平面。
- **Go 远端轻节点（`apps/remote-node`）**：零依赖单文件二进制，支持 `tailscale-serve` / `tailscaled-whois` / `dev-token` 鉴权、单 WSS 连接多路复用、EventRing 断线续传、隔离空工作目录、零端口 MCP-over-WSS 桥接与 6 平台交叉编译。
- **7 大 Coding Agent 统一驱动**：接入 Antigravity (`agy`)、OpenCode (`opencode`)、Claude Code (`claude`)、Codex (`codex`)、Gemini CLI (`gemini`)、Kiro (`kiro-cli`)、Factory Droid (`droid`)。
- **本地工具平面与策略沙盒**：实现 `WorkspaceSandbox`、`PolicyEngine`、本地 HTTP MCP Server、本地 MCP 联邦以及 Git Worktree 分支隔离与 Diff 审阅。
- **动态模型目录、远端实时额度与 Quota-Saver 卸载**：实时探测模型与远端剩余额度（支持 Claude OAuth、Codex `account/rateLimits/read`、DeepSeek/OpenRouter 余额），支持 Track 1 原生子代理编译与 Track 2 跨机联邦委派。
- **多形态前端与共享 SQLite 历史**：提供 Web / Electron 三栏工作台（含分屏对比、审批卡片、Subagent 蓝图编辑）、交互式终端 `ar chat` / `ar threads`、标准 ACP 桥接 `ar acp`、无头执行 `ar exec` 与 `--ephemeral` 远端无痕模式。
- **零安装 SSH 兜底与配置管理**：支持 SSH / Tailscale SSH 免装节点接入、TOML 配置文件初始化（`ar init`）以及 GitHub Actions CI 与多平台 Release 自动发版流水线。

[0.1.6]: https://github.com/jd04063221/agent-remote/compare/v0.1.5-e...v0.1.6
[0.1.5-e]: https://github.com/jd04063221/agent-remote/compare/v0.1.5-d...v0.1.5-e
[0.1.5-d]: https://github.com/jd04063221/agent-remote/compare/v0.1.5-c...v0.1.5-d
[0.1.5-c]: https://github.com/jd04063221/agent-remote/compare/v0.1.5-b...v0.1.5-c
[0.1.5-b]: https://github.com/jd04063221/agent-remote/compare/v0.1.5a...v0.1.5-b
[0.1.5]: https://github.com/jd04063221/agent-remote/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/jd04063221/agent-remote/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/jd04063221/agent-remote/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/jd04063221/agent-remote/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/jd04063221/agent-remote/compare/e3f2da6...v0.1.1
[0.1.0]: https://github.com/jd04063221/agent-remote/commits/e3f2da6
