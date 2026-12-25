# 快速上手

三条路径，按需选择：

| 路径 | 你要有 | 耗时 | 你会得到 |
| --- | --- | --- | --- |
| **A. 离线 5 分钟体验** | 只有 Node ≥ 22.5 | 5 分钟 | 在临时目录里跑通 install → 冷启四类沉淀 → 深查 → 手改回填 → Hook 轻推 → 卸载 |
| **B. 接入真实 Codex** | 已安装并登录 Codex CLI | 5–10 分钟 | 之后每次 Codex 会话自动带记忆 |
| **C. 日常掌控与排障** | — | — | 手改 Markdown、纠偏、停用、清空、卸载、排障表 |

**前置检查**：`node -v` ≥ `v22.5`（需要内置 `node:sqlite`；Node 22 会打印一条 ExperimentalWarning，可忽略或设 `NODE_NO_WARNINGS=1`）。

> npm 状态：v0.1.0 **尚未发布到 npm**（发布暂缓）。当前用源码构建或 `npm pack` 本地安装；发布后再用 `npm install -g smarter-memory`。

---

## 路径 A：离线 5 分钟体验（MockRunner，不发任何请求）

```bash
git clone https://github.com/Void615/smarter-memory.git
cd smarter-memory
npm install
npm run build
bash scripts/demo.sh
```

脚本在 `/tmp/sm-demo.XXXXXX` 里创建隔离的 `SMARTER_MEMORY_HOME` / `CODEX_HOME` / Socket，伪造一个最小 Codex 会话，**不碰你的 `~/.codex` 与 `~/.smarter-memory`**，结束自动清理（`KEEP=1 bash scripts/demo.sh` 保留现场）。

8 步与预期输出（节选；id 每次不同）：

| 步骤 | 做什么 | 你会看到 |
| --- | --- | --- |
| 1 | `install` | `Installed Smarter Memory hooks into …/codex/hooks.json`；写入 MCP 托管块与 Codex skill；提示 Codex 需信任一次 Hook |
| 2 | `doctor` | `[PASS] node_version / node_sqlite / hooks / mcp / skill / llm_mode`；`daemon`、`codex_login` 为 WARN 也正常 |
| 3 | `bootstrap --k 1` | `Sessions: selected=1 processed=1 skipped=0`；四类各 `extract(1 ops) → reconcile:skip → apply(1 ops)`，`created=1` |
| 4 | `list` | 4 条：约定 / 导航 / 避坑 / 动态 |
| 5 | `search "npm test 失败"` | `strategy=short_circuit results=1 … routed=pitfall`（不调 LLM，`tokens=0/0`） |
| 6 | 用 `sed` 改 `02-conventions.md` → `sync` | `{"human_edits":1,…}`；`list` 该条显示 `[protected:2]` |
| 7 | 模拟 `UserPromptSubmit` Hook | stdout 一行 `{"hookSpecificOutput":{…"<smarter-memory-hint>…"}}` |
| 8 | `show <id>`、`uninstall` | Revisions 2 条（bootstrap create + human_edit）；`hooks.json`/`config.toml` 被还原删除 |

> 演示会话很短（635 字符），所以 step 3 的 `reduction 0.0%` 属正常；真实长会话的压缩率 ≥70%（见 `npm test` 的 `unit-stage1` 用例）。

---

## 路径 B：接入真实 Codex

### B1 构建并暴露命令

```bash
cd smarter-memory
npm install && npm run build
npm link                        # 全局出现 smarter-memory 命令
smarter-memory version          # 期望输出 0.1.0
```

`npm link` 失败（如全局目录无权限）时，可用临时别名：

```bash
alias sm="node $(pwd)/dist/cli.js"
```

下文 `smarter-memory` 均可替换为 `sm`。

### B2 安装前先预览

```bash
smarter-memory install --dry-run
```

会打印将写入 `hooks.json` 的 5 个事件、`config.toml` 的托管块与 Codex skill 目标路径，不改文件。

### B3 正式安装

```bash
smarter-memory install
```

改动有三处（其余内容原样保留，`install` 幂等）：

- `~/.codex/hooks.json`：为 `SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Stop` 各追加一条指向 `<node> <dist/shell/hook.js> <Event>` 的条目；
- `~/.codex/config.toml`：追加 `[mcp_servers.smarter-memory]` 托管块（`command = node`，`args = [dist/shell/mcp.js]`）；
- `~/.agents/skills/smarter-memory/SKILL.md`：写入随包分发的 Codex Agent Skill（若已有同名 skill，先把原内容记入 manifest，`uninstall` 时还原；重装幂等）。

