# 技术架构（v0.2）

> 面向维护者与二次开发者。接口字段级契约见 [contracts.md](./contracts.md)，设计取舍与替代方案见 [decisions.md](./decisions.md)。

## 1. 不可破坏的设计约束

1. **项目内自洽**：配置、数据库、运行时产物都在 `<project>/.smemory/`；不写用户项目其它文件（仅在用户确认的接入流程中可选向 `.gitignore` 追加一次 `.smemory/` 规则，不写指令文件）。
2. **惰性异步生成**：唯一钩子是 `SessionStart`，只入队捞取历史未沉淀会话、不输出上下文；失败一律 fail-open。
3. **生成侧可配置，引擎不变量不可配置**：页/字段/规则/prompt 来自 config；守卫、状态机、溯源写死在引擎。
4. **数据不可回滚**：agent / 人工编辑过（protection>0）的条目不被自动覆盖；invalidated 不复活。
5. **召回 0-LLM**：页目录与页内检索都不调 LLM；只有生成调 LLM。
6. **单一来源**：字段定义、输出 schema、校验、L2/L3 结构、页目录全部从解析后的 `MemoryConfig` 派生；默认 prompt 是随包分发的源码文本文件。

## 2. 组件

```
┌────────────── Codex 侧 ──────────────┐        ┌──────── 项目目录 <project>/.smemory/ ────────┐
│ hooks.json: SessionStart → hook.js   │        │ config.yaml   页 / 字段 / 规则 / L2-L3 结构 / limits    │
│ config.toml: [mcp_servers.smarter-memory] ──┐  │ memory.db     SQLite (items, revisions, sessions,     │
└──────────────────────────────────────┘        │               jobs, projects, metrics, meta)          │
                                                │ runtime/      daemon.pid · daemon.log · socket 派生    │
CLI (dist/cli.js) ──────── IPC (Socket/Pipe) ─┐      │ spool/        daemon 不可达时 SessionStart 落盘        │
                                          ├──► 单项目 daemon（懒启动 · 空闲 60s 退出）                    │
MCP (dist/shell/mcp.js: memory_pages /    ┘      └──────────────────────────────────────────────────────┘
     memory_search / memory_add / memory_edit)
```

