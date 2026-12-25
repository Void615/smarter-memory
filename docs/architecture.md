# 技术架构

> 面向维护者与二次开发者。接口字段级契约见 [contracts.md](./contracts.md)，设计取舍与替代方案见 [decisions.md](./decisions.md)。

## 1. 不可破坏的设计约束

1. **零原生依赖**：单个 TypeScript npm 包，Node ≥ 22.5，存储用内置 `node:sqlite`，构建产物为 CommonJS `dist/`。
2. **读路径 0-LLM 且不阻塞**：5 个 Hook 只做本地 SQLite 读取 + 词法打分；默认预算 10–25 ms；任何异常/超时都 fail-open（exit 0）。
3. **单实例 daemon**：懒启动、Unix Socket、空闲 60 s 退出；Hook / MCP / CLI 都是薄壳。
4. **写路径必须过守卫**：LLM 只产出候选 op；落库由 `validateOps` + `applyOps` 的确定性规则裁决。
5. **本地边界**：数据只在 `$SMARTER_MEMORY_HOME`；唯一的外呼是沉淀/精排时以用户自己的 Codex 配额跑 `codex exec`，并复用其本地 `CODEX_HOME` 配置（provider/model/auth），产品不保存独立 API key。
6. **可逆安装**：只动 `hooks.json`（追加 5 个事件条目）、`config.toml`（托管块）与用户级 `~/.agents/skills/smarter-memory/SKILL.md`；`uninstall` 精确还原（用户改过的 skill 保留）。

## 2. 组件图

```
┌──────────────────────────── Codex CLI ────────────────────────────┐
│  hooks.json (5 events)                     config.toml            │
│   SessionStart / UserPromptSubmit           [mcp_servers.smarter- │
│   PreToolUse / PostToolUse / Stop           memory]              │
└───────┬──────────────────────────────────────────┬───────────────┘
        │ stdin JSON  <10-25ms budget              │ stdio JSON-RPC
        ▼                                          ▼
  shell/hook.js (薄壳)                        shell/mcp.js (薄壳)
   · SMARTER_MEMORY_INTERNAL 递归守卫           · memory_search
   · budget=cfg.hookBudgetsMs[event]            · memory_mutate
   · 命中→stdout hookSpecificOutput
   · 失效→spawnDaemon + Stop 写 spool/
        │                                          │
        └──────────────┬───────────────────────────┘
                       ▼  Unix Socket  $TMPDIR/sm-<sha1(home)[:12]>.sock
        ┌──────────────────────────────────────────────────────────┐
        │             daemon（单实例，懒启动，空闲 60s 退出）          │
        │  ┌───────────┐  ┌────────────┐  ┌─────────────────────┐  │
        │  │ consume/  │  │  worker    │  │ store (SQLite 真源)  │  │
        │  │ push 打分 │  │  jobs 队列 │◄─┤  memory.db          │  │
        │  │ search    │  │  ─Stop去抖 │  │  items/revisions/…  │  │
        │  │ 三段深查   │  │  ─spool补漏│  └──────────┬──────────┘  │
        │  └───────────┘  └─────┬──────┘             │            │
        │                       ▼                    ▼            │
        │             deposit/ Stage1 压缩 → 四类局部 DAG    markdown/  │
        │             extract → 条件 reconcile → applyOps   4 个 .md 视图 │
        │                       │                          （手改回填）│
        └───────────────────────┼─────────────────────────────────┘
                                ▼
                     llm/ CodexRunner（codex exec，子进程显式继承 CODEX_HOME，
                         复用本地 config.toml 的 provider/model/auth）
                        或 MockRunner（测试/离线）
```

> 客户端薄壳共四类：Codex Hook、Codex MCP、CLI 命令与 TUI（`smarter-memory tui`）；它们都经同一个 Unix Socket 调 daemon，不各自读写数据库。另有一份随 `install` 写入用户级 `.agents/skills` 的 Codex Agent Skill（说明而非进程）：教 Codex 何时查/纠偏记忆、真相优先级与协助用户操作。

## 3. 进程模型与生命周期

