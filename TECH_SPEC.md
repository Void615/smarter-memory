# Smarter Memory 技术架构方案（Tech Spec）

> **文档状态**　开发分支已交付统一接入与会话生成（T01–T14）；当前 npm 发布版本为 `0.1.0-alpha.2`，开发分支能力以文中标记为准。
> **更新日期**　2026-12-29
> **关联文档**：[PRD.md](PRD.md) · [docs/architecture.md](docs/architecture.md) · [docs/contracts.md](docs/contracts.md) · [docs/decisions.md](docs/decisions.md)

> **已交付 · 统一接入与会话生成**　[设计与产品规则](docs/superpowers/specs/2026-12-29-onboarding-design.md) · [14 张任务卡与验收](docs/superpowers/plans/2026-12-29-onboarding.md)。下文第 1–5 节记录现有架构，第 6 节记录本期接入与迁移边界。

---

## 1. 当前架构目标与硬约束

1. **项目内自洽、代码仓零侵入**：所有数据、配置、运行态和 Markdown 表征产物统一放在 `<project>/.smemory/`，不修改项目源码或项目级 `AGENTS.md`；仅在用户确认的接入流程中可选向 `.gitignore` 追加一次 `.smemory/` 规则。
2. **极薄接入壳 + 单项目懒启动 Daemon**：Hook、MCP、CLI 与终端引导全部是无状态薄壳，通过本地 IPC（POSIX Unix Socket / Windows Named Pipe）与项目级单实例 Daemon 通信；Daemon 串行化写操作与异步任务队列，空闲 60s 自动退出。
3. **跨宿主隔离控制面、共享数据面**：通过 `src/adapters/` 隔离 Codex、Antigravity 与 Claude Code 在安装形态、Hook 协议、Transcript 解析、历史会话发现与 LLM CLI 通道上的差异；底层 `.smemory/memory.db`、Daemon 与 MCP 工具完全宿主无关。
4. **跨平台零原生依赖**：单一 TypeScript npm 包（CommonJS 产物），要求 Node ≥ 22.5，直接使用内置 `node:sqlite`，通过薄原语层 `src/platform.ts` 兼容 macOS / Linux / Windows。
5. **分层演进不破坏不变量**：L1 引擎不变量（单向状态机 `active → invalidated`、`protection` 只升不降、确定性 `applyOps` 守卫、`revisions` 全溯源）独立于配置与上层 Dreaming，任何上层 Markdown 表征都以 L1 为可信真源单向生成。

---

## 2. 当前架构（含开发分支 L2/L3 Dreaming）

```mermaid
flowchart TB
    subgraph Hosts["1. 宿主控制面（通过 src/adapters/ 隔离差异）"]
        C["Codex CLI / Desktop<br/>SessionStart Hook (PS/sh) · config.toml MCP · ~/.codex/AGENTS.md · 单一 Skill（含 references/）"]
        A["Antigravity<br/>原生 Plugin (~/.gemini/config/plugins/smarter-memory/)<br/>扁平 SessionStart Hook · mcp_config.json · rules/AGENTS.md · 单一 Skill（含 references/）"]
    end

    subgraph Shells["2. 极薄接入壳（单 npm 包 · 零原生依赖）"]
        HB["dist/shell/hook.js<br/>SessionStart-only · Fail-open · spool 兜底"]
        MB["dist/shell/mcp.js<br/>stdio JSON-RPC · initialize.instructions<br/>memory_pages / memory_search / memory_add / memory_edit"]
        CLI["dist/cli.js<br/>裸命令引导 / setup / install / init / bootstrap / pages / search / edit / dream / doctor"]
    end

    subgraph Daemon["3. 单项目 Local Daemon（Unix Socket / Windows Named Pipe · 空闲 60s 退出）"]
        IPC["IPC Server & RPC Router"]
        L1R["L1 召回与反馈引擎 (0-LLM)<br/>页目录 / 页内词法打分 / 新增与编辑校验"]
        L1W["L1 异步沉淀引擎<br/>去抖队列 → Stage1 压缩 → 按页信号门控 → extract/reconcile → applyOps 守卫"]
        DRM["L2/L3 Dreaming 引擎（规划）<br/>低频异步整合 · 消歧/跨页综合/晋升沉降 · L1 护栏校验"]
        LLM["LLMRunner 抽象<br/>CodexRunner (stdin) / AgyRunner / ClaudeRunner / ApiRunner / MockRunner"]
    end

    subgraph Store["4. 项目本地数据面 (<project>/.smemory/)"]
        CFG["config.yaml<br/>默认 9 页预设 · 字段/信号/结构单一来源"]
        DB["memory.db (SQLite v3, L1 真源)<br/>items / revisions / sessions / jobs / projects / metrics / meta"]
        RT["runtime/ (pid, log) · spool/"]
        MD["L2/L3 Markdown（规划 · 单向派生）<br/>MEMORY.md (L3 雷达) · wiki/*.md (L2 专题)<br/>PINNED.md (人类只写输入)"]
    end

    C & A --> HB & MB
    HB & MB & CLI -->|IPC| IPC
    IPC --> L1R & L1W
    L1R --> CFG & DB
    L1W --> CFG & DB & LLM
    L1W -.触发阈值 / 手动.-> DRM
    DRM -.读 L1 + 护栏 + PINNED.-> DB & LLM
    DRM -.单向写出.-> MD
    HB -.Daemon 不可达.-> RT
```

