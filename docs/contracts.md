# 接口契约（CLI / Hook / MCP / Daemon RPC / 存储 / 环境变量）

> 面向：调用方与维护者。字段名与默认值以 `src/` 为准；改实现必须同步改本文（见 [maintenance.md](./maintenance.md)）。
> 版本：v0.1.0。

## 1. CLI

入口：`smarter-memory <command> [options]`（`bin` → `dist/cli.js`）。通用选项：`--json`、`--cwd DIR`、`--codex-home DIR`。

| 命令 | 参数 / 选项 | 行为 | 退出码 |
| --- | --- | --- | --- |
| `install` | `[--codex-home DIR] [--dry-run] [--json]` | 幂等写入 `hooks.json`（5 事件）+ `config.toml` 的 `[mcp_servers.smarter-memory]` 托管块 + Codex skill（`$SMARTER_MEMORY_AGENTS_HOME/skills/smarter-memory/SKILL.md`）；写 `install-manifest.json`（仅记首次安装前的原始状态，含原 skill 备份） | 0；异常 1 |
| `uninstall` | `[--codex-home DIR] [--json]` | 移除我们的 hook 条目与托管块；若文件原本不存在则删除；移除未改动的 skill（或恢复首次安装前的同名用户 skill；用户改过的 skill 保留）；恢复首次安装前记录的状态；请求 daemon shutdown | 0 |
| `doctor` | `[--codex-home DIR] [--json]` | 11 项自检：node≥22.5、`node:sqlite`、codex 可执行、codex 登录、本地 Codex provider（`codex_provider`）、数据目录可写、hooks、mcp、skill、daemon、LLM 模式；有 FAIL 时退出码 1 | 0 / 1 |
| `bootstrap` | `[--k N] [--cwd DIR] [--session ID] [--json]` | 冷启：取最近 k（默认 5）个会话沉淀四类记忆；幂等；超时 600 s | 0 / 1 |
| `status` | `[--json]` | daemon 状态、项目计数、Markdown 路径、计量汇总、本地 Codex provider 与引导完成态；会先做一次手改回填 | 0 / 1 |
| `list` | `[--category nav\|convention\|pitfall\|recent] [--all] [--cwd DIR] [--json]` | 列出当前项目条目（默认只 active） | 0 / 1 |
| `show <item_id>` | `[--json]` | 条目 + 全部 revisions（id/action/source/session/reason/时间） | 0 / 1 |
| `search <query>` | `[--limit N] [--cwd DIR] [--json]` | 与 MCP `memory_search` 完全同一实现 | 0 / 1；缺 query 为 2 |
| `mutate <item_id>` | `--action update\|invalidate --reason R [--title T] [--content C] [--triggers JSON] [--json]` | 人工纠偏：`actor=human` → `protection=2`，`source=human_cli` | 0 / 1；参数错 2 |
| `sync` | `[--cwd DIR] [--json]` | 回填 Markdown 手工修改并重写规范视图 | 0 / 1 |
| `clear` | `--yes [--cwd DIR] [--json]` | 清空当前项目记忆（items/revisions/pushes/md 文件等）；无 `--yes` 拒绝 | 0 / 1；无 `--yes` 为 2 |
| `disable` | `[--json]` | 写 `$HOME/disabled` 标记并请求 daemon 退出；此后 Hook 静默、MCP 报错提示 | 0 |
| `enable` | `[--json]` | 删 `disabled` 标记 | 0 |
| `daemon start\|stop\|status` | — | 手动控制 daemon（默认 `status`） | start 失败 1 |
| `tui` | `[--cwd DIR] [--reset-onboarding] [--no-color]` | 交互式 TUI：未完成引导则进入四步首次引导（含一次性冷启），否则进入主界面（概览/记忆/检索/状态/维护）；`--reset-onboarding` 只重置引导标记不清记忆；非 TTY 直接报错退出 1 | 0 / 1 |
| `version` / `help` | `--version`、`-v`、`--help`、`-h` | 版本 / 帮助 | 0；未知命令 2 |