### B4 自检

```bash
smarter-memory doctor
```

期望关键项：

```
[PASS] node_version   node 22.x (need >= 22.5)
[PASS] node_sqlite    node:sqlite available
[PASS] codex_binary   codex-cli x.y.z
[PASS] codex_login    codex is logged in (real codex exec channel available)
[PASS] codex_provider provider=openai model=gpt-5.1-codex base_url=https://api.openai.com/v1 wire_api=responses auth=OPENAI_API_KEY (set) / auth.json
[PASS] data_home      /Users/you/.smarter-memory writable
[PASS] hooks          5 events in /Users/you/.codex/hooks.json
[PASS] mcp            mcp_servers.smarter-memory configured in /Users/you/.codex/config.toml
[PASS] skill          Codex skill installed at /Users/you/.agents/skills/smarter-memory/SKILL.md
[PASS] llm_mode       codex exec (codex)
```

- `codex_login` 为 WARN：在终端执行 `codex login`；只想先看效果可临时 `export SMARTER_MEMORY_LLM=mock`。
- `codex_provider` 会显示从本机 `~/.codex/config.toml` 解析出的本地 provider（`model_provider`、自定义 `[model_providers.<id>]` 的 `base_url`/`wire_api`/`env_key` 或 `openai_base_url`）：记忆生成复用这套本地配置，不另配 key。
- `daemon` 为 WARN：正常，daemon 懒启动（首次调用才起来）。

### B5 关键一步：在 Codex 里信任 Hook

Codex 对新增 Hook 需要一次性确认：运行 `codex`，打开 `/hooks`，确认信任 `smarter-memory` 的 5 个 Hook。不信任则 Hook 不会执行（`doctor` 无法替你判断这一步）。

### B6 首次引导（TUI，推荐）与冷启

冷启被定位为**引导过程中的一次性过程**：

```bash
cd /path/to/your/repo            # 到你日常用 Codex 的项目目录
smarter-memory tui
```

首次运行会进入四步引导：`欢迎与产品概述 → 环境检查（可按 i 安装/修复 hooks、MCP 与 skill）→ 选择项目与最近 k 个会话（←/→ 调 k，e 改目录，Enter 开始，s 跳过）→ 冷启结果`。完成后写入引导标记，并进入主界面（`1` 概览 · `2` 记忆 · `3` 检索 · `4` 状态 · `5` 维护 · `?` 帮助）。以后再次运行 `tui` 直接进入主界面，不会重复引导。

安装同时写好的 Codex skill 会指导 Codex 在后续会话里按需调用 `memory_search` / `memory_mutate`、遵守真相优先级，并在你问「怎么开启/改记忆」时引导使用 TUI、doctor、status；无需手动复制提示词。

需要纯脚本或给别人演示时仍可用 CLI `bootstrap`（与引导中的冷启同一 RPC，同样幂等）：

```bash
smarter-memory bootstrap         # 默认取最近 5 个会话；--k N 调整；--json 可机读
smarter-memory status
smarter-memory list
```

`bootstrap` 会逐个会话输出 stage1 压缩率与四类 DAG 结果（`created/updated/updated/invalidated/guards/tokens`）；已有 `nav/convention/pitfall/recent` 内容后即可进入日常使用。TUI 的完整键位、页面与状态边界见 [tui.md](./tui.md)。

### B7 开一次真实 Codex 会话验收

1. 在这个项目里开新 `codex` 会话：上下文开头出现 `<smarter-memory project="…">…</smarter-memory>` 摘要（≤400 字）。
2. 提到相关文件/命令（如「改 `src/boot.ts`」「跑 `npm test`」）：出现 `<smarter-memory-hint>` 提示（同会话同条目不重复）。
3. 对 Codex 说「用 memory_search 查一下这个项目……」，返回带 `id`、`score`、`sources` 的条目 JSON。
4. 结束会话后等 2–3 秒（去抖 1.5 s），`smarter-memory status` 的 `deposits` 应 +1。

---

## 路径 C：日常掌控