- **adapters**（`src/adapters/`）：抽象不同宿主（Codex / Antigravity / Claude Code）的控制面差异（安装/卸载/状态、Hook 输入输出适配、Transcript 解析、历史会话发现、只读来源发现 `listSessionRefs`、doctor 自检与 LLM Runner）。
- **discovery**（`src/discovery.ts`）：只读来源发现。`discover(harness, sinceMs?)` 按宿主读取本地索引或会话头（Codex `session_meta.cwd`、Claude 会话头 `cwd`、Antigravity `conversation_summaries.db` 的 workspace URI），以 `(harness, projectId)` 分组（无原生项目标识时 `projectId` 取宿主内规范工作区路径），生成 `sourceKey = JSON.stringify([harness, projectId])`；不同宿主即使落点相同也分开返回，不按物理目录合并。窗口默认滚动 7×24 小时且严格排除 `lastActiveMs <= sinceMs`（刚满 7 天排除），项目与会话均按最近活动倒序。`discoverWorkspace(harness, workspace)` 用于手动指定工作区，允许 `sessions` 为空。只读：不创建项目文件、不启动 daemon、不解析完整对话。
- **selection**（`src/selection.ts`）：统一会话选择。`selectSessions(projects, policy, nowMs)` 对 cold / incremental / manual 使用同一套过滤顺序：来源启用状态（`policy.settings` 的 sources / autoEnable / overrides，区分明确关闭 `source_disabled` 与手动新项目 `not_enabled`，同目录不同来源互不影响）→ 内部生成会话（`INTERNAL_PROMPT_MARKER`）→ 当前触发会话（按 `sessionKey` 排除，来源限定）→ 已处理哈希未变的会话（`processedHashes` 按 `sessionKey` 匹配）→ 模式资格 → 最后按来源应用冷启上限。项目顺序同输入，来源内按 `lastActiveMs` 倒序、`sessionId` 升序。cold：`coldStart.mode = skip` 只把历史计划置空（`history_skipped`），`recent` 按来源截取最近 `limit` 个（默认 5），`window` 不设上限；窗口严格排除 `lastActiveMs <= nowMs - windowDays×24h`。incremental：要求 `enabledAt`，仅选择 `lastActiveMs > enabledAt` 且仍在窗口内的会话（其余记 `before_enable` / `out_of_window`）；入选项携带 `incrementalFromMs = enabledAt` 作为增量起点。manual 与一次性 `explicitSessions` 绕过窗口、冷启上限与跳过历史并读取完整会话。未选中/跳过记录都带原因。增量读取由 `readTranscript(file, { afterMs })` 与 Codex / Claude / Antigravity 解析器执行：时间戳不晚于边界的记录不进入提取（无时间戳记录保留），因此启用前已存在但未导入的旧会话被重开后只提取启用边界后的新增内容，不因文件 mtime 更新重读整段历史。
- **模型通道**（`src/llm/`）：`runnerFor(provider)` 复用现有 `CodexRunner` / `AgyRunner` / `ClaudeRunner`，或为 `{kind:"api"}` 构造 `ApiRunner` 直连 `<baseUrl>/chat/completions`（发送 `system`、`prompt` 与 `response_format.json_schema` 约束，映射 JSON、用量与耗时）。daemon 不缓存 runner，每个正式任务（bootstrap / dream / 后台 job）开始时通过 `selectProvider` / `resolveRunner` 重新读取用户级 `$SMARTER_MEMORY_HOME/config.yaml` 的 `provider`，配置更新下一任务生效；触发任务的宿主不决定模型通道。`SMARTER_MEMORY_LLM=mock` 保留为离线/测试通道，旧模式仅在没有用户配置时回退。`checkProvider` 只验证本机配置（api 的 URL/model/`keyEnv` 环境变量或本机 CLI/配置就绪），不发模型请求；`probeProvider` 才实际发起一次最小结构化调用。错误信息不回显密钥，配置无效时不自动切换通道。
- **activation**（`src/activation.ts`）：来源激活策略与启用边界。`resolveActivation(settings, sourceKey)` 返回 `off`（未选中宿主、显式关闭、手动模式未见来源或无效配置）| `first`（自动模式首用）| `active`（显式 `on` 覆盖）；启用边界与一次性冷启标记按来源存于落点库 `meta['source_activation:<sourceKey>'] = {enabledAt, historyApplied}`（`clear_project` 一并清除）。`hook.js`（`src/shell/hook.ts`）：只触发 `SessionStart`（旧 `Stop` 静默忽略）；支持 `--harness codex|antigravity|claude` 与自动识别（仅用于协议适配，不切换模型）；在写 spool 或唤起 daemon 前按 `settings` 判定当前来源并保留 `harness`/`sourceKey` 到 `HookPayload`，`off` 时静默返回且不创建任何目录/spool/daemon；Codex 与 Claude Code 静默无输出，Antigravity 严格输出 `{}`（即使跳过/停用/内部调用）；daemon 不可达则写 `spool/<ts>-<pid>.json` 并 `spawnDaemon`。daemon 的 `handleHook` / `drainSpool` 重放按当前设置重新判定来源范围；自动 catch-up 仅选择同落点已启用来源、按来源限定 `sessionKey` 排除当前会话，首启来源套用一次冷启策略后按 `enabledAt` 做增量（边界后新增内容）。`mcp.js` 对未初始化项目只读返回空目录/空结果，不启动 daemon 或创建 `.smemory/`；`doctor` 不写入任何项目目录。
- **mcp.js**（`src/shell/mcp.ts`）：stdio JSON-RPC（`initialize / ping / tools/list / tools/call`），`initialize` 返回共享的 `RECALL_INSTRUCTIONS`；暴露 4 个工具；进程 cwd 即项目目录。
- **cli.js**（`src/cli.ts`）：薄客户端 + 多宿主安装器/doctor/init（支持 `--target codex|antigravity|claude|all|auto`、`--gemini-home`、`--claude-home`、`--no-agents-md`）；裸命令走 `setup-terminal`，`setup <subcommand>` 走 `setup-cli`。
- **setup / terminal / trial**（`src/setup.ts`、`src/setup-cli.ts`、`src/setup-terminal.ts`、`src/trial.ts`、`src/terminal-style.ts`）：统一的选项、只读状态、计划预览、单次试用与确认应用，供裸命令、CLI JSON 与单一 Skill 共用；预览与取消零写入零模型调用，试用仅做一次提取且保留正式进度；`terminal-style.ts` 提供终端颜色（真实 TTY / `NO_COLOR` / `TERM=dumb` 降级）、CJK 显示宽度、列对齐与路径缩短。
- **daemon**（`src/daemon/server.ts`）：单项目（`cfg.projectRoot`）守护进程；负责 RPC（含来源限定的 `generate` / `bootstrap` / `recent_jobs` / `memory_*`）、job worker、spool 回放与空闲退出。
- **installer**（`src/installer.ts`）：按 `target` 委派 `codexAdapter`（`~/.codex/hooks.json` 仅 SessionStart、`config.toml` MCP 托管块、`~/.codex/AGENTS.md` 浅召回块、`~/.agents/skills/smarter-memory/{SKILL.md,references/*.md}` 单一 Skill 且 manifest 逐文件记录）、`antigravityAdapter`（`~/.gemini/config/plugins/smarter-memory/` 原生 plugin 目录）和/或 `claudeAdapter`（`~/.claude/skills/smarter-memory/` skills-directory plugin + `~/.claude/CLAUDE.md` 浅召回块）；统一写入 `~/.smarter-memory/install-manifest.json` 精确还原。