| 进程 | 生命周期 | 职责 |
| --- | --- | --- |
| `shell/hook.js` | 每次 Hook 事件一个短命进程 | 读 stdin → 调 daemon `hook` RPC（预算 10–25 ms）→ 有 `additionalContext` 才写 stdout |
| `shell/mcp.js` | Codex 会话期间常驻（stdio） | JSON-RPC：`initialize`、`tools/list`、`tools/call` → 调 daemon RPC |
| `daemon` | 懒启动，空闲 60 s 退出 | 所有读写、队列、Markdown 同步、LLM 调用 |
| `cli.js` | 每次命令一个短命进程 | 参数解析 + 调 daemon 或本地 installer |
| `tui`（同进程） | 用户在交互终端运行期间常驻 | raw mode + 备用屏渲染；经 Unix Socket 调 daemon；首次未完成引导时进入四步引导（环境检查 → 项目/k → 一次性冷启 → 结果），否则直接进主界面；非 TTY 直接退出 1 |

**懒启动**：`daemon/client.ts` 的 `ensureDaemon()` 先尝试连接 socket；连接失败则 `spawnDaemon()`（`detached` 启动 `daemon/entry.js`，stdio 重定向到 `daemon.log`），再轮询连接最多 2.5 s（`START_WAIT_MS`）。同机并发起多个短命壳时由 daemon 侧的 socket 绑定互斥，多余的直接连上已有实例。

**空闲退出**：daemon 每 5 s 检查一次，活跃任务为空且 `now - lastActivity > IDLE_TIMEOUT_MS (60s)` 时 graceful shutdown；有进行中 job 时不退出。

**Recursion guard**：`CodexRunner` 启动的子进程环境里写入 `SMARTER_MEMORY_INTERNAL=1`；`hook.js` 开头检测到它立刻返回，保证沉淀调用不会再次触发 Hook。

**Stop 的去抖与兜底**：
- daemon 收到 `Stop`：把 `deposit` job 入 `jobs` 表（`queued`），worker 去抖 1.5 s（`DEBOUNCE_MS`）后执行；同一会话多次 Stop 合并。
- daemon 不可达：`hook.js` 调 `spawnDaemon()` 并同步把 payload 写 `spool/<ts>-<pid>.json`；daemon 启动时把 spool 文件转成 job 后删除。


### 3.1 首次引导与 TUI（`src/tui/`）

- **定位**：TUI 是 daemon 的另一个薄客户端，不直接读写 SQLite/Markdown；只有安装器与 `disabled` 标记文件例外。
- **引导完成态**：持久化在 `meta` 表（`onboarding_completed_at`、`onboarding_version`、`onboarding_project_key`、`onboarding_summary`）。`tui` 启动先调 `status` / `onboarding_status`：未完成则进首次引导，已完成直接进主界面。
- **一次性冷启**：引导第 3 步调 `onboarding_plan`（只读预览最近 k 个会话与已有记忆数）→ 第 4 步调 `bootstrap`（与 CLI 同一 RPC，幂等）→ `onboarding_complete` 写完成态与 `kind=onboarding` 计量。跳过的路径写 `summary.skipped=true`。之后增量沉淀仍由 Stop Hook 负责。
- **重置**：维护页「重新运行首次引导」或 `tui --reset-onboarding` 调 `onboarding_reset`，只删 4 个 onboarding meta 键并记 `detail.action=reset`，不清 items/revisions/Markdown；冷启本身幂等，已沉淀 session 会跳过。
- **渲染与状态机**：`tui/types.ts`（UiState/表单/引导步骤）、`tui/selectors.ts`（列表/搜索/计数/时间/保护标签）、`tui/render.ts`（纯函数 `renderScreen(state, cols, rows)`，含主界面 5 页与帮助/引导页）、`tui/text.ts`（CJK 宽度、截断、换行、ANSI）、`tui/app.ts`（raw mode、键盘状态机、RPC、toast/spinner/resize、非 TTY 拒绝）。
- **产品口径**：冷启是引导过程中的一次性过程，主界面不设“随时再冷启”入口；CLI `bootstrap` 保留为自动化/评测/高级入口。引导维护页的 `install` 与引导检查页共用共享安装器（一并写入/更新 Codex skill）。详见 [tui.md](./tui.md)。

## 4. 数据模型

**双源结构**：