---

## 3. 核心模块设计与已落地实现（`0.1.0-alpha.2`）

### 3.1 跨平台原语层（`src/platform.ts`）
零第三方依赖封装平台差异，确保 macOS / Linux / Windows 行为一致：
- **IPC 端点**：POSIX 使用 `<tmp>/sm-<sha1(key)[:12]>.sock`，Windows 使用 Named Pipe `\\.\pipe\sm-<sha1(key)[:12]>`；`normalizePathKey` 在 Windows 下小写规范化路径与盘符，避免 `C:\...` 与 `c:\...` 哈希分裂。
- **Hook 命令格式化（`formatHookCommand`）**：Codex 在 Windows 上通过 `powershell.exe -NoProfile -Command` 执行钩子命令，因此 Windows 侧生成 `& '<nodeBin>' '<hookJs>' ...`（单引号转义），POSIX 保持 `"<nodeBin>" "<hookJs>" ...`。
- **CLI 发现与执行**：`resolveCodexBin` 在 Windows `PATH` 未命中 `codex` 时自动探测 MSIX 包路径 `WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`（无权限列目录时回退 `powershell.exe Get-AppxPackage`）；`spawnCli` / `execCliSync` 安全包装 `.cmd`/`.bat` 并启用 `windowsHide: true`；`killProcessTree` 在 Windows 使用 `taskkill /PID <pid> /T /F`。
- **原子写入重试**：`atomicWriteFileSync` 对 Windows 瞬时文件锁（`EPERM / EBUSY / EACCES`）做有限重试。

### 3.2 多宿主适配器层（`src/adapters/`）
通过 `HarnessAdapter` 接口（`codex.ts`、`antigravity.ts`、`claude.ts`、`index.ts`）隔离宿主差异：
- **安装与卸载**：
  - `codexAdapter`：增量更新 `~/.codex/hooks.json`（仅 `SessionStart`，重装自动清理旧 `Stop`）、`~/.codex/config.toml`（MCP 托管块）、`~/.codex/AGENTS.md`（浅召回托管块，可 `--no-agents-md` 关闭）与 `~/.agents/skills/smarter-memory/{SKILL.md,references/*.md}`（单一 Skill，逐文件记录归属）。
  - `antigravityAdapter`：安装自包含原生 Plugin 目录 `~/.gemini/config/plugins/smarter-memory/`（`plugin.json`、扁平 `SessionStart` `hooks.json`、`mcp_config.json`、`rules/AGENTS.md` 与带 `references/` 的单一 Skill）。
  - `claudeAdapter`：安装为 skills-directory plugin `~/.claude/skills/smarter-memory/`（`.claude-plugin/plugin.json`、`hooks/hooks.json`、`.mcp.json`、带 `references/` 的单一 Skill），并在 `~/.claude/CLAUDE.md` 写浅召回托管块；独立解析 Anthropic message transcript，扫描 `~/.claude/projects/*/*.jsonl` 发现会话；`ClaudeRunner` 复用本机 `claude -p`。
  - 统一记录首次快照到 `~/.smarter-memory/install-manifest.json`，卸载精确还原并保留用户手动改动过的文件。