## 3. 进程与文件模型

- **项目根**：`findProjectRoot(cwd, excludeDir)` 从 cwd 向上找已存在的 `.smemory/`（跳过全局 `SMARTER_MEMORY_HOME`），否则 cwd 本身。`project_key = p_ + sha1(root).slice(0,10)`。发现层通过 `resolveLandingRoot(workspace, excludeDir)` 仅在确定绝对工作区路径时复用该规则得到 `SourceProject.root`，不改变来源身份 `projectId`。
- **daemon 实例**：每个项目根一个；POSIX 使用 Unix Socket `os.tmpdir()/sm-<sha1(normalizePathKey(projectDir)).slice(0,12)>.sock`，Windows 使用 Named Pipe `\\.\pipe\sm-<sha1(normalizePathKey(projectDir)).slice(0,12)>`（`SMARTER_MEMORY_SOCKET` 可覆盖）；pid/log 在 `runtime/`。
- **跨平台原语**（`src/platform.ts`）：封装 `isWindows`、IPC 端点/清理/权限、`normalizePathKey`（Windows 下小写规范化路径以对齐盘符与大小写差异）、`resolveCodexBin`（Windows 上未在 `PATH` 找到 `codex` 时探测 MSIX `WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`，支持 `Get-AppxPackage` 回退）、`spawnCli`/`execCliSync`（Windows `.cmd`/`.bat` 包装与 `windowsHide: true`）与 `killProcessTree`（Windows 使用 `taskkill /T /F`）。
- **daemon 启动**：`listen` → `startBackgroundWork`（恢复中断 job → 回放 spool → 若有 queued 立即 kick）→ 空闲定时器。
- **全局 home**（`SMARTER_MEMORY_HOME`，默认 `~/.smarter-memory`）：只放 `config.yaml`（用户级接入设置，含生成/Dreaming 共享 `provider`）、`install-manifest.json`、`disabled` 标志、skill 备份；**不再放数据库**。
- **配置加载**：每次 RPC 内调用 `loadMemoryConfig(projectRoot)`（请求级加载，改 `config.yaml` 无需重启 daemon）；用 `yaml` 的 `parseDocument` 解析并严格校验：缺失 → 内置 9 页预设（`source=default`），合法项目配置 → `source=project`，警告随结果返回，错误 → `ok=false` 阻止生成且 doctor FAIL（不再静默丢弃或回退）；仅存在旧 `config.json` 时拒绝加载并提示迁移。
- **项目配置物化**：`ensureProjectConfig` 在 `init` 或首次生成时把默认 9 页（YAML map 形态）写到 `.smemory/config.yaml`，已存在绝不覆盖；旧 `config.json` 存在时拒绝创建。

## 4. 数据模型（SQLite schema v3）