**全局约定**：机器可读输出用 `--json`（stdout 仅 JSON）；错误写 stderr（`error: <message>`）退出码 1；用法错误退出码 2。

### 1.1 Codex Skill 契约（随 `install` 分发）

- **源与目标**：源为随 npm 包分发的 `skills/smarter-memory/SKILL.md`；`install` 写到 `$SMARTER_MEMORY_AGENTS_HOME/skills/smarter-memory/SKILL.md`，默认 `~/.agents/skills/smarter-memory/SKILL.md`（Codex 官方用户级 skill 发现目录）。`SMARTER_MEMORY_AGENTS_HOME` 仅供测试/隔离环境覆写，用户无需设置。
- **格式**：frontmatter 必填 `name: smarter-memory`、`description`（触发与排除边界），正文指导 Codex：读 SessionStart 摘要/轻推 → 必要时 `memory_search` → 真相优先级（当前代码/测试 > 用户显式指令 > 记忆）→ 冲突时 `memory_mutate`（`reason` 必填）→ 说明 `memory_mutate` 不能新建条目；并指导用户跑 `doctor`/`tui` 一次性引导、维护与破坏性操作前先确认。
- **可逆与幂等**：skill 文件末尾带 `smarter-memory-managed-skill` 标记。`install-manifest.json` 记录 `skillPath`、`skillExisted`、`skillBeforeContent`（原用户文件全文）、`skillInstalledHash`；重复 `install` 不把自装 skill 当用户文件备份。`uninstall` 仅在文件仍是未改动的托管版本时删除（若原文件存在则恢复原内容）；用户改过则保留。`install --dry-run` 的 `preview.skillPath/skillContent` 可预览。
- **状态**：`installStatus()` 增加 `skillInstalled`、`skillPath`；`doctor` 的 `skill` 检查 PASS/WARN；TUI 引导检查、维护页安装与 toast 同步展示。

## 2. Hook 契约

安装位置：`$CODEX_HOME/hooks.json`，5 个事件各追加一条（`matcher: ".*"`，`type: "command"`，`timeout: 10`，`statusMessage: "smarter-memory"`），命令形如：

```
"<node>" "<dist/shell/hook.js>" <SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|Stop>
```

| 事件 | stdin 关键字段（接受别名） | 行为 | 默认预算 |
| --- | --- | --- | --- |
| `SessionStart` | `session_id`/`sessionId`, `cwd`, `transcript_path` | 返回项目摘要块（≤400 字）；无记忆则不返回 | 25 ms |
| `UserPromptSubmit` | + `prompt` / `user_prompt` | 词法打分，最多推 2 条（会话级去重） | 20 ms |
| `PreToolUse` | + `tool_name`/`toolName`, `tool_input`/`toolInput`/`input` | 路径/命令命中，最多推 2 条 | 15 ms |
| `PostToolUse` | + `tool_response`/`toolResponse`/`output` | 错误指纹命中，最多推 1 条 | 10 ms |
| `Stop` | 同 SessionStart（payload 全文） | 不输出；入队异步沉淀；daemon 不可达写 `spool/` | 10 ms |

**标准输出**（仅有 `additionalContext` 时写一行 JSON）：

```json
{ "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": "<smarter-memory-hint>\n- [避坑] …\n</smarter-memory-hint>" } }
```

**注入文本格式**：
- SessionStart：`<smarter-memory project="NAME">\n导航: T1 ; T2\n约定(n): 首条标题\n避坑(n): …\n动态(n): …\n</smarter-memory>`（确定性排序、无时间戳，≤`DIGEST_MAX_CHARS`）
- 其他事件：`<smarter-memory-hint>\n- [分类简称] 标题(≤48): 正文首行(≤80)\n</smarter-memory-hint>`

**硬性保证**：
- 恒 `process.exit(0)`；任何异常被吞掉；`SMARTER_MEMORY_INTERNAL=1` 时立即返回；`disabled` 文件存在时立即返回。
- daemon 连接失败/超时：`spawnDaemon()` 后返回（Stop 额外写 spool），绝不向 stdout 写错误内容。
- 去重指纹：`<session_id>|<event>|<item_id>`，持久化在 `pushes` 表；无 `session_id` 时不去重（不落库）。