- **Hook 契约差异**：Codex 与 Claude Code `SessionStart` 静默无 stdout；Antigravity `SessionStart`（及旧版 `Stop`）无论是否入队（含 `disabled` / `SMARTER_MEMORY_INTERNAL=1` / `USER_CANCELED`）均输出 `{}`。
- **会话与轨迹解析**：统一读取 Codex `sessions/*.jsonl`（16KB 分块流式解析超大 `session_meta`）与 Antigravity `conversation_summaries.db` + `transcript.jsonl`，按项目根归并后供给 `bootstrap`。

### 3.3 L1 配置驱动生成链路（`src/memory-config.ts`、`src/deposit/`）
1. **单一来源配置（`.smemory/config.yaml`）**：定义 `limits`、`dream`（含 L3 章节与 L2 规则）与 `pages`（map，默认 9 页预设）。每次 RPC 按请求加载并严格校验：警告不阻止生成，错误阻止生成并由 `doctor` 报错；默认提示词是源码 `prompts/*.md` 文本文件。
2. **Stage1 确定性压缩（`src/deposit/stage1.ts`，0-LLM）**：剔除冗长工具输出和注入标记，仅保留近期消息、命令成败、涉及文件路径与高信号关键行。
3. **按页信号门控（`src/signals.ts`，0-LLM）**：用每页 `signals` 正则扫描 Stage1 fact pack；无命中页直接跳过（0 LLM 调用）。
4. **Stage2 逐页 DAG（`src/deposit/stage2.ts`）**：
   - `extract`：从页定义动态派生 prompt 与严格 JSON Schema（仅允许该页声明字段）；
   - 条件 `reconcile`：仅当出现更新/作废、同批重名或与现有 active 标题冲突时触发；
   - `applyOps` 确定性守卫：拦截受保护条目覆写（`blocked_protected`）、拦截已作废条目复活（`blocked_resurrect`）、无保护同名 create 降级 `merge`，全量写入 `revisions` 与 `jobs` trace。

### 3.4 L1 召回、反馈与同源浅引导（`src/recall.ts`、`src/shell/mcp.ts`、`src/recall-instructions.ts`）
- **同源浅召回引导**：`RECALL_INSTRUCTIONS` 一处定义，同步投递至 MCP `initialize.instructions`、Codex `~/.codex/AGENTS.md` 托管块与 Antigravity `rules/AGENTS.md`。
- **MCP 4 工具（含标准 `annotations`）**：
  - `memory_pages`（`readOnlyHint: true`）：返回各页用途、声明字段与 active 条数；
  - `memory_search(page, query, limit?)`（`readOnlyHint: true`）：指定页内 0-LLM 词法打分（ASCII 词 + CJK 二元组），命中即累加 `use_count` 与 `last_used_at`；
  - `memory_add(page, title, fields, reason?)`（`readOnlyHint: false, destructiveHint: false`）：用户明确要求记住时新增受保护条目，校验页/字段/长度上限，同页同名（含已作废）返回 `conflict` 与已有 ID，固定 `protection=1`、`source=agent`；
  - `memory_edit(id, title?, fields?, reason?)`（`readOnlyHint: false, destructiveHint: false`）：只编辑已有 active 条目，字段严格校验，`actor=agent` 升为 `protection=1`（CLI `actor=human` 为 `2`）。

### 3.5 LLMRunner 隔离与本地通道复用（`src/llm/`）
- `CodexRunner`：调用 `codex exec --ephemeral --disable hooks --sandbox read-only --output-schema <file> --json [--no-read-memories | -c features.memories=false] -`，**prompt 通过 stdin 传入**以规避 Windows 命令行长度与转义限制；子进程继承 `CODEX_HOME`（原生兼容 OpenAI 登录与自定义 provider/gateway 如 `bearer-token`），并注入 `SMARTER_MEMORY_INTERNAL=1` 防止 Hook 递归。
- `AgyRunner`：调用 `agy -p --json-schema`，通过 `SMARTER_MEMORY_INTERNAL=1` 与 `[SMARTER_MEMORY_INTERNAL]` 前缀守卫防递归。
- `MockRunner`：确定性启发式实现，供单测、E2E 与离线演示使用。