- **来源限定会话键**（`src/session-key.ts`）：`sessionKey({ sourceKey, sessionId }) = JSON.stringify([sourceKey, sessionId])`，其中 `sourceKey = JSON.stringify([harness, projectId])`。同一宿主内项目与原始会话 ID 唯一确定来源；不同宿主即使同目录、同会话 ID 也得到不同键。会话进度主键、并发锁、spool/任务重放与排除当前会话共用该键；缺少来源元数据的旧调用方使用空来源键 `""`，不归因到具体宿主。条目与页查询仍按 `project_key` 隔离。
- `items`：`id (itm_<8hex>)`, `project_key`, `page`, `title`, `fields`(JSON `{field: string}`), `status`(active|invalidated), `protection`(0/1/2), `version`, `use_count`, `last_used_at`, `created_at`, `updated_at`, `invalidated_at`, `invalidated_reason`。
- `revisions`：每次变更一行（`action`: `create|merge|update|invalidate|agent_edit|human_edit`；`source`: `bootstrap|deposit|agent|human|...`；`session_id` 单条精确引用，仅批次只含一个会话时写宿主原始 ID；`session_keys` 该批次全部候选来源键 JSON 数组；`before_json/after_json`；`reason`）。`Store.revisionSources(revisionId)` 返回 `session_keys`。
- `sessions`：已沉淀会话进度，主键 `session_key`，并保留 `session_id`、`source_key`、`project_key`、`transcript_hash`（幂等）、`deposit_count`。
- `jobs`：生成与整合任务队列（kind=`deposit` / `dream`；queued/running/done/failed；payload 含参数与 result 摘要）。
- `projects`：`project_key/name/roots`。
- `metrics`：`kind`（`llm_call|hook|search|deposit|deposit_skipped|dream|job_error|mutation|clear_project`）+ tokens/latency/detail。
- `meta`：`schema_version`、`dream_last_*`（`dream_last_run_at / dream_last_revision_id / dream_last_pinned_hash / dream_last_wiki_hash / dream_last_summary`）、`source_activation:<sourceKey>`（`{enabledAt, historyApplied}`，按来源记录启用边界与一次性历史策略状态）。
- **迁移**：打开库时若 `meta.schema_version` 存在且 ≠ 3：v2→v3 把旧 `sessions` 改名为 `legacy_v2_sessions` 并从空进度重建（旧键无法可靠映射来源），`revisions` 增加 `session_keys`（旧行默认 `[]`，保留原 `session_id`，不归因宿主），items/projects/metrics/jobs 保留；更早版本（v1）把旧表重命名为 `legacy_v<N>_<table>`（items/revisions/pushes/md_files/sessions/jobs）后按 v3 新建，v1 数据不自动转换。升级后旧会话会按既有守卫重新评估一次；已下线的旧引导完成标记 `meta.onboarding_*` 在每次打开数据库时清理。

## 5. 生成链路（L1）

```
SessionStart hook（先按来源激活判定，off 静默）→ daemon: enqueueJob(catchup)（同项目去重 queued/running；仅选同落点已启用来源，首启用 resolveActivation 与启用边界，冷启策略只套用一次，之后按来源 enabledAt 增量；按来源限定 sessionKey 排除当前会话）
          → worker 去抖 debounceMs 后 claim → processJob → depositSessions（按事实包分批）
bootstrap CLI → daemon: bootstrap(k) → listRecentSessions(cwd 属于项目根, mtime desc).slice(k) → depositSessions
generate RPC → 调用方按 SourceProject.root 分发 selected（分组 helper：groupSelectedByRoot / generateSelectionByRoot）
          → 对应落点 daemon: generate(selected, mode, trigger) → depositSessions（保留 sourceKey 与 incrementalFromMs）
```

`depositSessions`（`src/deposit/engine.ts`）与 `src/deposit/batches.ts`：