## 3. MCP 契约

传输：stdio，逐行 JSON-RPC 2.0（换行分隔）。入口：`dist/shell/mcp.js`，由 `config.toml` 的 `[mcp_servers.smarter-memory]` 注册。

支持方法：`initialize`（回显 `protocolVersion`，缺省 `2025-06-18`；`capabilities: { tools: {} }`；`serverInfo: { name: "smarter-memory", version }`）、`ping`、`tools/list`、`tools/call`。通知（无 `id`）不回复。未知方法 `-32601`，未知工具 `-32602`。

### 3.1 `memory_search`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 是 | 自然语言检索词 |
| `limit` | integer 1–20 | 否 | 默认 5 |
| `cwd` | string | 否 | 缺省为 MCP 进程 cwd |
| `session_id` | string | 否 | 预留：记入 usage 统计 |

返回：`content[0].text` 为 `SearchResult` 的 pretty JSON：

```json
{
  "project_key": "p_ab12cd34ef",
  "query": "怎么构建",
  "strategy": "short_circuit",
  "routed_categories": ["nav"],
  "candidate_count": 2,
  "reranked": false,
  "tokens": { "input": 0, "output": 0 },
  "latency_ms": 4,
  "result_count": 1,
  "items": [{
    "id": "itm_…", "category": "nav", "title": "…", "content": "…",
    "triggers": { "paths": [], "commands": [], "keywords": [], "error_fingerprints": [] },
    "status": "active", "protection": 0, "updated_at": 1766…,
    "score": 12, "relevance": 0.9, "sources": [{ "session_id": "…", "source": "bootstrap", "created_at": 1766…, "action": "create" }]
  }]
}
```

`strategy` 取值：`empty`（无候选）｜`short_circuit`（0-LLM）｜`judge`（LLM 精排）｜`judge_fallback`（Judge 失败，保留词法序）。

### 3.2 `memory_mutate`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `item_id` | string | 是 | 来自 `memory_search` 的 id |
| `action` | `update` \| `invalidate` | 是 | update 需至少给出 title/content/triggers 之一 |
| `reason` | string | 是 | 为什么过时/错误 |
| `title` / `content` / `triggers` | string / string / object | 否 | `triggers: { paths?, commands?, keywords?, error_fingerprints? }` |
| `cwd` / `session_id` | string | 否 | 项目与来源会话 |

返回：`{ item, protection, markdown_dir }`（文本 JSON）。`actor` 由 MCP 壳固定为 `agent` → `protection=1`，`source=agent`，revision action `agent_update` / `agent_invalidate`。已 `invalidated` 的条目允许再次 mutate（但自动沉淀仍不可复活它）。

错误：`isError: true` 文本（如 `item_id, action and reason are required`、`smarter-memory error: item not found: …`、`smarter-memory is disabled…`）；参数级错误码：`INVALID_ARGUMENT`、`NOT_FOUND`。

## 4. Daemon RPC

传输：Unix Socket（`$TMPDIR/sm-<sha1(home)[:12]>.sock`，或 `SMARTER_MEMORY_SOCKET`），换行分隔 JSON：`{ id, method, params }` → `{ id, ok, result | error: { code, message } }`。