### 3.6 存储 Schema（SQLite v3）与终端 / 机器接入
- 项目数据库 `<project>/.smemory/memory.db`（WAL 模式）维护 7 张表：`meta / projects / items / revisions / sessions / jobs / metrics`；`sessions` 以来源限定 `session_key` 为主键，`revisions` 记录 `session_keys` 与单会话 `session_id`。
- 统一接入由 `src/setup.ts`（选项、只读检查、计划预览、单次试用、确认应用与验证）、`src/setup-cli.ts`（`setup options|inspect|check|plan|trial|apply --json`）、`src/setup-terminal.ts`（裸命令七阶段行式引导与一屏状态）共用；`src/cli.ts` 只做路由。`setup` 应用按确认计划写入用户级 `config.yaml`、宿主模块、项目配置与可选 Git 忽略，并调用 daemon `generate` / `activation`；旧引导 RPC 与全屏入口已移除，旧 `meta.onboarding_*` 标记在打开数据库时清理。

---

## 4. L2 / L3 Dreaming 整合层（Phase 1–2 已在 `[Unreleased]` 实现）

> 本节中 **Phase 1（L3 `MEMORY.md` + `PINNED.md` + 确定性护栏 + 手动 `dream` CLI/RPC）** 与 **Phase 2（L2 `wiki/*.md` 专题综合 + `DaemonServer` 低频自动触发 + `Store.enqueueJob` NULL 去重 + 同源浅召回指引）** 均已在未发版分支实现，保持 MCP 4 工具不变；当前 `SCHEMA_VERSION = 3`。

### 4.1 产物目录布局
在 `<project>/.smemory/` 内维护 Markdown 表征资产，与 L1 数据库解耦：

```text
<project>/.smemory/
├── config.yaml          # L1 结构与门控 + dream 预算/触发/章节配置
├── memory.db            # L1 事实账本、溯源与计量真源（SCHEMA_VERSION = 3）
├── MEMORY.md            # [Phase 1] L3 顶层工作雷达（单向派生，默认 ≤120 行 / 6000 字）
├── wiki/                # [Phase 2] L2 主题知识表征（按真实主题/模块按需涌现，单向派生）
│   └── <slug>.md        # slug 匹配 /^[a-z0-9][a-z0-9-]{0,48}$/ 且禁止镜像 L1 页 ID
├── PINNED.md            # [Phase 1] 可选：人类只写、机器只读的永久置顶背景/红线
├── runtime/             # Daemon pid / log
└── spool/               # SessionStart 兜底队列
```

### 4.2 Dreaming 任务管线
Dreaming 纳入现有 Daemon 串行 `jobs` 队列（`kind = 'dream'`，`session_id = NULL` 去重），复用 `LLMRunner` 与计量体系：

1. **触发策略（低频、可控成本）**：
   - 手动：`smarter-memory dream [--dry-run] [--force]`；
   - 自动：`bootstrap` 结束且有变更时立即入队；`deposit` 结束且 `latestRev - dream_last_revision_id >= dream.min_changes`（默认 5）时入队；可通过 `dream.enabled: false` 或 `SMARTER_MEMORY_DREAM_AUTO=0` 关闭。
2. **输入组装（确定性准备）**：
   - L1 `active` 条目（按 `protection DESC, use_count DESC, updated_at DESC, id ASC` 排序，截取前 120 条）；
   - 近期 `invalidated` 条目清单（前 30 条，作为**负向黑名单**）；
   - `<project>/.smemory/PINNED.md`（若存在，≤4000 字，最高权威输入）；
   - 现有 `wiki/*.md` 摘录（总预算 ~4000 字）与上一版 `MEMORY.md`（≤6000 字）。
3. **单次严格 Schema 整合**：
   - 严格 JSON Schema 同时返回 `memory_md`、`wiki_ops[]`（`upsert` / `archive`）、`cited_item_ids` 与 `summary`。
4. **确定性护栏后校验与原子落盘**：
   - `applyWikiGuards`：拒绝路径穿越与 L1 页 ID 镜像 slug，去重（后操作胜出），执行 `archive`，净化已作废引用并丢弃空内容，强制 `wiki_max_lines` / `wiki_max_chars` 截断与 `max_wiki_pages` 总量上限；
   - `applyDreamGuards`：归一化换行，净化已作废引用，兜底追加遗漏的 `protection=2` 人工锁定条目与缺失的 L2 专题向下索引（`## L2 专题文档`），强制 `max_lines` / `max_chars` 硬上限；
   - 校验路径 strictly within `cfg.wikiDir` 后通过 `atomicWriteFileSync` 原子落盘，更新 `dream_last_*` meta 并记入 `jobs` / `metrics`。

### 4.3 消费契约（零新增 MCP 工具）
- 通过同源 `RECALL_INSTRUCTIONS` 与单一 Skill（按需读取 `references/`）引导 Agent 在存在 `.smemory/MEMORY.md` / `.smemory/wiki/*.md` 时优先用宿主原生读文件工具浏览概览，再按需经 `memory_pages → memory_search` 下钻 L1。