1. `ensureProjectConfig` + `loadMemoryConfig`。
2. 逐 session：按 `sessionKey({sourceKey, sessionId})` 定位进度；文件存在 → 读 → `sha256` 比 `sessions.transcript_hash`（同一来源键已沉淀则 `already_deposited` 跳过，跨来源同 ID 互不命中）→ `readTranscript`（有 `incrementalFromMs` 时传 `{ afterMs }` 只解析边界后记录；过滤后无内容记 `empty_transcript` 跳过且不写哈希）→ `buildFactPack`（Stage1）→ 低信号门控 0-LLM 跳过（记录哈希避免重复扫描）→ 产出 `FactPack`。
3. `partitionPacks(packs, 16000)` 按事实包文本与分隔符 `\n\n---\n\n` 长度贪心分批，保持顺序与完整性；单条超长包独占一批并由 `combineFactPacks` 既有压缩规则保留头部。若渲染后的合并文本不再包含某会话头部（整段被截），该会话记 `truncated` 跳过且绝不标为成功。每个批次独立执行：
   - `detectPageSignals(config.pages, combinedFactPack)`：按页 `signals` 正则做 0-LLM 门控；不命中或信号为空的页写 `signal_active=false` 的 trace 并跳过（0 LLM）。
   - 对每个 active 页执行 `runPageDag`（`src/deposit/stage2.ts`）：
     - **extract**：`buildExtractPrompt({page, existing, factPack, config})`，首行 `PAGE: <page.id>`，输出 schema `buildOpsSchema(page)`（`operations[].fields` 只允许页声明的字段）。
     - **reconcile**（条件）：当 op 列表含非 create、同批重名、或与现有 active 标题冲突时执行；把候选 ops 与已有条目对齐。
     - **validateOps**：丢弃非法 op、未知字段、超长值；create 需 title+至少一个字段，update 需 item_id+变化，invalidate 需 item_id。
     - **applyOps**（确定性守卫）：
       - create 撞到 **invalidated** 同标题 → 跳过，`blocked_resurrect:<id>`；
       - create 撞到 **protection>0** 同标题 → 跳过，`blocked_protected:<id>`；
       - create 撞到无保护 active 同标题 → 降级 merge（版本 +1，更新计数）；
       - update/invalidate 目标不存在或跨页/跨项目 → `missing_item:<id>`；
       - update/invalidate 受保护目标 → `blocked_protected:<id>`；
       - update/invalidate 已作废目标 → `blocked_resurrect:<id>`；
       - 否则执行并写 revision。
   - 批次失败隔离：仅当本批全部有信号页均抛错时该批失败，不向 `sessions` 写入本批哈希（`hasSessionHash` 为 false，保留重试）；部分页/批次失败保留已成功部分并标记 `partial`/`partial_failure`。重试时成功批次的会话命中 `already_deposited` 直接跳过，不重复调用模型或重复写条目。
4. 汇总全部批次：每页合并 trace（`applied/guards/tokens/nodes/error`）、`totals` 累加、每会话输出 `SessionOutcome`（`processed|skipped|failed` + `batch_index/reason/error/source_key/session_key`，失败批次中的尾部会话也有可追溯结果）、`batches:[{index, session_ids, session_keys, source_keys, status, error?, duration_ms, tokens_in/out, llm_calls, pages}]`；返回扩展后的 `DepositSummary`。记录 `sessions`（按来源限定 `session_key` 幂等，保留原始 session_id 与 source_key）、`deposit` metric（含每页 trace 摘要与批次数）。`applyOps` 写修订时把**本批**全部候选键写入 `session_keys`；仅当批次恰含一个会话时写单条精确引用 `session_id`，不再取首个 session 归因。
5. 任务记录与 Dreaming：`generate` RPC（单个落点，按 root 分发，保留来源键）返回 `GenerationReport`（分别报告 `extraction` 与 `dream`）；`generate`/`bootstrap`（`trigger='manual'`）与 `catchup`/自动 `dream`（`trigger='auto'`）均写入 `jobs`，`dream` job 独立记录整理结果。全部批次结束后按落点汇总 `created+updated+invalidated`，按 `dream.enabled`、`SMARTER_MEMORY_DREAM_AUTO` 与既有 `min_changes` 阈值只安排一次去重 Dreaming（`cold/bootstrap` 立即入队，其余满足阈值才入队）。`recent_jobs` 返回来源、结果、耗时、用量、跳过、错误及 `trigger`。

MockRunner 从 prompt 的 `PAGE:`、`# 字段` 列表、`<<<FACT_PACK>>>` 中按启发式生成 ops，不联网；`CodexRunner` 以 `codex exec --ephemeral --disable hooks --sandbox read-only --output-schema <file> --json ... -` 调用，prompt 经 stdin 传入（避开 Windows 命令行长度限制），并注入 `SMARTER_MEMORY_INTERNAL=1` 防递归。`AgyRunner` / `ClaudeRunner` 同理由 `runnerFor` 复用；`ApiRunner` 按用户级 provider 的 `baseUrl`/`model`/`keyEnv` 直连 OpenAI Compatible `/chat/completions`，不启动本地 Agent。生成与 Dreaming 均使用同一任务级选定的 runner；`SMARTER_MEMORY_LLM=mock` 或测试注入 runner 保留为离线路径。