| 方法 | params | 主要返回 |
| --- | --- | --- |
| `ping` | — | `{ pid, uptime_ms }` |
| `hook` | HookPayload | `{ hit, additionalContext?, items?, note?, server_ms }` |
| `status` | `{ cwd? }`（可选，用于 `onboarding.current_project`） | `StatusResult`：`daemon` / `projects` / `totals` / `metrics` / `llm { mode, codex_home, codex_bin, provider: CodexProviderInfo }` / `onboarding: OnboardingStatus` |
| `onboarding_status` | `{ cwd? }` | `OnboardingStatus { completed, version, completed_at, project_key, summary, current_project? }` |
| `onboarding_plan` | `{ cwd?, k? }` | `OnboardingPlan { project, sessions[{session_id,cwd,transcript_path,recency,already_deposited}], existing_active, existing_invalidated, k }`（只读预览） |
| `onboarding_complete` | `{ cwd?, summary? }` | 写 `meta.onboarding_completed_at/version/project_key/summary`，记 `metrics(kind=onboarding, detail.action=complete)`，返回 `OnboardingStatus` |
| `onboarding_reset` | `{ cwd?, project_key? }` | 删除 4 个 onboarding meta 键并记 `detail.action=reset`，不清记忆；返回 `OnboardingStatus` |
| `bootstrap` | `{ k?, cwd?, session_id? }` | `DepositSummary & { project }` |
| `memory_search` | `{ query, limit?, cwd?, session_id? }` | `SearchResult` |
| `memory_mutate` | `{ item_id, action, title?, content?, triggers?, reason?, actor?, cwd?, session_id? }` | `{ item, protection, markdown_dir }` |
| `list_items` | `{ cwd?, category?, all? }` | `{ project, count, items }` |
| `show_item` | `{ item_id }` | `{ item, revisions }` |
| `clear_project` | `{ cwd? }` | `{ project_key, cleared_items, cleared_files }` |
| `sync_markdown` | `{ cwd? }` | `{ project_key, sync, files }` |
| `metrics` | — | `MetricsSummary` |
| `drain` | `{ timeout_ms? }` | 等待队列清空后的 job 摘要（测试用） |
| `shutdown` | — | graceful 退出 |

`CodexProviderInfo`（`status.llm.provider`）：`configPath`、`configExists`、`model`、`providerId`、`providerName`、`baseUrl`、`wireApi`、`envKey`、`envKeyPresent`、`authFile`、`authFileExists`、`authCommand`、`ready`、`source`。来源为 `$CODEX_HOME/config.toml` 的 `model` / `model_provider` / `[model_providers.<id>]`（`name/base_url/wire_api/env_key/auth`）或内置 openai 的 `openai_base_url`。

错误码：`INVALID_ARGUMENT`、`NOT_FOUND`、`TIMEOUT`、`BAD_REQUEST`、`INTERNAL`。

## 5. 文件系统布局

```
$SMARTER_MEMORY_HOME（默认 ~/.smarter-memory）
├── memory.db                      # SQLite 真源（WAL）
├── projects/<project_key>/
│   ├── 01-navigation.md
│   ├── 02-conventions.md
│   ├── 03-pitfalls.md
│   └── 04-recent.md
├── spool/<ts>-<pid>.json          # Stop 兜底队列
├── install-manifest.json          # 安装前置状态（用于精确卸载；含 hooks/config/skill 首次快照）
├── daemon.pid
├── daemon.log
└── disabled                       # disable 标记文件
```

```
$CODEX_HOME（默认 ~/.codex）
├── hooks.json                     # 由 install 追加 5 个事件条目
├── config.toml                    # 追加 [mcp_servers.smarter-memory] 托管块；用户自身的 model/model_provider/[model_providers.*]/openai_base_url 原样保留并被复用
├── auth.json                      # Codex 登录凭据（只读；产品不修改，codex exec 子进程直接使用）
├── state_<N>.sqlite               # Codex 自己的状态库（只读；项目解析来源）
└── sessions/**/*.jsonl            # Codex rollouts（只读；bootstrap/auth 读）
```

```
$SMARTER_MEMORY_AGENTS_HOME（默认 ~/.agents）
└── skills/smarter-memory/SKILL.md # install 写入的 Codex Agent Skill（带 managed 标记；uninstall 可逆）
```

## 6. SQLite Schema

`SCHEMA_VERSION = 1`（存在 `meta.schema_version`）。共 9 表：