> 也可以在 `smarter-memory tui` 里完成：`2` 记忆浏览/编辑/作废、`3` 深查、`4` 状态、`5` 维护（安装/同步/重新引导/清空/停用）。下面命令适合脚本化与排障。

### C1 审阅与手改 Markdown

```bash
ls ~/.smarter-memory/projects/*/          # p_xxxxxx/01-navigation.md … 04-recent.md
$EDITOR ~/.smarter-memory/projects/<project_key>/02-conventions.md
smarter-memory sync
```

- 只改 `<!-- sm:item {...} -->` 与 `<!-- /sm:item -->` 之间的 `## 标题` 和正文即可；**不要删锚点注释**（删了整块会被当成「被删除」）。
- `sync` 输出 `human_edits / human_created / human_deleted`；被改条目 `list` 中显示 `[protected:2]`，此后自动沉淀永远不覆盖它。
- `status`、`mutate`、沉淀都会顺带做手改检测，不一定要手动 `sync`。

### C2 纠偏、停用、清空、卸载

```bash
# 人工纠偏一条（protection=2）
smarter-memory mutate <item_id> --action update --content "新的正确结论" --reason "已重构"
smarter-memory mutate <item_id> --action invalidate --reason "结论不成立"
smarter-memory show <item_id>                 # 看完整 revisions 溯源

smarter-memory disable                        # 写 disabled 标记并使 daemon 退出；Hook 静默、MCP 拒绝
smarter-memory enable

smarter-memory clear --yes                    # 只清当前项目的记忆与 4 个 md
smarter-memory uninstall                      # 还原 Codex hooks.json / config.toml；保留 ~/.smarter-memory
rm -rf ~/.smarter-memory                      # 连数据一起删（可选）
npm unlink -g smarter-memory                  # 移除全局链接（可选）
```

让 Codex 自己纠偏：在会话里说「这条记忆过时了，用 memory_mutate 改掉并写明原因」→ `memory_mutate`（`actor=agent` → `protection=1`）。

### C3 运维命令

```bash
smarter-memory status                 # daemon / 项目计数 / 计量汇总
smarter-memory daemon start|stop|status
smarter-memory doctor
tail -f ~/.smarter-memory/daemon.log  # daemon 日志
```

---

## 排障

| 现象 | 可能原因与处理 |
| --- | --- |
| `install` 报 `hooks.json is not valid JSON` | 既有 `~/.codex/hooks.json` 不是合法 JSON；修好再 install |
| 新会话没有摘要 | ① 没 bootstrap（`list` 看有没有条目）② Hook 没被 Codex 信任（`/hooks`）③ `disabled` 文件存在 ④ daemon 起不来（`doctor`、`daemon.log`） |
| `bootstrap` 跳过全部会话 | `already_deposited`（已沉淀过，幂等）或 `transcript_missing`；确认 `~/.codex/sessions/**.jsonl` 存在、`cwd` 属于当前项目 |
| `bootstrap` 跑了但 0 条 | 会话太短/无信号：trace 显示 `skipped: no_signal`（不调 LLM 是预期行为）；或 `codex_login` 为 WARN |
| `codex exec` 超时 / 失败 | 调大 `SMARTER_MEMORY_CODEX_TIMEOUT_MS`；确认 `codex login`；`SMARTER_MEMORY_LLM=mock` 可离线验证整条链路 |
| 手改后没生效 | 是否改在 `sm:item` 锚点内；跑一次 `smarter-memory sync` 看 `human_edits` 计数 |
| 修改后标题/正文变回原样 | 检查是否误删了锚点注释（整块被解析失败 → 被当删除/忽略） |
| 想从头再来 | `smarter-memory clear --yes`（当前项目）；或设置新的 `SMARTER_MEMORY_HOME` 做干净沙箱 |
| 多实例/路径过长 | 用 `SMARTER_MEMORY_SOCKET` 指定更短的 socket 路径 |
| Windows | v0.1.0 不支持（依赖 Unix Socket） |

## 卸载与还原清单

1. `smarter-memory uninstall`：移除 5 个 hook 条目与 `[mcp_servers.smarter-memory]` 托管块；install 前不存在的文件会被删除，原本存在的恢复原内容（基于首次安装快照与 manifest）；请求 daemon 退出。
2. `npm unlink -g smarter-memory`（若做过 `npm link`）。
3. 数据默认保留在 `~/.smarter-memory`，确认不要后可 `rm -rf ~/.smarter-memory`。