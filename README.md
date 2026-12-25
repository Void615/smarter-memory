# Smarter Memory

> 面向 Codex 的轻量、可插拔、可溯源、可自愈的**本地业务记忆层**（V1 原型，M1–M3）。
> 不改 `AGENTS.md` / `CLAUDE.md`，不替换 Codex Native Memory，不依赖任何云端服务 —— 数据全部留在本机。

Smarter Memory 在 Codex 与会话之间维护一层**项目级业务记忆**：把分散在历史会话里的代码导航、业务约定、踩坑经验与近期决策，沉淀成结构化、带触发条件、带溯源的条目；在后续会话里用 **0-LLM 的轻触达**把最相关的记忆主动推到模型眼前，需要深挖时再通过 MCP 工具做**三段式深查**。模型纠正过的结论会被**保护锁**锁住，旧会话的再次沉淀不会把它回滚。

---

## 目录

- [快速开始](#快速开始)
- [它解决什么问题](#它解决什么问题)
- [总体架构](#总体架构)
- [记忆模型：四类结构化记忆页](#记忆模型四类结构化记忆页)
- [读路径：轻推（Push）+ 深查（Pull）](#读路径轻推push--深查pull)
- [写路径：两阶段沉淀 + 局部 DAG](#写路径两阶段沉淀--局部-dag)
- [自愈：四级保护锁与防回滚守卫](#自愈四级保护锁与防回滚守卫)
- [人类可读视图：Markdown 同步与手改回填](#人类可读视图markdown-同步与手改回填)
- [CLI 参考](#cli-参考)
- [Hook 契约（5 个事件，全 0-LLM，Fail-open）](#hook-契约5-个事件全-0-llmfail-open)
- [MCP 契约（仅两个工具）](#mcp-契约仅两个工具)
- [LLM 通道：codex exec + Mock 双 Runner](#llm-通道codex-exec--mock-双-runner)
- [成本四杠杆](#成本四杠杆)
- [配置（环境变量）](#配置环境变量)
- [数据目录与文件格式](#数据目录与文件格式)
- [评测口径（3×3）](#评测口径33)
- [测试](#测试)
- [已知限制](#已知限制)
- [路线图](#路线图)

---

## 快速开始

要求：**Node.js ≥ 22.5**（使用内置 `node:sqlite`，零原生编译、零运行时依赖）、Codex CLI（用于 `codex exec` 通道；离线可用 `SMARTER_MEMORY_LLM=mock`）。

```bash
# 1) 安装（npm 版）
npm install -g smarter-memory

# 或从源码构建
npm install && npm run build && npm link

# 2) 注册到 ~/.codex（增量写入 hooks.json + config.toml，可一键还原）
smarter-memory install
# Codex 要求手动信任新 hook：运行 `codex` 后输入 `/hooks` 确认

# 3) 冷启动：从最近 k 个历史会话沉淀四类记忆
smarter-memory bootstrap --k 5

# 4) 看状态 / 看条目 / 搜索
smarter-memory status
smarter-memory list --category convention
smarter-memory search "缓存失效 怎么处理"

# 5) 卸载（精确还原 hooks.json / config.toml 到你安装前的样子）
smarter-memory uninstall
```

也可以不安装，直接以 CLI/脚本方式体验：

```bash
export SMARTER_MEMORY_LLM=mock          # 离线确定性 Mock Runner
export SMARTER_MEMORY_HOME=/tmp/sm-home # 隔离数据目录
export SMARTER_MEMORY_CODEX_HOME=/tmp/sm-codex
node dist/cli.js install --codex-home "$SMARTER_MEMORY_CODEX_HOME"
node dist/cli.js bootstrap --k 3 --cwd /path/to/your/repo
```

---

## 它解决什么问题

Codex 每次会话都是"失忆"的：历史会话里的踩坑、约定、决策不会自动变成下一次可用的经验；把它们写进仓库文档又重、又容易过期、又会被代码改动作废。Smarter Memory 的设计目标：

| 原则 | 含义 |
| --- | --- |
| **不侵入** | 不修改 `AGENTS.md` / `CLAUDE.md` / 仓库文档；不强制关闭 Codex Native Memory；与其共存 |
| **本地优先** | 单机、单用户、单项目作用域；无云端、无多人、无多分支合并 |
| **精确触达** | 默认静默；只在命中触发条件时推**极短**提示（≤ 2 条），宁可不推也不硬塞 |
| **可溯源** | 每条记忆都带 `source` / `session_id` / `action` / 时间 的修订轨迹，`sources` 随搜索结果返回 |
| **可自愈** | Agent 纠正 / 人类手改的条目会被加锁，后续沉淀永远不能回滚它们 |
| **省钱** | 读路径 0-LLM；不破坏 Prompt Cache；写前做确定性压缩；LLM 只在按需时调用 |

**真相优先级**：`当前代码现实 > 用户显式指令 > 业务记忆`。记忆只是线索，不是圣旨 —— 因此条目内容要求带文件路径/命令/错误指纹，方便模型自己复核。

**异常兜底**（全部静默、不阻塞会话）：

- 没有历史会话 → 返回显式空摘要，不做任何事；
- 不在任何项目目录里 → 落到 `default` 伪项目；
- 无高置信命中 → 返回显式空结果，不硬塞弱相关内容；
- daemon 不在 / 超时 → Hook 直接 fail-open（exit 0），Stop 事件 spool 落盘，daemon 拉起后补做；
- 与 Codex Native Memory 共存 → 我们的 `codex exec` 子进程显式隔离并禁用原生记忆，不污染也不被污染。

---

## 总体架构

```
┌───────────────────────── Codex 进程 ─────────────────────────┐
│  hooks.json (5 events)                        MCP server      │
└───────┬───────────────────────────────────────────┬───────────┘
        │ 极薄 Hook Bridge（stdin JSON → Unix socket，预算 10–25ms）│ 极薄 MCP Bridge（stdio JSON-RPC）
        ▼                                           ▼
┌──────────────────────── 本地 Daemon（懒启动 / 单实例 / 空闲退出）───────────────────────┐
│  Hook 处理器（0-LLM，Push）        MCP 处理器（memory_search / memory_mutate）           │
│  任务队列（Stop → 防抖 → 串行 worker）  兜底 spool 重放  计量 metrics                   │
│  ┌──────────────────┐   ┌────────────────────────────┐   ┌──────────────────────────┐  │
│  │ 读路径 Consume    │   │ 写路径 Deposit              │   │ 视图 Markdown Sync       │  │
│  │ 匹配器 + 短路阀   │   │ Stage1 确定性压缩 → 四分类   │   │ 04 个 .md ⇄ SQLite 真源  │  │
│  │ 仅歧义时 Judge    │   │ 局部 DAG → 防回滚守卫        │   │ 手改回填 + protection=2  │  │
│  └──────────────────┘   └────────────────────────────┘   └──────────────────────────┘  │
│  SQLite 真源（node:sqlite）   LLMRunner 抽象（codex exec │ mock）                        │
└──────────────────────────────────────────────────────────────────────────────────────────┘
        │ 只读                                                  │ 只读
        ▼                                                       ▼
  ~/.codex/state_<N>.sqlite (projects / project_roots / threads)   ~/.codex/sessions/*.jsonl
```

- **极薄接入壳**：`shell/hook.js` 与 `shell/mcp.js` 是独立短命进程，只做参数归一化 + Unix Socket 转发；所有逻辑都在 daemon。
- **懒启动 / 单实例 / 空闲退出**：任何 CLI / Hook / MCP 调用发现 daemon 不在都会自动拉起；daemon 单实例（pid 文件 + socket ping 竞争）；无流量 `idleTimeoutMs`（默认 60s）后自行退出，清理 socket/pid。
- **Unix Socket JSON-RPC**：newline-delimited JSON，`{id, method, params}` → `{id, ok, result|error}`；路径位于 `$TMPDIR/sm-<sha1(home)[:12]>.sock`（避免 108 字节长度限制），`chmod 600`。
- **零原生编译**：唯一持久化依赖是 Node 22 内置 `node:sqlite`。

### 代码结构

```
src/
├── cli.ts                # 统一 CLI（bin: smarter-memory）
├── config.ts             # 环境变量 → AppConfig（每次调用重新读取）
├── installer.ts          # install / uninstall / installStatus（增量、幂等、可还原）
├── markdown.ts           # Markdown 视图渲染、解析、手改回填与锁定
├── project-resolver.ts   # 只读对齐 Codex state DB / sessions/*.jsonl
├── session-reader.ts     # transcript 解析（Codex rollout / 通用格式）
├── signals.ts            # 四类信号的确定性正则
├── store/                # SQLite schema + Store 数据访问层
├── deposit/              # Stage1 压缩、Stage2 局部 DAG + 守卫、沉淀引擎
├── consume/              # 匹配器、轻推（Push）、三段深查（Pull）
├── llm/                  # LLMRunner 接口、prompts、CodexRunner、MockRunner
├── daemon/               # Unix Socket 服务端、客户端、入口
└── shell/                # hook.ts / mcp.ts（极薄接入壳）
test/                     # 21 个单测 + 15 步端到端测试（node:test）
```

---

## 记忆模型：四类结构化记忆页

每个项目固定四类记忆页（同时对应 4 个 Markdown 视图）：

| 类别 | Markdown 文件 | 记什么 | 典型触发方式 |
| --- | --- | --- | --- |
| `nav` 代码导航 | `01-navigation.md` | 模块入口、关键文件、常用命令、系统主链路 | 命中路径 / 命令 |
| `convention` 业务约定 | `02-conventions.md` | 显性规范与**隐性约束**（"必须 / 禁止 / 不要 / 不得 / 约定"） | 命中关键词 / 命令 / 路径 |
| `pitfall` 踩坑经验 | `03-pitfalls.md` | 失败现象、根因、避坑方法（含**负向知识**：此路不通） | 命中错误指纹 / 路径 / 命令 |
| `recent` 近期动态 | `04-recent.md` | 最近的决策、取舍、重构、待办 | 命中关键词 |

每条条目（Item）包含：

```ts
{
  id: "itm_a1b2c3d4e5",
  category: "convention",
  title: "约定 · 缓存失效必须走 version 字段",
  content: "缓存失效必须通过 version 字段校验后软删除，禁止物理 delete。",
  triggers: {                      // 触发条件：决定它何时被召回
    paths: ["src/cache/store.ts"], //  路径（精确 / 目录前缀 / glob / 绝对路径结尾）
    commands: ["npm test"],        //  命令（按命令词边界匹配）
    keywords: ["缓存失效", "version"],  // 关键词
    error_fingerprints: ["assertionerror: expect(exportorder) toequal expected"] // 归一化错误指纹（去数字/地址/空白）
  },
  status: "active",                // active | invalidated（作废但保留，永不自动复活）
  protection: 0,                   // 0 自动 / 1 Agent 纠正 / 2 人类
  version: 3,
  use_count: 2, last_used_at: 1710000000000
}
```

**触发条件不是关键词堆砌，而是召回路由**：每条记忆的 `triggers` 由沉淀阶段从证据里提取（踩坑命令、报错指纹、涉及路径），读路径完全基于它们做确定性匹配。

---

## 读路径：轻推（Push）+ 深查（Pull）

### 1）轻推：5 个 Hook，默认静默，全 0-LLM

| Hook | 行为 | 预算 |
| --- | --- | --- |
| `SessionStart` | 注入**稳定摘要**：项目名 + 各类条目计数 + 代表性标题（无时间戳、按 id 固定排序，保证 Prompt Cache 命中） | 25ms |
| `UserPromptSubmit` | 按 `keywords / commands / paths` 打分取 top2，命中则推极短 hint | 20ms |
| `PreToolUse` | 按工具输入的 `paths / command` 匹配，取 top2 | 15ms |
| `PostToolUse` | 仅按 `error_fingerprints` 命中（归一化后包含），只推 1 条 | 10ms |
| `Stop` | **只入队**，立即返回；daemon 侧防抖 + 串行 worker 异步沉淀 | 10ms |

- **会话级去重**：`pushes(session_id, hook_event, item_id)` 唯一键；同一会话同一事件同一条目最多推一次（无 `session_id` 不去重）。
- **Hint 格式极短**（每条一行，带类别前缀）：

```
<smarter-memory-hint>
- [约定] 约定 · 缓存失效必须走 version 字段: 缓存失效必须走 version 字段，禁止直接 delete key。
</smarter-memory-hint>
```

- **SessionStart 摘要**（≤ `digestMaxChars`，默认 400 字符）：

```
<smarter-memory project="demo-repo">
导航: 代码导航 · src/cache/store.ts
约定(2): 约定 · 缓存失效必须走 version 字段，禁止直接 d…
避坑(2): 避坑 · AssertionError: expect(ex…
动态(2): 近期动态 · 淘汰策略改为 LRU。
</smarter-memory>
```

### 2）深查：MCP `memory_search` 的三段式

1. **A. 语义分类路由（0-LLM）**：查询词 → 中英双语类别词典 + 同义词扩展 → 只扫描命中的类别页；没命中则全类扫描。
2. **B. 条目定位（0-LLM）**：关键词/同义词对 `keywords`（权重 4）、`title`（3）、`paths/commands`（3）、`content`（1）加权打分。
3. **C. 短路阀 + 精排（仅歧义时调 LLM）**：
   - 候选为空 → 显式空结果；
   - 候选只有 1 个，或 `top ≥ 2 × second` → **短路直接返回**（`strategy: "short_circuit"`，0 token）；
   - 否则调 Judge 精排（`strategy: "judge"`），`relevance < rerankMinRelevance(0.35)` 的条目被过滤；Judge 失败降级为词法序（`strategy: "judge_fallback"`），不阻塞调用方。

返回值总带 `item_id` 与 `sources`（溯源链），并记录 `mark_item_used`（`use_count / last_used_at`）。

---

## 写路径：两阶段沉淀 + 局部 DAG

### 冷启动 `bootstrap`

1. 只读解析 Codex 状态：`state_<N>.sqlite`（取 N 最大且可读的一个）中的 `projects / project_roots / threads`；`cwd` 命中某个 `project_root` → 该项目；通过 `sessionId` 命中 `threads.project_id` → 该项目；否则落 `default` 项目（`p_default`）。
2. 取该项目最近 `k` 个未归档会话（`recency` 降序，检查 transcript 文件存在；无 state DB 时降级扫描 `sessions/*.jsonl` 的 `session_meta`）。
3. 逐会话 `readTranscript → Stage1`；sha256(sessionId) 去重，已沉淀过的会话直接跳过（0 LLM）。
4. 按类别聚合：只有命中信号（正则确定性判定）的类别才进入 LLM；每类跑局部 DAG（`extract → [reconcile] → applyOps`）。

### Stage 1 — 确定性清洗压缩（0-LLM，纯函数）

`buildFactPack(events)` 把原始 transcript 压成结构化 fact pack：

- 剥离 70–85% 的臃肿工具输出（噪声行过滤 + 保留头部 + 预算截断），保留 `FAILED (exit=N) :: 错误首行`；
- 输出固定五段：`User Requests / Assistant Notes / Commands / Files / Key Lines`；
- 过滤一切包含 `<<<` / `>>>` 的行（防 prompt 注入伪造边界标记）；
- 同输入必定同输出（可重放、可测试）。

### Stage 2 — 四分类局部 DAG

- **extract 节点**（每类一次）：输入 fact pack + 该类已有条目摘要，输出 `{operations: [{op: create|update|invalidate|merge, ...}]}`，强制 JSON Schema；
- **reconcile 节点**（条件触发）：仅当出现非 create 操作、create 标题撞已有 active 条目、或一次输出多个 create 时才追加一轮 reconcile 合并；
- **apply 节点**（纯确定性，0-LLM）：走防回滚守卫（见下节），写 `revisions`、`metrics`，刷新 4 个 Markdown 视图。

所有 LLM 调用都经 `callLLM()` 统一记 `llm_call` 计量（tokens / latency / 用途 / 所属节点）。

---

## 自愈：四级保护锁与防回滚守卫

`protection` 字段决定一条记忆是否允许被自动沉淀修改：

| 值 | 来源 | 含义 |
| --- | --- | --- |
| `0` | 自动沉淀 | 可被后续 update / merge / invalidate |
| `1` | Agent 纠正（MCP `memory_mutate`） | 自动沉淀**不可覆盖、不可作废、同标题不可重建** |
| `2` | 人类（CLI `mutate` / 手改 Markdown） | 最高锁，同上 |

`applyOps` 的确定性守卫（结果记入 `guards`）：

- `blocked_protected:<id>`：create 同标题 / update / invalidate 撞到 `protection > 0` 的 active 条目 → 跳过；
- `blocked_resurrect:<id>`：create 撞到**已作废**的同标题条目 → 跳过（作废结论永不复活，除非人类再手工新建）；
- `missing_item:<id>`：update / invalidate 指向不存在的条目 → 跳过；
- 无保护的同标题 create → 自动降级为 update/merge。

> 设计含义：模型在任务中确认"旧结论错了 / 已过时"后调用 `memory_mutate`；以后任何包含旧结论的历史会话再次沉淀，都不会把它改回去 —— 这就是"Agent 自主纠偏防回滚"。

---

## 人类可读视图：Markdown 同步与手改回填

SQLite 是唯一真源；每个项目在 `$SMARTER_MEMORY_HOME/projects/<project_key>/` 下同步 4 个 Markdown 文件供人直接查看/编辑：

```
<!-- sm:item {"id":"itm_a1b2c3d4e5","protection":0,"status":"active"} -->
## 约定 · 缓存失效必须走 version 字段
缓存失效必须走 version 字段，禁止直接 delete key。
---
- 触发关键词: 缓存失效, version
- 溯源: source=bootstrap session=sess-2 action=create @ 2026-12-25T01:00:00.000Z
<!-- /sm:item -->
```

- **回填**：每次写前（status / 沉淀 / mutate）都会对比 `md_files.last_hash`；检测到磁盘文件被手改 → 解析块 → 回填 SQLite：改标题/正文/状态记 `human_edit` / `human_status` 并 `protection = 2`；删块记 `human_delete`（作废、protection 2）；新增合法块（`itm_*`）记 `human_create`（protection 2）；随后重写规范视图。
- 作废条目统一收纳到文件末尾的 `## 已作废（不再召回）` 段落，便于审计。
- 标题/正文里的 `<!--` `-->` 会被安全替换，避免破坏块标记。

---

## CLI 参考

```
smarter-memory <command> [options]      # 所有命令支持 --json
setup:      install [--codex-home DIR] [--dry-run] | uninstall | doctor
memory:     bootstrap [--k N] [--cwd DIR] | status | list [--category C] [--all] [--cwd DIR]
            show <item_id> | search <query> [--limit N] [--cwd DIR]
            mutate <item_id> --action update|invalidate [--title T] [--content C] [--triggers JSON] --reason R
            sync [--cwd DIR] | clear [--cwd DIR] --yes
control:    disable | enable | daemon start|stop|status | version | help
```

示例：

```bash
smarter-memory list --category pitfall --all --json
smarter-memory show itm_a1b2c3d4e5
smarter-memory mutate itm_a1b2c3d4e5 --action update \
  --content "（修正）缓存失效必须通过 version 字段校验后软删除，禁止物理 delete。" \
  --reason "评审确认，旧结论会误删 KV"
smarter-memory daemon status && smarter-memory daemon stop
```

`install` 行为（增量、幂等、可还原）：

- `~/.codex/hooks.json`：向 5 个事件数组各追加一条 `{matcher: ".*", hooks: [{type: "command", command: "\"<node>\" \"<dist/shell/hook.js>\" <Event>", timeout: 10, statusMessage: "smarter-memory"}]}`；**保留**用户已有的其它 hook 与顶层字段；重复安装不产生重复项。
- `~/.codex/config.toml`：追加受管块 `# >>> smarter-memory (managed) >>> … [mcp_servers.smarter-memory] command=… args=[…] … # <<< smarter-memory (managed) <<<`。
- 清单 `$SMARTER_MEMORY_HOME/install-manifest.json` 记录安装前的原始状态（文件是否存在、原有事件 key、config 哈希），**重复安装不会覆盖首次安装的原始状态**；`uninstall` 据此精确还原：删除我方条目与受管块、删掉我方新建且已空的 event key、若原文件不存在且已清空则删除文件。

---

## Hook 契约（5 个事件，全 0-LLM，Fail-open）

Command hook 协议（`hooks.json` 中 `type: "command"`）：

- **调用**：`node dist/shell/hook.js <Event>`，事件也可由 `SMARTER_MEMORY_EVENT` 或 stdin 的 `hook_event_name` 给出（兼容 kebab-case / snake_case）。
- **stdin**（全部可选，未知字段忽略）：`session_id`、`cwd`、`transcript_path`、`prompt` / `user_prompt`、`tool_name`、`tool_input` / `toolInput`、`tool_response` / `toolResponse`。
- **stdout**：仅当命中且非 Stop 时输出一行 JSON：

```json
{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"<smarter-memory-hint>…</smarter-memory-hint>"}}
```

无命中 / 未命中任何条目 → **不输出任何内容**（不写空串、不写 `{}`）。

- **预算**：SessionStart 25ms / UserPromptSubmit 20ms / PreToolUse 15ms / PostToolUse 10ms / Stop 10ms（可通过环境变量调整）；daemon 未起时 socket 连接会立即失败并 fail-open。
- **Fail-open**：任何异常（daemon 不在、超时、坏 JSON、socket 错误）都静默 exit 0；daemon 不在时桥接器会异步拉起 daemon，`Stop` 事件额外写入 `$SMARTER_MEMORY_HOME/spool/<ts>-<pid>.json`，daemon 启动时重放，保证不丢沉淀。
- **递归守卫**：`SMARTER_MEMORY_INTERNAL=1`（由 LLMRunner 注入子进程 env）时 Hook / MCP 直接退出，杜绝 `codex exec` 子进程再次触发我们。
- **禁用**：存在 `$SMARTER_MEMORY_HOME/disabled` 时 Hook / MCP / daemon 全部静默退出（`smarter-memory disable` / `enable`）。

---

## MCP 契约（仅两个工具）

MCP server 由 `config.toml` 的 `[mcp_servers.smarter-memory]` 注册（stdio，newline-delimited JSON-RPC 2.0，手写实现、无 SDK 依赖）：

- `initialize` → 回显请求的 `protocolVersion`（缺省 `2025-06-18`），`capabilities.tools`，`serverInfo: {name: "smarter-memory", version}`；
- `ping` → `{}`；通知类消息（无 `id`）不回复；
- 未知 method → `-32601`；未知 tool → `-32602`；
- `tools/call` 结果包成 MCP 标准 `{content: [{type: "text", text: <pretty JSON>}], isError}`。

### 工具 1：`memory_search`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `query`（必填） | string | 自然语言查询 |
| `limit` | integer 1–20 | 返回上限（默认 5） |
| `cwd` | string | 项目工作目录（默认 MCP 进程 cwd） |
| `session_id` | string | 当前 Codex 会话 id |

返回 `SearchResult` JSON：`strategy (empty|short_circuit|judge|judge_fallback)`、`routed_categories`、`candidate_count`、`reranked`、`tokens {input, output}`、`latency_ms`、`result_count`、`items[] {id, category, title, content, triggers, status, protection, updated_at, score, relevance?, sources[]}`。

### 工具 2：`memory_mutate`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `item_id`（必填） | string | 来自搜索结果 |
| `action`（必填） | `update` \| `invalidate` | 纠偏更新 / 作废 |
| `reason`（必填） | string | 为什么旧结论错误/过时 |
| `title` / `content` / `triggers` | — | update 时至少给一个 |
| `cwd` / `session_id` | string | 上下文 |

Agent 调用 → `actor=agent`，`protection = 1`，`revision.action = agent_update|agent_invalidate`。

---

## LLM 通道：codex exec + Mock 双 Runner

`LLMRunner` 是唯一抽象点（`{run(req) → {json, raw, usage, model, duration_ms, channel}}`），由 `SMARTER_MEMORY_LLM` 选择：

| 值 | Runner | 说明 |
| --- | --- | --- |
| `codex`（默认） | `CodexRunner` | 复用本机 `codex login`，调用 `codex exec` 一次一个请求 |
| `mock` | `MockRunner` | 离线确定性启发式（不联网、不花钱，用于测试/演示） |
| `auto` | 同上按 codex 可用性 | 当前实现回落为 codex 通道语义 |

**CodexRunner 的隔离参数**（递归与副作用安全的关键）：

```
codex exec --ephemeral --disable hooks --sandbox read-only \
  --output-schema <tmp schema.json> --json \
  (--no-read-memories | -c features.memories=false)  # 有该 flag 用前者，旧版回退后者
  [--skip-git-repo-check] [-m <model>] <prompt>
```

- 子进程 env 注入 `SMARTER_MEMORY_INTERNAL=1`（Hook/MCP 直接静默）；
- 读取 `--json` 事件流 `parseCodexJsonl`：取 `item.completed` 的 `agent_message` 文本 + `turn.completed` 的 `usage`；
- `--output-schema` 强制结构化 JSON（`DEPOSIT_OPS_SCHEMA` / `JUDGE_RERANK_SCHEMA`），失败时 `extractJsonFromText` 兜底截取第一个 `{…}`；
- 超时 `SMARTER_MEMORY_CODEX_TIMEOUT_MS`（默认 180s）kill 子进程并报错；ENOENT 给出可读错误。

**Prompt 防注入**：所有外部取回的文本都放进标签边界（`<<<FACT_PACK>>>…<<<END_FACT_PACK>>>`、`<<<OPS>>>`、`<<<QUERY>>>`、`<<<CANDIDATES>>>`），Stage1 已剥离含 `<<<`/`>>>` 的行，schema 里 `additionalProperties: false`。

**MockRunner 行为**（确定性，可作为契约测试替身）：

- `nav`：取 fact pack 前 3 个 Files + OK 命令生成「代码导航 · <首文件>」；
- `convention` / `recent`：取第一条匹配 `CONVENTION_RE` / `RECENT_RE` 的 Key Line，剥离"约定：/决定："前缀，标题 26/24 字截断，关键词按标点切成 ≤5 个；
- `pitfall`：取第一条 FAILED 命令，标题为错误首行，`error_fingerprints = normalizeErrorText(err)`；
- `reconcile`：原样回显待合并操作；`judge`：按查询 token 在候选文本中的覆盖率打分；token 估算 `ceil(chars/4)`。

---

## 成本四杠杆

1. **读路径 0-LLM**：5 个 Hook 与深查前两段完全是确定性匹配/打分；仅"多候选歧义"时才调一次小 Judge；单候选直接短路。
2. **守 Prompt Cache**：SessionStart 摘要无时间戳、按 id 固定排序、长度上限固定；同一会话重复请求字节级一致。提示只在命中时追加，平时不改变上下文。
3. **写前确定性压缩**：Stage1 纯函数先削掉 70–85% 的原始轨迹（本仓库 E2E fixture 实测 ≥70%），LLM 只看到高信号事实包；无信号类别不调用 LLM；按类局部 DAG 而非整库重写。
4. **局部 DAG 按需触发**：reconcile 只在存在冲突/多操作时追加；已沉淀会话 sha256 去重（包括重复 Stop）；judge 有无歧义短路阀；`metrics` 全链路记录（llm_calls / tokens_in / tokens_out / hooks / hook_hits / searches / deposits / mutations / markdown_human_edits / job_errors）。

---

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SMARTER_MEMORY_HOME` | `~/.smarter-memory` | 数据家（db、projects、spool、pid、log、disabled、manifest） |
| `SMARTER_MEMORY_CODEX_HOME` / `CODEX_HOME` | `~/.codex` | 只读对齐的 Codex 家目录；`install --codex-home` 可覆盖写入目标 |
| `SMARTER_MEMORY_SOCKET` | `$TMPDIR/sm-<hash>.sock` | Unix Socket 路径 |
| `SMARTER_MEMORY_LLM` | `codex` | `codex` \| `mock` \| `auto` |
| `SMARTER_MEMORY_K` | `5` | `bootstrap` 默认 k |
| `SMARTER_MEMORY_DEBOUNCE_MS` | `1500` | Stop 入队后的防抖等待（合并同会话连发） |
| `SMARTER_MEMORY_IDLE_TIMEOUT_MS` | `60000` | daemon 空闲退出时间 |
| `SMARTER_MEMORY_SEARCH_LIMIT` | `5` | 深查默认返回条数 |
| `SMARTER_MEMORY_RERANK_MIN` | `0.35` | Judge 精排最低相关度阈值 |
| `SMARTER_MEMORY_PUSH_MAX_ITEMS` | `2` | 单次轻推最大条数（PostToolUse 固定最多 1） |
| `SMARTER_MEMORY_DIGEST_MAX_CHARS` | `400` | SessionStart 摘要字符上限 |
| `SMARTER_MEMORY_HOOK_BUDGET_{SESSION_START,USER_PROMPT,PRE_TOOL,POST_TOOL,STOP}_MS` | `25/20/15/10/10` | 桥接器等待 daemon 的毫秒预算 |
| `SMARTER_MEMORY_START_WAIT_MS` | `2500` | CLI/MCP 拉起 daemon 的等待 |
| `SMARTER_MEMORY_CODEX_BIN` | `codex` | codex 可执行路径 |
| `SMARTER_MEMORY_CODEX_TIMEOUT_MS` | `180000` | 单次 `codex exec` 超时 |
| `SMARTER_MEMORY_CODEX_MODEL` | — | 透传 `-m <model>` |
| `SMARTER_MEMORY_DEBUG` | — | `1` 输出调试日志 |
| `SMARTER_MEMORY_INTERNAL` | — | 内部递归守卫，**不要手动设置** |

项目 key 规则：绑定 Codex 项目时 `p_<sha1(project_id)[:10]>`；无归属统一 `p_default`（名称 `default`）。无 state DB 时退化为 `p_<sha1(root)[:10]>` 的合成项目。

---

## 数据目录与文件格式

```
$SMARTER_MEMORY_HOME/
├── memory.db                 # SQLite 真源：meta / projects / items / revisions / sessions / pushes / jobs / metrics / md_files
├── projects/<project_key>/
│   ├── 01-navigation.md      # 人可读视图（可直接手改）
│   ├── 02-conventions.md
│   ├── 03-pitfalls.md
│   └── 04-recent.md
├── spool/*.json              # daemon 不在时 Stop 事件的落盘兜底
├── install-manifest.json     # 安装前原始状态，uninstall 精确还原用
├── daemon.pid / daemon.log
└── disabled                  # 存在即全局静音（disable/enable）
```

SQLite 表（摘要）：`projects`、`items(id, project_key, category, title, content, triggers JSON, status, protection, version, use_count, last_used_at, timestamps)`、`revisions(item_id, action, before_json, after_json, reason, session_id, source, created_at)`、`sessions(project_key, session_id, transcript_hash, deposited_at)`、`pushes(fingerprint PK)`、`jobs(kind, status, payload, error, …)`、`metrics(kind, project_key, tokens_in, tokens_out, latency_ms, detail JSON)`、`md_files(last_hash)`。

---

## 评测口径（3×3）

V1 原型内置了计量（`metrics` + `revisions` + `sources`），可直接支撑 PRD 中的 3×3 评测矩阵：

| 维度 | 说明 | 采集方式 |
| --- | --- | --- |
| **效果** | 任务成功率 / 踩坑重复率 / 约定遵守率 | 主评测 **SWE-Bench-CL**；专项 **DreamBench-SWE**（跨会话长期记忆）、**SWE-CC**（代码约定遵从）、**SWE-Explore**（代码导航探索）；快测 **LongMemEval**、**MemoryAgentBench** |
| **效率** | 轮次 / 工具调用数 / 首次命中时间 | `use_count`、`hook_hits`、`searches.strategy` 分布（短路占比） |
| **成本** | LLM 调用次数与 token、Hook 延迟 | `llm_calls`、`tokens_in/out`、`hooks` 的 `latency_ms`、Stage1 `reduction_ratio` |

三组对照：`无 Memory` × `Codex Native Memory` × `本产品（Smarter Memory）`；本产品还可细分 `hooks only`、`MCP only`、`hooks + MCP`。所有指标都来自 `smarter-memory status --json` / `metrics` RPC / `revisions` 表，**可复现、可审计**。

---

## 测试

```bash
npm test          # build → 编译测试 → 21 个单测 + 15 步端到端测试（node:test）
npm run test:unit # 仅单测
npm run test:e2e  # 仅端到端
```

单测覆盖：

- `unit-stage1`：压缩率 ≥70%、确定性、噪声剔除、注入标记清洗、失败判定；
- `unit-project-resolver`：cwd 前缀匹配、session→project、目录外落 default、recency 排序、多版本 state DB 选择与损坏回退、无 DB 降级 JSONL 扫描；
- `unit-markdown`：渲染/解析往返、无改动同步零副作用、手改回填+protection=2+canonical 重写、删块作废、新增块 human_create；
- `unit-installer`：保留用户 hook / config、5 事件、二次安装幂等、uninstall 深等还原原文件、空 Codex 家卸载删文件、坏 JSON 拒绝；**重复安装保留首次安装的原始快照**；
- `unit-consume`：路径/命令（词边界）/关键词/错误指纹归一化匹配、防回滚守卫（protected / resurrect / 降级 merge）、三段深查（empty / short_circuit / judge 过滤弱相关 / 短路阀）、摘要长度上限与稳定性、会话级去重；
- `unit-codex-runner`：隔离参数（`--ephemeral --disable hooks --sandbox read-only --output-schema --json` + 记忆禁用回退）、JSONL 解析、假 codex 脚本验证 env `SMARTER_MEMORY_INTERNAL=1`、超时与 ENOENT。

端到端（15 步，真实子进程 + 独立沙箱 + Mock Runner）：

`install` → daemon 冷启前 hook fail-open → `bootstrap --k 3` 冷启四类沉淀 → SessionStart 摘要稳定 → UserPromptSubmit 轻推 + 会话去重 → PreToolUse / PostToolUse 命中 + 去重 → Stop 快速返回 + 异步沉淀 + 重复去重 → MCP 初始化/工具清单/三种搜索策略/`memory_mutate` → 防回滚（protected）→ 防回滚（invalidated 不复活）→ 手改 Markdown 回填 + protection=2 + 不覆盖 → disable/enable 静音与恢复 → 计量指标断言 → uninstall 精确还原 + fail-open → 独立沙箱空闲退出与懒重启。

> 测试全部在 `os.tmpdir()` 下各自独立的 `SMARTER_MEMORY_HOME` / `SMARTER_MEMORY_CODEX_HOME` 中运行，不会碰你真实的 `~/.codex` 或 `~/.smarter-memory`。

---

## 已知限制

- **仅 Unix domain socket**（macOS / Linux；Windows 不在 V1 范围）。
- **Codex 版本差异**：`codex 0.139.0` 的 `exec --help` 尚无 `--no-read-memories`，Runner 会自动回退为 `-c features.memories=false`；若登录态缺失，`codex` 通道会失败（此时 `SMARTER_MEMORY_LLM=mock` 可离线运行全流程）。
- **需要信任 hook**：安装后需在 Codex 里执行一次 `/hooks` 确认我们的 5 个 command hook。
- **Codex state DB 结构对齐**：只读并动态探测列名（`threads`: `id/thread_id/session_id`, `project_id`, `cwd`, `rollout_path/rollout_file/path`, `recency_at_ms/recency/...`, `archived`；`project_roots`: `root_path/path/root/cwd/directory`；`projects`: `name/title/display_name`），schema 大改时降级扫描 `sessions/*.jsonl`，再不行落 `default`。
- **项目作用域**：项目级单一作用域（无文件级细粒度冲突检测、无多分支合并）；同一工作树多分支共享同一份记忆，这是 PRD 明确的 V1 取舍。
- **手改 Markdown 的重命名**：人把标题改成与旧标题不同的内容后，旧标题不再被识别为同一入口；若后续沉淀再产出旧标题，会作为新条目出现（不覆盖人的版本）。可通过手改正文/标题后自行合并。
- **Mock Runner 是启发式**：只用于离线演示与测试契约，不代表真实抽取质量；真实效果请用 `codex` 通道并跑 3×3 评测。
- **`bootstrap` 的 k 上限 50**；单会话 transcript 解析单次读入内存；Stage1 每个会话最多取 12 条命令 / 15 个文件 / 12 条关键行。
- **评测套件（M4）未包含在本 V1 原型代码中**：仅提供计量与溯源数据面，SWE-Bench-CL 等跑分需按下节口径另接评测脚手架。

---

## 路线图

- **M1 底座**（已完成）：SQLite 真源 + Markdown 视图 + 单实例 daemon + Hook/MCP 接入壳 + install/uninstall + 计量。
- **M2 冷启与沉淀 DAG**（已完成）：Project Resolver + Stage1 压缩 + 四分类局部 DAG + 防回滚守卫 + Codex/Mock 双 Runner。
- **M3 在线消费与自愈**（已完成）：5 Hook 轻推 + 会话级去重 + 三段深查 + `memory_mutate` + Markdown 手改回填 + 空闲退出 + fail-open。
- **M4 评测**（数据面已就绪）：3×3 对照跑 SWE-Bench-CL / DreamBench-SWE / SWE-CC / SWE-Explore / LongMemEval / MemoryAgentBench。

---

## License

MIT © 2026 Yuxuan Yang (Void615)