## 6. 召回链路

- **页目录**：`listPageCatalog(store, config, projectKey)` → `[{page, title, description, fields: string[], count: active 条数}]`，由 `memory_pages` / `pages` / `status.catalog` 返回。0-LLM。
- **页内检索**：`searchPage(store, config, projectKey, page, query, limit?)`（`src/recall.ts`）：
  1. 未知页 → `RecallError('unknown_page')`，错误信息列出可用页。
  2. 取该页 active 条目；`tokenize(query)`：ASCII 词（≥2 字符）+ CJK 二元组。
  3. 打分：查询原文命中标题 +6、命中任一字段 +4；每个 token 命中标题 +3、命中字段 +1.5；`score<=0` 丢弃。
  4. 按 `score desc → updated_at desc → id` 排序取 top `limit`（默认 5，最大 50）；命中条目 `use_count+1, last_used_at=now`；写 `search` metric。
- 检索**不跨页**、不调 LLM、不做语义路由；选哪页由 agent 根据页目录决定。

## 7. 反馈链路

`addItem(store, config, projectKey, input)`：

- `page` 必须在当前配置中声明（否则 `unknown_page`）；`title` 去空白并截断到 `limits.title_max`，为空 → `empty_title`。
- `fields` 必须是对象且至少一个键（否则 `empty_fields`）；key 必须属于该页声明字段（否则 `unknown_field`），值为字符串（否则 `bad_field`），截断到 `limits.field_max`。
- 同页同名（`normalizeTitle` 归一化，含已作废）已有条目 → `conflict` 并附已有 ID，不隐式覆盖或复活。
- 创建固定 `protection=1`、`source=agent`、`action=create` 修订，写 `mutation` metric（`detail.action=add`）；新条目立即对共享同一项目 DB 的其他宿主可查，后续自动沉淀按 `protection>0` 守卫拦截同名 create / update / invalidate。

`editItem(store, config, projectKey, itemId, input, actor)`：

- 条目不存在 / 不属于该项目 → `not_found`；`invalidated` → `invalidated`。
- `title` 截断到 `limits.title_max`；`fields` 的每个 key 必须在该页声明（否则 `unknown_field`），值为字符串（否则 `bad_field`），截断到 `limits.field_max`；未提供的字段保留原值。
- title 与 fields 都为空 → `empty_edit`。
- 更新：`version+1`，`protection = max(旧, actor==='human' ? 2 : 1)`，revision action `${actor}_edit`，`source=actor`，写 `mutation` metric。
- 无新增、删除、作废、改 id/page 能力；编辑即受保护，后续生成遇到同标题/同 item_id 的修改会被守卫拦下。

## 8. 配置驱动的单一来源

`resolveMemoryConfig`（`src/memory-config.ts`）把 YAML 解析结果（`pages` / `fields` 为 map）严格校验并规范化成 `MemoryConfig`：未知 key / 越界夹取 / 非法正则 → `warning`；类型错误、非法 page/field、重复 YAML key、空 pages、`dream.l3.sections` 缺少或存在多个 `kind: wiki_index` → `error` 并阻止生成。`loadMemoryConfig` 每次请求重新读盘；`src/daemon/server.ts` 把 `error` 转为 `INVALID_CONFIG` RPC 错误，把 `warning` 去重写入 `daemon.log`。同时驱动：

| 消费方 | 使用来源 |
| --- | --- |
| 信号门控 `detectPageSignals` | `page.signals` |
| 生成 prompt `buildExtractPrompt/buildBatchExtractPrompt/buildReconcilePrompt` | `src/llm/prompts/*.md` 文本模板 + `page.title/description/include/exclude/fields` + `config.limits` |
| 输出 schema `buildOpsSchema/buildBatchOpsSchema` | `page.fields` |
| 落库校验 `validateOps/cleanPageFields` | `page.fields` + limits |
| 召回目录/检索 | `config.pages`、`page.fields` |
| 编辑/新增校验 `editItem` / `addItem` | `page.fields` + limits |
| Dream prompt / guard / mock | `dream.l3.sections`（含 `wiki_index` 标题）、`dream.l2.guidance`、dream limits；其余安全约束与数据块由代码生成 |
| 派生 `memory_pages` / `status` | 同上 |