| 表 | 主键 | 关键列 | 用途 |
| --- | --- | --- | --- |
| `meta` | `key` | `value` | 版本号、以及首次引导完成态：`onboarding_completed_at` / `onboarding_version` / `onboarding_project_key` / `onboarding_summary` |
| `projects` | `project_key` | `codex_project_id`, `name`, `roots`(JSON), `created_at`, `updated_at` | 项目注册表 |
| `items` | `id` (`itm_<hex>`) | `project_key`, `category`, `title`, `content`, `triggers`(JSON), `status`(active/invalidated), `protection`(0/1/2), `version`, `use_count`, `last_used_at`, `created_at`, `updated_at`, `invalidated_at`, `invalidated_reason` | 记忆条目 |
| `revisions` | `id` 自增 | `item_id`, `project_key`, `action`, `before_json`, `after_json`, `reason`, `session_id`, `source`, `created_at` | 全量变更溯源 |
| `sessions` | `session_id` | `project_key`, `cwd`, `transcript_path`, `transcript_hash`, `deposit_count`, `first_deposited_at`, `last_deposited_at` | 沉淀幂等记录 |
| `pushes` | `fingerprint` (`session\|event\|item`) | `session_id`, `item_id`, `hook_event`, `created_at` | 轻推会话级去重 |
| `jobs` | `id` 自增 | `kind`(deposit/bootstrap), `project_key`, `session_id`, `payload`(JSON), `status`(queued/running/done/error), `attempts`, `error`, 时间戳 | 异步任务队列 |
| `metrics` | `id` 自增 | `kind`, `project_key`, `tokens_in`, `tokens_out`, `latency_ms`, `detail`(JSON), `created_at` | 计量明细 |
| `md_files` | `(project_key, category)` | `path`, `last_hash`, `synced_at` | Markdown 手改检测 |

`revisions.action` 取值：`create` / `update` / `invalidate` / `merge` / `human_edit` / `human_status` / `human_create` / `human_delete` / `agent_update` / `agent_invalidate` / `human_update` / `human_invalidate`；`source`：`bootstrap` / `stop` / `deposit` / `agent` / `human_cli` / `human_markdown`。

**metrics 汇总（`MetricsSummary`）**：`llm_calls`, `llm_tokens_in`, `llm_tokens_out`, `hooks`, `hook_hits`, `searches`, `deposits`, `deposit_skipped`, `job_errors`, `markdown_human_edits`, `mutations`, `by_kind`（`{count, tokens_in, tokens_out, latency_ms}`）。明细 `kind`：`llm_call`, `llm_error`, `hook`, `search`, `deposit`, `deposit_skipped`, `job_error`, `mutation`, `markdown_human_edit`, `clear_project`, `onboarding`（`detail.action = complete | reset`）。守卫数在 deposit 明细的 `detail` 与返回的 `DepositSummary.totals.guards` 里，不单独成表。

