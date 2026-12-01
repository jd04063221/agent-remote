# 安全策略

## 报告漏洞

请不要在公开 issue 中报告安全问题，改用 GitHub 的私有漏洞报告：

- 仓库页面 → **Security** → **Report a vulnerability**
- 直达：https://github.com/jd04063221/agent-remote/security/advisories/new

## 范围

本仓库为公开项目，以下情况一律按安全问题处理：

- 提交历史或发布物中出现 token、私钥、口令等凭据
- 自动化流程把本机敏感文件（`.env`、SSH 私钥、`*.db` 等）带入版本库
- 本地 Hub 鉴权、Host/Origin 校验或 CSRF/DNS Rebinding 防线被绕过
- 远端节点鉴权（Tailscale Serve / WhoIs / Ed25519 PubKey / Token / SSH）、Origin 限制或会话归属隔离被绕过
- 本地权限模型、路径沙箱（含 `.git` 保护与 `grep` 禁读规则）、子代理审批门禁或 CLI/Shell 参数边界存在绕过或命令注入

## 安全模型与已知边界

- **本地 Hub**：每次启动生成 256-bit 随机令牌（支持 `AGENT_REMOTE_HUB_TOKEN` 覆盖），所有 `/api/*` 与 `/ws` 必须通过 `Authorization: Bearer` 或 `HttpOnly; SameSite=Strict` Cookie 鉴权，并强制校验 `Host`、`Origin` 与 `Content-Type: application/json`。
- **远端节点 (`agent-remote-node`)**：默认拒绝带浏览器 `Origin` 头的跨站 WebSocket 握手；会话按调用身份隔离；服务端内置可执行文件白名单，仅允许启动 7 个已知 Agent CLI（`agy`、`opencode`、`claude`、`codex`、`gemini`、`kiro-cli`、`droid`）或节点启动参数 `--allowed-bins` / `AGENT_REMOTE_ALLOWED_BINS` 显式授权的路径；Ed25519 `pubkey` 签名绑定 `METHOD + HOST + PATH + timestamp(±60s) + nonce(300s)`。在多用户远端主机上若使用 `tailscale-serve`，建议同时配置 `--token` 或改用 `--auth-mode pubkey`。
- **远端节点 `pubkey` 模式的 Host 绑定**：Ed25519 签名覆盖 `METHOD + HOST + PATH + timestamp + nonce`，但 `Host` 头由客户端提供；只有在节点启动参数中显式配置 `--expected-hosts` / `AGENT_REMOTE_EXPECTED_HOSTS` 后，该绑定才会被强制校验（未配置时节点会在启动日志中给出提示）。
- **远端节点环境变量**：客户端 `spawn_session` 传入的环境变量会被过滤，`LD_PRELOAD`、`DYLD_INSERT_LIBRARIES`、`NODE_OPTIONS`、`BASH_ENV`、`PATH`、`GIT_SSH_COMMAND` 等可注入代码或改写执行路径的变量一律丢弃。- **本地工具边界**：文件工具（`read_file` / `write_file` / `edit_file` / `delete_file` / `list_dir` / `glob` / `grep`）受 `WorkspaceSandbox` 与 `PolicyEngine` 约束（含审批期 TOCTOU 哈希校验与 `read` deny 过滤）；`run_command` 在本机宿主 Shell 中运行而非 OS 容器/虚拟机沙箱，因此 `workspace-full` 的命令守卫仅作为纵深防御，高安全需求场景请使用 `default` 或 `auto` 审批模式。

## 响应

个人维护，通常 7 天内回复。确认后会尽快修复，并在 Security Advisory 中披露。