- **SQLite 真源**：`memory.db`（WAL、外键关闭、`busy_timeout`）——9 张表：`meta` / `projects` / `items` / `revisions` / `sessions` / `pushes` / `jobs` / `metrics` / `md_files`。字段定义见 [contracts.md](./contracts.md#6-sqlite-schema)。
- **Markdown 视图**：`projects/<project_key>/01-navigation.md` … `04-recent.md`。每次写操作后重渲染；读取时先检测手改（`md_files.last_hash` 对比），有改则回填并锁定。

**项目解析**（`project-resolver.ts`）：

1. 读 `$CODEX_HOME/state_<N>.sqlite`（取 N 最大且能打开的那个，损坏则回退）；表 `threads`（session→project）、`project_roots`（project→根目录）负责映射。
2. `threads` 有映射 → 用该 `project_id`；否则按 `cwd` 在 `project_roots` 里做最长前缀匹配。
3. 拿到 `project_id` → `project_key = p_<sha1(project_id)[:10]>`；有根目录时记录 roots。
4. state DB 可用但没有映射 → 归 `p_default`（**不再**用 cwd 合成项目，避免把无关目录拆成碎项目）。
5. state DB 不可用 → 从会话 JSONL 的 `session_meta` 取 `cwd` 等信息，合成 `p_<sha1(root)[:10]>` 兜底。

**幂等**：`sessions` 表以 `session_id` 为主键记录已沉淀会话；`pushes` 表以 `session_id|event|item_id` 指纹做会话级去重。

## 5. 读路径

### 5.1 Hook 轻推（`consume/push.ts`、`consume/matcher.ts`）

| 事件 | 输入 | 匹配 | 评分 | 输出上限 |
| --- | --- | --- | --- | --- |
| SessionStart | 项目 | 全部 active 条目 | 无（确定性摘要：按 id 排序、无时间戳，保证跨会话前缀稳定） | ≤400 字 |
| UserPromptSubmit | prompt | keywords / commands / paths（从 prompt 提路径） | keyword +min(len,12)、command +5、path +6 | 2 条 |
| PreToolUse | tool_input | paths / commands（从工具参数提取） | path +6、command +6 | 2 条 |
| PostToolUse | tool_response | error_fingerprints（对输出做指纹匹配） | 无（命中即入选） | 1 条 |
| Stop | payload | — | 不入读路径，只入队 | — |

**匹配细节**：命令按词边界匹配（`pnpm test` 不会命中 `npm test`）；路径按目录前缀/后缀匹配，兼容中文全角冒号、顿号后的路径；指纹是规范化后的子串/正则集合。

**输出格式**：`{ "hookSpecificOutput": { "hookEventName": "<event>", "additionalContext": "<…>" } }`；未命中时不输出任何内容。

### 5.2 深查 `memory_search`（`consume/search.ts`）

```
query ─┬─► 分类路由（CATEGORY_LEXICON + SYNONYMS）─► 候选类别（1..4）
       │
       ├─► 条目打分（active 条目；每个查询词/同义词）：
       │      命中 triggers.keywords +4；标题命中 +3，否则正文命中 +1；
       │      命中 triggers.paths 或 commands +3；同义词权重 ×0.5
       │
       ├─► 候选截断：max(8, 2×limit) 条（默认 limit=5 → 10 条）
       │
       ├─► 短路阀：候选=1 或 第一名 ≥ 2×第二名 → strategy=short_circuit（0 LLM）
       │
       └─► 否则 Judge 精排（LLM，输入≤10 条）：相关性 ≥0.35 保留，按相关性排序
              └─ Judge 抛错/非 JSON → strategy=judge_fallback（保留词法序）
```

**分类路由**：四类各自维护词表（`CATEGORY_LEXICON`）与同义词（`SYNONYMS`）；查询包含词表项 +2、同义词命中 +1，有分数的类别按分降序全部列为候选（无任何命中则四类全选）。

返回 `SearchResult`：`strategy`、`routed_categories`、`candidate_count`、`reranked`、`tokens`、`latency_ms`、`items[]`（每条含 `sources[]` 来自 revisions）。

## 6. 写路径（沉淀）

### 6.1 入口

- `bootstrap [--k N]`：扫描 `$CODEX_HOME/sessions/**/*.jsonl`，按 mtime 取最近 N 个（默认 5）属于当前项目的会话，逐个沉淀；已在 `sessions` 表的跳过（`already_deposited`）。也可由 CLI `--cwd` 指定项目。
- `Stop`：去抖后以 `session_id` / `transcript_path` 定位会话（`transcript_missing` / `unreadable` / `parse_error` / `empty_transcript` 对应跳过原因，写入 `sessions_skipped`）。

### 6.2 Stage 1 确定性压缩（`deposit/stage1.ts`，纯函数）

不调用 LLM，把 Codex rollout JSONL 削成高信号「事实包」：

- 保留：最近 5 条用户消息、最近 4 条助手消息（各截断到 300 字，去重）；
- 命令：最多 12 条（命令截断 120 字），失败项写成 `cmd => FAILED (exit=N) :: <首个错误行，140 字内>`，成功项写成 `cmd => OK :: <输出首行，80 字内>`；失败输出压缩为至多 4 行关键行；
- 涉及文件：最多 15 个路径；Key Lines（用户要求/约束行 + 错误行）最多 12 条（各 240 字内）；
- 噪声剔除：噪声行过滤（进度条/重复日志等）、HTML/Shell 注入标记清洗、空白折叠；
- 返回 `{ text, stats: { original_chars, kept_chars, reduction_ratio } }`，压缩率写进 deposit 结果的 `stage1[]`。

**类别信号（`signals.ts`）**：`nav` 在事实包含 `## Files` / `## Commands` 时有证据；`convention` / `pitfall` / `recent` 用关键词正则（必须/禁止/不要、error/失败/根因、决策/重构/迁移/TODO 等）抽取证据行；每类最多 6 条证据，无证据即 `signal_active=false`。

### 6.3 四类局部 DAG（`deposit/stage2.ts`）

每个类别独立执行，彼此不共享 LLM 上下文（局部 DAG 而非整库重写）：

```
signal(category) ──无证据──► skipped: no_signal（0 次 LLM）
      │有证据
      ▼
   [1] extract   LLM：输入「该类收录/排除标准 + 现有条目(title/id) + 事实包」
                输出 { operations: [{op:create|update|invalidate, category, item_id?, title?, content?, triggers?, reason?}] }
      ▼
   validateOps：类型/枚举/长度（title≤120、content≤600、reason≤200）、category 必须匹配、create 需 title+content、update/invalidate 需 item_id
      ▼
   needsReconcile? ── 出现 update/invalidate / 同批重名 / 与现有 active 标题冲突 → [2] reconcile LLM 合并
      ▼
   [3] applyOps（确定性守卫，见 §7）
      ▼
   写 revisions + 更新 items + metrics + Markdown 渲染
```

- **Stage2 只有三个节点名**：`extract`、`reconcile`（可 skipped）、`applied` 统计；全部进 `CategoryTrace`。
- **失败隔离**：单个类别抛错只把该 trace 标记 `skipped: error: …` 并记 `job_errors`，其它类别继续。
- **幂等**：未处理完的会话不写 `sessions`；成功后 `sessions.deposit_count++`、记录 `transcript_hash`。

## 7. 防回滚守卫与状态机

### 7.1 条目状态

- `status`：`active` | `invalidated`（作废不删除，revisions 永远保留）
- `protection`：`0` 自动沉淀；`1` agent 纠偏（`memory_mutate`）；`2` 人工（Markdown 手改或 CLI `mutate`）
- `version`：每次更新 +1

### 7.2 applyOps 裁决表

| 尝试的 op | 目标状态 | 结果 | 守卫码 / 处理 |
| --- | --- | --- | --- |
| `create` 新标题 | — | 新建，protection=0，写 revision `create` | — |
| `create` 撞已有 active 标题（未保护） | active p=0 | 降级为 merge/update（合并 triggers，更新 content） | — |
| `update` | protection ≥1 | **拒绝** | `blocked_protected` |
| `invalidate` | protection ≥1 | **拒绝** | `blocked_protected` |
| `update` / `invalidate` | 不存在或跨项目 | **拒绝** | `missing_item` |
| 任意 op 想复活 | status=invalidated | **拒绝** | `blocked_resurrect` |
| `update` 撞已作废条目 | invalidated | **拒绝**（不复活） | `blocked_resurrect` |
| 任意 op 想作废已作废 | invalidated | 幂等跳过，计 `skipped` | — |

守卫命中：`trace.guards.push(code)`，`totals.guards++`，同时写进 revision reason 供审计。**所有 op 最终都必须经过此表**——不允许其他代码路径直接改 items 绕过守卫（MCP `memory_mutate` 走 `store` 的受控方法，不经过 applyOps，但同样只改 status/protection，且必须带 reason）。

### 7.3 protection 升级与降级

- `0 → 1`：agent 调 `memory_mutate`（update/invalidate）或 CLI `mutate --actor agent`（默认 agent）。
- `0/1 → 2`：人改 Markdown 被 sync 检测到，或 CLI `mutate --actor human`。
- **不降级**：没有任何路径会把 protection 改小；要"解锁"只能新建条目或人显式改。

## 8. Markdown 视图与手改回填（`markdown.ts`）

**渲染格式**（每类一文件，条目用 HTML 注释锚点包裹，保证可被程序解析回填）：

```markdown
# 01 · 代码导航与系统脉络

> Smarter Memory 自动维护 · 可直接手工编辑（手工修改会回填到真源并锁定，自动沉淀不会覆盖）

<!-- sm:meta project="p_xxxx" category="nav" -->

<!-- sm:item {"id":"p_xxxx:nav:abc123","protection":0,"status":"active"} -->
## <title>
<content>
---
- 触发路径: `src/...`（按需出现 触发命令 / 触发关键词 / 错误指纹）
- 溯源: source=bootstrap session=<id> action=create @ 2026-12-25T...
<!-- /sm:item -->
```

作废条目统一收进文件末尾的 `## 已作废（不再召回）` 分组；`sm:meta` 块与正文里的 `<!--` 会被转义（`‹!--`），防止误关闭锚点。

**回填（sync）流程**：`syncAllMarkdown(store, cfg, projectKey)`（`markdown.ts`）：

1. 读文件 → `sha256` 与 `md_files.last_hash` 比对；相同跳过。
2. `parseMarkdownBlocks` 解析 `sm:item` 块（meta JSON + `## 标题` + 到 `---` 的正文）；没有锚点的内容被忽略，不改库。
3. 与库里对比（`source=human_markdown`，保护级别一律升到 2）：
   - 锚点 id 存在且标题/正文/status 被改 → 更新条目，写 revision `human_edit` 或 `human_status`，`metrics.markdown_human_edits++`；
   - 出现新锚点（id 符合 `itm_[a-z0-9]{4,32}` 且库里没有）→ 新建条目（action `human_create`）；
   - active 条目在文件中消失 → 标记 invalidated（action `human_delete`，reason `deleted in markdown`）；
   - 没有 `sm:item` 锚点的自由文本不会入库。
4. 回填完成后再 `writeAllMarkdown` 规范化写回并更新 `md_files`；有改动时记一条 `markdown_human_edit` 指标。

**触发点**：daemon 的 `status`、`memory_mutate` 之后、`sync` 命令、以及每次沉淀 apply 前后（`engine.ts` apply 前 `syncAllMarkdown`，写完后 `writeAllMarkdown`）。因此手改不需要重启 daemon，下一次任意同步即生效。

## 9. LLM 通道（`llm/`）

| 组件 | 作用 |
| --- | --- |
| `codex-config.ts` | 解析本地 `$CODEX_HOME/config.toml`（`model` / `model_provider` / `[model_providers.<id>]` / `openai_base_url` / `env_key` / `auth`）与 `auth.json`，供 `doctor`、`status`、TUI 展示本地 provider 与就绪状态 |
| `runner.ts` | `LLMRunner` 接口：`run({purpose, system, prompt, outputSchema}) → {json, usage, duration_ms, channel, model}` |
| `codex-runner.ts` | 组装 `codex exec` 参数、探测能力、解析 JSONL 输出、抽取 usage |
| `mock-runner.ts` | 确定性假实现：按 prompt 特征返回固定 ops，供单测/E2E/demo 离线使用 |
| `index.ts` | `createRunner(cfg)`：`mock` → MockRunner；`codex`（默认）与 `auto` → CodexRunner（当前实现二者同路径，无可用性探测） |
| `prompts.ts` | 四类 System/提取/Reconcile 提示词与 JSON Schema |

**CodexRunner 调用方式**：

```
codex exec --json --ephemeral --disable hooks --sandbox read-only \
  --output-schema <temp-schema.json> \
  [--no-read-memories  |  -c features.memories=false] \
  [-m <CODEX_MODEL>] \
  "<system + prompt>"   （prompt 经由 stdin 传入）
```

- 子进程环境显式带 `CODEX_HOME=cfg.codexHome`（优先 `SMARTER_MEMORY_CODEX_HOME`，否则 `CODEX_HOME`/`~/.codex`），因此天然继承用户本地 `config.toml` 的 provider（官方登录、`openai_base_url` 或自定义 `[model_providers.<id>]` 网关）与 `auth.json`；`auth.command` 等由 Codex CLI 自行执行。
- 能力探测：先试 `--no-read-memories`，不支持则退回 `-c features.memories=false`（`detectCodexCaps`）。
- `--ephemeral` 不写会话历史；`--disable hooks` 不触发 Hook；`--sandbox read-only` 只读；子进程带 `SMARTER_MEMORY_INTERNAL=1`。
- 超时 `CODEX_TIMEOUT_MS`（默认 180 s）；非零退出/非 JSON 输出 → 抛错，由调用方降级（Judge → `judge_fallback`；沉淀 → 本次类别失败）。
- `usage` 从 JSONL 事件里提取 `input_tokens` / `output_tokens`；缺失时按字符估算（`estimateTokens`）用于 Stage1/usage 记账。

## 10. 成本四杠杆

| 杠杆 | 机制 | 代码位置 | 计量字段 |
| --- | --- | --- | --- |
| 0-LLM 读路径 | Hook 与深查的路由/打分都是本地词法 | `consume/*` | `hook.serv_ms`、`search.latency_ms` |
| 写前确定性压缩 | Stage1 先削掉 ≥70% 原始轨迹 | `deposit/stage1.ts` | `stage1[].reduction_ratio` |
| 局部 DAG + 无信号跳过 | 四类独立、无证据类不调 LLM、reconcile 条件触发 | `deposit/stage2.ts` | `categories[].nodes`、`totals.llm_calls` |
| 短路阀 + 阈值 | 候选唯一/分差 2 倍直接返回；Judge 只对歧义候选、<0.35 丢弃 | `consume/search.ts` | `strategy`、`reranked`、`tokens` |

## 11. 代码结构

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| 配置 | `config.ts` | 读环境变量 + 默认值，派生路径与 key |
| 类型 | `types.ts` | 领域类型 + `CATEGORY_META`（四类的 file/index/title/goal/admit/deny） |
| 协议 | `protocol.ts` | Daemon RPC 请求/响应类型、`StatusResult` 等 |
| 存储 | `store/schema.ts`, `store/store.ts` | 建表迁移；items/revisions/sessions/jobs/metrics 的 CRUD |
| 项目解析 | `project-resolver.ts` | 读 Codex state DB / 会话 JSONL → project_key |
| 会话读取 | `session-reader.ts` | 解析 rollout JSONL → 用户/助手消息、命令、文件、失败判定 |
| 信号 | `signals.ts` | 类别信号检测：从事实包抽取每类证据行，决定该类别 DAG 是否启动 |
| 压缩 | `deposit/stage1.ts` | 确定性压缩 |
| 沉淀 | `deposit/stage2.ts`, `deposit/engine.ts` | 类别 DAG、守卫 apply、bootstrap/Stop 编排 |
| LLM | `llm/*` | Runner 接口、Codex/Mock 实现、提示词 |
| 本地 Codex 配置 | `codex-config.ts` | 解析本地 provider/model/base_url/auth，展示给 doctor/status/TUI |
| 自检 | `doctor.ts` | `collectDoctorChecks`：环境/安装/本地 provider 检查（CLI doctor、TUI 引导与状态页共用） |
| TUI | `tui/*` | 交互界面：首次引导（一次性冷启）、概览、记忆查看/编辑/作废/同步、检索、状态、维护 |
| 消费 | `consume/matcher.ts`, `push.ts`, `search.ts` | 词法匹配、轻推评分、三段深查 |
| Markdown | `markdown.ts` | 渲染、解析、同步回填 |
| Daemon | `daemon/server.ts`, `client.ts`, `entry.ts` | Socket 服务、RPC 路由、job worker；客户端连接/懒启动 |
| 外壳 | `shell/hook.ts`, `shell/mcp.ts` | Hook 入口（fail-open）、MCP stdio 服务器 |
| Codex skill | `skills/smarter-memory/SKILL.md` | 随包分发的用户级 Agent Skill（`install` 复制到 `~/.agents/skills`；指导 memory_search/mutate 与用户引导） |
| 安装 | `installer.ts` | hooks.json / config.toml / 用户级 Codex skill 幂等安装、dry-run 与精确卸载（manifest 备份/恢复） |
| CLI | `cli.ts` | 全部子命令（含 `tui`、`doctor`、`bootstrap`） |
| 版本 | `version.ts` | 版本号唯一来源（`package.json` 同步） |

## 12. 已知限制

- **并发**：单 daemon 串行处理请求；LLM 调用期间新 Hook 请求仍会被处理（异步），但对同一项目的写操作是串行 job。
- **Windows**：使用 Unix Socket，Windows 未支持。
- **Judge 与 reconcile**：依赖 Codex CLI 的输出遵循 JSON Schema；`codex` 不可用或无额度时写路径降级为「本次沉淀失败」，读路径不受影响。
- **state DB schema 探测**：Codex 的 `state_*.sqlite` 表结构靠列名启发式识别，Codex 升级改表名时可能回退到 `p_default`。
- **条目规模**：V1 不做全库摘要/压缩（无「记忆整理器」），长期使用后需要人工 `clear` 或后续版本引入治理。
- **M4 评测基础设施**：已落地 `eval/`（SWE-Bench-CL 加载/pin、三条件隔离环境、本地 Codex config / openai / anthropic / mock、mini 与 codex agent、两种 grader、CL 指标与报告）；真实 LLM 实跑与官方 Docker 判分依赖外部条件（`codex login`/API key、Docker、swebench 包）。`eval/` 隔离 `CODEX_HOME` 时会继承用户本地 `config.toml` 的 provider/model（只安全合并 `[features].memories`）并复制本地 `auth.json`；`provider.type=codex` 走本地配置解析出的 OpenAI 兼容通道（mini agent，要求 `env_key`/API key；`wire_api=responses` 时不支持 chat/completions 的网关应改用 `agent.type=codex`）。
- **TUI**：终端交互最小尺寸建议 `80×24`（硬下限 `50×14`）；无鼠标/无多窗口；Windows 同样不支持。
- **会话/项目映射**：`onboarding_status` 的 `current_project` 按传入 `cwd` 实时解析；引导完成态是本机一次性标记，不按项目重复强制。
- **`SMARTER_MEMORY_DEBUG`**：配置里有字段，但当前版本没有实际日志开关消费它（预留）。

## 13. 扩展点

| 想加什么 | 动哪里 |
| --- | --- |
| 新 Hook 事件 / 新宿主适配 | `shell/hook.ts` 事件归一化 + `installer.ts` 的 `HOOK_EVENTS` + `consume/push.ts` |
| 新 MCP 工具 | `shell/mcp.ts` 的 `TOOLS` + `tools/call` 路由 + `daemon/server.ts` 对应 RPC |
| 新 TUI 页面 / 表单 | `tui/types.ts`（Tab/FormMode）→ `tui/selectors.ts`/`render.ts` → `tui/app.ts` 的 `onMainKey`/`switchTab`；业务能力先走 daemon RPC |
| 新记忆类别 | `types.ts` `CATEGORIES`/`CATEGORY_META` + `markdown.ts` 文件名 + `prompts.ts` + `signals.ts`（会牵涉大量枚举，V1 有意固定四类） |
| 换 LLM 通道 | 实现 `LLMRunner` 接口并在 `llm/index.ts` 注册 |
| 评测接入 | 消费 `metrics` 表与 `revisions` 表；参考 [evaluation.md](./evaluation.md) |