## 7. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SMARTER_MEMORY_HOME` | `~/.smarter-memory` | 数据主目录 |
| `SMARTER_MEMORY_AGENTS_HOME` | `~/.agents` | Codex 用户级 skill 根；skill 写入 `$.../skills/smarter-memory/SKILL.md`（测试/评测隔离用，一般无需设置） |
| `SMARTER_MEMORY_CODEX_HOME` / `CODEX_HOME` | `~/.codex` | Codex 配置与会话目录（`SMARTER_MEMORY_CODEX_HOME` 优先）；`CodexRunner` 子进程显式传 `CODEX_HOME=<解析后的目录>`，因此 `codex exec` 复用同一份本地 `config.toml`/`auth.json` |
| `SMARTER_MEMORY_SOCKET` | `$TMPDIR/sm-<sha1(home)[:12]>.sock`（无 TMPDIR 用 `/tmp`） | daemon socket |
| `SMARTER_MEMORY_LLM` | `codex` | `codex` \| `auto` \| `mock`；`auto` 当前与 `codex` 同路径（无探测） |
| `SMARTER_MEMORY_CODEX_BIN` | `codex` | Codex 可执行文件名/路径 |
| `SMARTER_MEMORY_CODEX_MODEL` | 无 | 传给 `codex exec -m`（可选） |
| `SMARTER_MEMORY_CODEX_TIMEOUT_MS` | `180000` | 单次 `codex exec` 超时 |
| `SMARTER_MEMORY_K` | `5` | bootstrap 默认取最近会话数（`--k` 覆盖） |
| `SMARTER_MEMORY_SEARCH_LIMIT` | `5` | 深查默认返回上限 |
| `SMARTER_MEMORY_RERANK_MIN` | `0.35` | Judge 相关性阈值 |
| `SMARTER_MEMORY_PUSH_MAX_ITEMS` | `2` | 单次轻推上限（PostToolUse 固定取 min(1, 上限)） |
| `SMARTER_MEMORY_DIGEST_MAX_CHARS` | `400` | SessionStart 摘要字数上限 |
| `SMARTER_MEMORY_DEBOUNCE_MS` | `1500` | Stop 沉淀去抖 |
| `SMARTER_MEMORY_IDLE_TIMEOUT_MS` | `60000` | daemon 空闲退出 |
| `SMARTER_MEMORY_START_WAIT_MS` | `2500` | 懒启动等待连接时间 |
| `SMARTER_MEMORY_HOOK_BUDGET_SESSION_START_MS` | `25` | Hook 预算（毫秒） |
| `SMARTER_MEMORY_HOOK_BUDGET_USER_PROMPT_MS` | `20` | 同上 |
| `SMARTER_MEMORY_HOOK_BUDGET_PRE_TOOL_MS` | `15` | 同上 |
| `SMARTER_MEMORY_HOOK_BUDGET_POST_TOOL_MS` | `10` | 同上 |
| `SMARTER_MEMORY_HOOK_BUDGET_STOP_MS` | `10` | 同上 |
| `SMARTER_MEMORY_DEBUG` | 未设 | **预留**：配置对象会读取，但当前版本尚无日志输出消费它 |
| `SMARTER_MEMORY_INTERNAL` | 未设 | 由 CodexRunner 子进程注入 `=1`，Hook/MCP 检测到后立即返回（递归守卫；用户不需要手动设置） |

## 8. 错误码与守卫码

| 码 | 出现位置 | 含义 |
| --- | --- | --- |
| `blocked_protected` | applyOps guards / trace.guards（形如 `blocked_protected:<id>`） | 企图 update/invalidate `protection ≥ 1` 的条目 |
| `blocked_resurrect` | 同上 | 企图复活已 invalidated 的条目，或 update 撞作废标题 |
| `missing_item` | 同上 | update/invalidate 指向不存在或跨项目条目 |
| `INVALID_ARGUMENT` | Daemon RPC / MCP text | 参数不合法 |
| `NOT_FOUND` | Daemon RPC / MCP text | item 不存在 |
| `TIMEOUT` | client | RPC 超过预算/超时 |
| `-32601` / `-32602` / `-32603` | MCP | 方法不存在 / 参数无效 / 内部错误 |

## 9. 配置常量速查

| 常量 | 默认值 | 位置 |
| --- | --- | --- |
| `K` | 5 | `config.ts` |
| `SEARCH_LIMIT` | 5 | 同上 |
| `RERANK_MIN` | 0.35 | 同上 |
| `PUSH_MAX_ITEMS` | 2 | 同上 |
| `DIGEST_MAX_CHARS` | 400 | 同上 |
| `DEBOUNCE_MS` / `IDLE_TIMEOUT_MS` / `START_WAIT_MS` | 1500 / 60000 / 2500 | 同上 |
| 候选截断 | `max(8, 2×limit)`（默认 limit=5 → 10 条） | `consume/search.ts` |
| Judge 输入 | 全部候选（≤候选截断数），每条正文裁剪到 240 字 | `consume/search.ts` |
| 标题 / 正文 / reason 校验上限 | 120 / 600 / 200 字 | `deposit/stage2.ts validateOps` |
| Stage1 截断 | 用户 5 条、助手 4 条（各 300 字）；命令 12 条；文件 15 个；关键行 12 条（各 240 字） | `deposit/stage1.ts` |