**提示词文件**：默认 prompt 是代码资产，放在对应模块目录（`src/llm/prompts/{system,extract,batch,reconcile}.md`、`src/dream/prompts/{system,user}.md`），构建时复制到 `dist`；`MockRunner` 通过 `LLMRequest.context` 的结构化输入生成输出，不再解析 prompt 文本。

不变量（不进配置）：状态机（active→invalidated 单向）、protection 只升不降、守卫、revision 留痕、schema 版本、项目键派生规则、token/字数硬上限保护、禁止镜像 L1 页 slug、活跃 wiki 必须出现在 L3 指针、受保护条目兜底标题。

## 9. 成本杠杆

1. **门控**：无信号的页 0 次 LLM；`signals` 可按页调宽窄。
2. **Stage1 压缩**：确定性去掉工具输出噪声，只留用户/助手近期消息、命令成败、涉及文件、关键行（fixture 实测 ≥70% 减少）。
3. **局部 DAG**：每页独立、失败隔离；reconcile 只在冲突/重复/非 create 时触发。
4. **召回 0-LLM**：页目录与页内词法检索零调用。
5. **幂等**：已沉淀 session（同一 transcript hash）不再调用 LLM。

## 10. 统一接入、终端状态与诊断

- **共享流程**（`src/setup.ts`）：`buildSetupOptions` / `inspectSetup` / `checkSetup` / `planSetup` / `trialSetup` / `applySetup` 构成唯一产品契约；`src/setup-cli.ts` 提供 `setup options|inspect|check|plan|trial|apply --json`（stdin 草稿或确认计划，帮助与只读命令零写入），`src/setup-terminal.ts` 实现裸命令七阶段行式引导与再次运行的一屏状态（视觉辅助在 `src/terminal-style.ts`），`src/trial.ts` 复用单页提取做单次试用。`src/cli.ts` 只做路由。计划以宿主发现的项目驱动，按落点（物理目录）分组：同目录多宿主共享一次项目配置与 Git 忽略，不同落点分别读取进度、生成（发往各自 daemon `generate`）、记录启用边界、校验与重试；仅在未发现任何来源项目时以启动目录作为无会话新项目落点。确认计划外的项目不会在 `apply` 时被扩张纳入。来源选定后统一收集 Dreaming 选择，确认后仅写入各已选落点的 `dream.enabled`。终端授权按宿主独立设置其余模块，策略阶段在手动新项目策略下用 `overrides[sourceKey]="on"` 显式保留当前已选项目；Skill 使用同一方案。
- **授权与安全**：预览只读本地元信息，不写文件、不调用模型；`trial` 需显式确认且仅一次提取、不跑 reconcile/Dreaming、不写正式进度；`apply` 需确认计划并重新校验 Provider、各落点配置、目标项目授权与按确认计划重算的安装路径，取消或计划过期/越权不写入；`verification.targets` 按落点给出写入、生成与检索结果。旧 `onboarding_*` RPC、状态字段与全屏入口已移除，旧完成标记在打开数据库时清理。
- **日常诊断**：裸命令非 TTY 时只输出引导说明或一屏状态（不读 stdin、不写文件）；状态展示宿主/来源、共用模型、最近一次生成（`recent_jobs`）、计量与修复入口，区分空闲、失败与未验证。`doctor` 复用同一组适配器检查且不写项目目录；`status --json` 提供结构化状态。

## 11. 评测与可观测

- `metrics` 表按 kind 汇总（`llm_calls/tokens/hooks/hook_hits/searches/deposits/deposit_skipped/job_errors/mutations`，`by_kind.dream` 记录 L3 Dreaming；`markdown_human_edits` 恒 0 兼容旧口径）。`llm_call` detail 记录 `purpose/channel/model` 与可选缓存/推理 token；API 响应缺失 `usage` 时 token 列为 0 占位并标 `usage_unknown: true`，runner 结果保持 `input_tokens/output_tokens: null`（未知），不冒充实测 0。
- `status --json` 暴露 `project.counts`（按页 active/invalidated）、`catalog`、`config_source`、`totals`、`metrics`、`llm`（`mode`、`provider` 及生效选择 `configured_provider`：`source/kind`、api 的 `model/baseUrl/keyEnv/keyConfigured`，不含密钥值）、`dream`（`auto_enabled` / `memory_md_exists` / `pinned_md_exists` / `wiki_pages` / `last_run_at` / `last_revision_id` / `last_summary`）。
- `jobs.payload.result` 记录每次沉淀的 `pages[]`（signal/applied/guards）、`sessions[]`（逐会话结果）、`batches[]`（批次状态与用量）、`usage/duration_ms/errors/source_keys/dream` 以及手动 `dream` 的行数/字符数/护栏警告摘要；`recent_jobs` 额外返回 `trigger/source_keys/duration_ms/usage/skipped/errors`，终端状态、e2e 与评测按这些字段读取结果。
- 评测基础设施 `eval/` 见 [evaluation.md](./evaluation.md) 与 [eval/README.md](../eval/README.md)。