### 4.4 明确非目标
- **不做双向 Markdown 回填**：绝不解析用户手改的 L2/L3 Markdown 去反写 SQLite（避免脆弱的锚点与冲突合并）；人类固化规则走 `PINNED.md` 或 `memory_edit`。
- **不做重型外部基础设施**：不引入向量数据库、图数据库或常驻 Embedding 服务。

---

## 5. 质量保障与验证现状

- **单元测试 + E2E**：`npm test` 192 项全绿（29 个单测文件 176 项 + 16 步端到端测试），GitHub Actions 覆盖 `ubuntu-latest` / `macos-latest` / `windows-latest` 三平台矩阵。
- **真机实测**：已在 Windows 11 上完成 Codex Desktop（MSIX `codex.exe` + 自定义 `magpie` 网关）全链路实测（`install → init → doctor → Stop PowerShell Hook → Named Pipe Daemon 异步沉淀 → MCP memory_pages / memory_search / memory_edit → 防回滚保护 → uninstall`）。
- **评测体系**：`eval/` 具备 SWE-Bench-CL 数据集接入、`none / native / smarter-memory` 三条件隔离环境、本地 Codex provider 复用与离线 smoke/单测。

## 6. 统一接入 · 分离来源身份、知识落点和模型选择（T01–T14 已交付）

```mermaid
flowchart LR
  C["终端问答"] --> S["统一 CLI 计划与执行"]
  A["独立 Skill 问答"] --> S
  D["各宿主项目与会话索引"] --> P["按来源选择会话"]
  S --> U["本机设置与宿主授权"]
  S --> P
  H["SessionStart"] --> P
  U --> P
  P --> Q["按落点分批进入项目 daemon"]
  U --> R["共用模型 Runner"]
  Q --> G["生成"]
  R --> G
  G --> L["共享 L1 与修订记录"]
  L --> W["Dreaming"]
  R --> W
  W --> M["概览和专题"]
  T["MCP 新增与纠偏"] --> L
```

| 接口边界 | 从当前实现迁移的重点 |
| --- | --- |
| 用户与项目配置 | 用户目录保存模型、宿主模块、启用例外和时间策略。项目 `.smemory/config.yaml` 继续定义页与整理限制。安装清单只负责受管文件的恢复。用户决策与项目数据库里的旧引导完成标记分开 |
| 发现与生成 | 三个适配器先列元信息，用户确认后才处理选中的正文。相同落点不合并来源身份，但同落点的项目配置与 Git 忽略只改一次；不同落点按目录分别读取进度、发往各自 daemon 生成并隔离验证与重试。来源不按启动目录筛选，仅无来源项目时以启动目录作为新项目落点。去重、锁、排除当前会话、spool 重放及修订使用一致的来源键 |
| 宿主模块与选择 | 宿主模块按 `modules[<harness>]` 独立授权与重配，终端多宿主可保留差异；当前已选项目用 `overrides[sourceKey]` 显式保留，`autoEnable` 只作用于以后新发现项目 |
| 调度与授权 | Hook 只提交触发信息。daemon 按启用状态和历史范围筛选，沿用异步队列、低信号判断、哈希去重和防回滚。批次来源记录候选集合，避免用第一条会话冒充精确来源 |
| 模型与计量 | 一份已选配置驱动提取、冲突消解和整合。复用 `LLMRunner`，新增直接 HTTP 实现。试用只提取，计划只估算，执行结果区分各阶段的实耗与未知数据 |
| 查询与写入 | 保留 `memory_pages` / `memory_search` / `memory_edit`，增加 `memory_add` 复用页校验、Store 与修订。默认保护等级 1。概览的篇幅预算与条目防覆盖仍是独立契约 |
| 升级 | 能沿用的配置与知识继续使用。无法可靠迁移时允许重建，明确提示历史修订和人工内容的损失，不让旧会话键归错来源。新入口验证通过后已移除旧全屏入口，旧引导完成标记在打开数据库时清理 |

[设计与权衡](docs/superpowers/specs/2026-12-29-onboarding-design.md) · [实现接口、测试和依赖](docs/superpowers/plans/2026-12-29-onboarding.md)。现有命令、RPC 和表结构仍以 [contracts.md](docs/contracts.md) 为准。
