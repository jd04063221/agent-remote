# AGENTS.md

## 发布流程（必须按此顺序）

**提交和 tag 绝不一起推送。** `.github/workflows/release.yml` 由 `v*` tag 触发，而且不会等待 `CI` 或 `CodeQL`：tag 一推上去就开始构建并发布。所以必须先让 `main` 上的提交通过全部检查，再打 tag。

1. 要发布的提交里已经包含版本号变更和 `CHANGELOG.md` 的新条目（发布说明会读取 `CHANGELOG.md` 中与 tag 对应的条目）。本地 `pnpm run build`、`pnpm run typecheck`、`pnpm run test` 通过。
2. 提交，并**只推送 `main`**：`git push origin main`。此时不要创建或推送 tag。
3. 等该提交上的 `CI` 和 `CodeQL` 全部跑完且成功（通常约 2 分钟）。`CI` 含 ubuntu / macOS / Windows 三个平台和 Go 节点，任何一个失败都不能发布：

   ```bash
   gh run list --commit <sha> --json databaseId,workflowName,status,conclusion
   gh run watch <databaseId> --exit-status
   ```

4. 两个工作流都完成之后，确认没有 open 的 code scanning 告警，结果必须是 `0`。必须先等 `CodeQL` 跑完再查：分析上传之前，新告警还不存在，这条查询也会返回 `0`。

   ```bash
   gh api "repos/{owner}/{repo}/code-scanning/alerts?state=open&ref=refs/heads/main" --jq length
   ```

5. 确认 `git rev-parse HEAD` 仍是刚才通过检查的那个提交，再打 tag 并推送：`git tag vX.Y.Z && git push origin vX.Y.Z`（tag 可带后缀，例如 `v0.1.5-d`）。
6. 等 `Release` 工作流完成，确认 GitHub Release 已发布、附件齐全。
7. 第 3 或第 4 步不通过时：先修复并重新推送 `main`，从第 3 步重来，不要打 tag。

## 跨语言一致性与工具链

- `packages/hive/src/fixtures/room-conformance.json` 由 TypeScript（`packages/hive/src/room.test.ts`）与 Go（`apps/remote-node/internal/hive/room_test.go`）共同消费。修改 `room.ts` / `room.go` 或新增记录类型时必须同步更新两侧实现与该语料。
- 修改 `apps/remote-node` 后，若本机未安装 Go，需明确告知用户交由 GitHub Actions CI（`go test -race -v ./...`）验证，并提醒重新构建 `apps/remote-node/bin/agent-remote-node`。