## 12. L2 / L3 Dreaming（`src/dream/`，Phase 1–2）

- **入口**：`smarter-memory dream [--dry-run] [--force]` → Daemon RPC `dream` → `runDream()`（`src/dream/engine.ts`）；后台低频自动触发经 `DaemonServer.maybeEnqueueAutoDream()` 入队去重 `jobs(kind='dream', session_id=NULL)`（`Store.enqueueJob` 使用 `project_key IS ? AND session_id IS NULL` 正确去重）。
- **自动触发门控**：受 `SMARTER_MEMORY_DREAM_AUTO` 与 `config.yaml` `dream.enabled` 控制；`bootstrap`（含 `generate mode=cold`）有变更时立即入队；其余变更需满足 `latestRevisionId - dream_last_revision_id >= dream.min_changes`（默认 5）。同一落点一次生成的多批次只在全部完成后汇总变化并调用一次入队（`enqueueJob` 对 queued/running dream 去重），结果写入 `GenerationReport.dream` 与 job result。
- **输入**：L1 活跃条目（按 `protection DESC, use_count DESC, updated_at DESC, id ASC` 排序，截取前 120 条）、近期已作废黑名单（前 30 条）、可选 `<project>/.smemory/PINNED.md`（最高权威，≤4000 字）、现有 `wiki/*.md` 摘录（总预算 ~4000 字）与上一版 `MEMORY.md`（≤6000 字）。
- **跳过策略**：无活跃条目且无 `PINNED.md` → `no_items`；非 `force` / 非 `dry_run` 且 `MEMORY.md` 存在、`latestRevisionId`、`PINNED.md` SHA-256 与 `wiki/*.md` 状态哈希均未变化 → `up_to_date`。
- **确定性护栏**（`src/dream/guard.ts`）：
  - `applyWikiGuards`：严格校验 slug（`/^[a-z0-9][a-z0-9-]{0,48}$/` 且禁止镜像 L1 页 ID）、后操作胜出 deduplication、先处理 `archive`、剔除已作废 ID 引用并丢弃空正文、强制 `wiki_max_lines` / `wiki_max_chars` 硬截断与 `max_wiki_pages` 总量上限（更新已有 slug 不额外占槽）。
  - `applyDreamGuards`：① 换行归一化（CRLF→LF）；② 已作废条目反复活检测并剔除直接引用已作废 ID 的行；③ 人工锁定（`protection=2`）覆盖率校验，遗漏时确定性兜底追加 `## 人工锁定红线（系统护栏兜底）`；④ 缺失活跃 L2 专题指针时兜底追加配置中 `kind: wiki_index` 章节（默认 `## L2 专题文档`），自定义章节标题同样被识别与补写；⑤ `max_lines` / `max_chars` 硬截断（优先保留兜底块）。
- **落盘与清理**：非 `dry_run` 时校验路径位于 `cfg.wikiDir` 内后执行 `archive` unlink 与 `upsert` 原子写入，并原子写入 `.smemory/MEMORY.md`；更新 `dream_last_*` meta，记录 `metrics(kind='dream')`（以及手动触发时的 `jobs(kind='dream')`；后台 worker 执行队列任务时不重复写 job 行）；`clear_project` 删除 `MEMORY.md`、`wiki/*.md`（若目录空则移除）与 `dream_last_*` meta，绝不删除人工维护的 `PINNED.md`。
- **浅召回指引（零新增 MCP 工具）**：`RECALL_INSTRUCTIONS` 与 `skills/smarter-memory/SKILL.md`（按需读取同目录 `references/` 分册）已引导 Agent 优先原生读取 `.smemory/MEMORY.md` 和 `.smemory/wiki/*.md`，再通过 `memory_pages` / `memory_search` 下钻 L1。