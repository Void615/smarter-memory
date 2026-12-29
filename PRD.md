# Smarter Memory 产品需求文档（PRD）

> **文档状态**　开发分支已包含统一接入与会话生成（T01–T14）的完整交付；当前 npm 发布版本为 `0.1.0-alpha.2`，开发分支能力以文中标记为准。
> **更新日期**　2026-12-29
> **文档分工**：本文件定义产品定位、分层记忆模型、当前已落地功能与下一阶段规划；快速口径摘要见 [docs/product.md](docs/product.md)，高层技术方案见 [TECH_SPEC.md](TECH_SPEC.md)，字段级契约见 [docs/contracts.md](docs/contracts.md)。

> **已交付 · 统一接入与会话生成**　[设计与产品规则](docs/superpowers/specs/2026-12-29-onboarding-design.md) · [14 张任务卡与验收](docs/superpowers/plans/2026-12-29-onboarding.md)。下文第 1–5 节记录现有能力，第 7 节记录本期交付范围。

---

## 1. 背景与核心洞察

### 1.1 现有 Coding Agent 记忆的真实短板
Codex Native Memory、Claude Code Auto Memory 等方案已经验证了「跨会话长期记忆」的价值，但在真实工程协作中仍存在四个结构性问题：

1. **「向前记」与「向后看」混为一谈**：会话结束时记录记忆，本质是局部视角下的*向前预测*（判断当下什么未来可能有用）；只有跨多轮会话*向后回看*（Dreaming / 离线整合），才能分辨哪些是一次性噪音、哪些反复命中、哪些构成系统的核心脉络。用单一扁平笔记硬扛两件事，最终不是越来越乱，就是在整合重写时把长尾细节丢光。
2. **缺少确定性护栏，易被旧记忆回滚**：纯文本记忆在自动整合时，容易把开发者或 Agent 刚纠正过的结论悄悄改回旧说法，或让已废弃的方案死灰复燃，缺乏单条级锁定与可查溯源。
3. **宿主锁死与作用域漂移**：原生记忆往往绑定单一宿主且偏向用户全局目录，切项目容易串味；开发者在 Codex、Antigravity 等多个 Agent 间切换时，项目记忆无法共享。
4. **单层存储难以兼顾“全局视野”与“精准长尾”**：纯工具检索存在「Agent 不知道项目有这条记忆、因此根本不去查」的冷场盲区；而无节制的 Hook 注入又会污染上下文、破坏 Prompt Cache 并推高成本。

### 1.2 产品定位
构建一款**面向个人开发者的跨宿主（Codex / Antigravity / Claude Code）、跨平台（macOS / Linux / Windows）、项目级本地分层记忆系统**：

- **全部记忆资产留在项目内 `<project>/.smemory/`**：不依赖云端、无遥测、不锁死单一 Agent，Codex、Antigravity 与 Claude Code 在同一项目下共享同一份记忆。
- **以分层记忆模型取代单一扁平存储**：L1 结构化事实账本（SQLite，已落地）负责高精度记录、长尾检索、全溯源与确定性防回滚；L2 主题知识表征（`wiki/*.md`）与 L3 顶层工作雷达（`MEMORY.md`）由低频后台 Dreaming 单向整合（已在 `[Unreleased]` 完成 Phase 1–2 实现），兼顾跨条目抽象、人类直读与 Agent 全局开场视野。
- **零额外密钥、轻量可逆**：复⽤本机已有 Codex / Antigravity CLI 与本地模型通道（含自定义网关/provider），单 npm 包一键安装、按 manifest 精确卸载还原。

### 1.3 核心产品原则
1. **分层各司其职，不互相替代**：L0–L3 在角色、形态、粒度、抽象度与服务对象上泾渭分明，不做脆弱的 1:1 镜像投影与双向文本回填。
2. **不侵入项目代码仓**：不修改用户项目源码、Git 历史与项目内 `AGENTS.md` / `CLAUDE.md`；宿主管控配置仅写入用户级目录（如 `~/.codex/`、`~/.gemini/config/plugins/`、`~/.agents/skills/`）且全部可逆还原。项目内只创建 `.smemory/`，并仅在用户确认的接入流程中可选向 `.gitignore` 追加一次 `.smemory/` 规则。
3. **确定性守卫优先于提示词祈愿**：防回滚、状态机与溯源由代码级规则强制执行；人工修改（`protection=2`）与 Agent 纠偏（`protection=1`）既是 L1 写入红线，也是未来上层 Dreaming 整合的不可违背约束。
4. **真相优先级铁律**：当记忆与现实冲突时，永远以 **当前代码与测试 > 用户明确指令 > 记忆** 为准，并驱动 Agent 就地纠偏。
5. **全本地、单机隔离、开箱即用**：零原生编译依赖（Node ≥ 22.5 内置 `node:sqlite`），支持 macOS / Linux / Windows 原生运行。

---

## 2. 核心理念：L0–L3 分层记忆模型

借鉴神经科学「海马体实时编码 + 睡眠离线整合」以及 Anthropic *The components of agent memory* 的分层思想，Smarter Memory 将项目记忆按**角色、形态、粒度与使用场景**划分为四层——**高层负责抽象与全局心智，底层负责保真与确定性治理**：

| 层级 | 角色 | 存储形态 | 内容粒度与抽象度 | 服务对象与典型场景 | 更新与消费机制 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| **L0 · 原始轨迹** | 客观证据底材 | 宿主原生日志（Codex `sessions/*.jsonl`、Antigravity `transcript.jsonl`） | 完整会话、命令与工具调用；抽象度最低 | 只读溯源、冷启扫描、离线复盘 | 宿主产生；Smarter Memory 只读消费 | ✅ 已接入 |
| **L1 · 结构化事实账本** | **高精度、可锁定的原子事实库** | `<project>/.smemory/memory.db`（可配置页 × 业务字段 + `revisions` + `protection` + `use_count`） | 单条原子事实（一条约定、一个报错根因、一个入口或环境限制）；低抽象、高保真 | **Agent 按需精准检索与单条纠偏**（`memory_pages → memory_search → memory_edit`）；同时是上层 Dreaming 的**可信原料与防回滚护栏** | `SessionStart` 钩子异步捞取历史会话沉淀 / `bootstrap` 一次性冷启 | ✅ **已落地** |
| **L2 · 主题知识表征** | **跨会话、跨页的连贯心智模型** | `<project>/.smemory/wiki/*.md`（按真实模块/问题域自然涌现，**严禁按 9 页 1:1 镜像**） | 模块级 / 主题级 / 模式级（将分散在不同页的导航、约定、避坑综合成连贯脉络与因果） | **人类开发者**（IDE 直接审阅的项目活文档）+ **Agent 执行复杂/跨模块改动前的深度背景阅读** | 低频异步 **Dreaming**（`bootstrap` 后 / `deposit` 累计变化达阈值 / 手动触发） | 🧪 **Phase 2 已实现（[Unreleased]）** |
| **L3 · 顶层工作雷达** | **极薄的开场全局地图与向下指针** | `<project>/.smemory/MEMORY.md`（严格有界，默认 ≤120 行 / 6000 字） | 最高抽象度、最低体积：项目骨架 + 硬红线 + 当前主线 + 指向 L2 专题与 L1 页的索引 | **每次新会话开场的 Agent**（消除冷场盲区，快速建立项目认知并知道该去哪查） | 手动 `smarter-memory dream` 与后台低频自动触发（可经 `dream.enabled` 或 `SMARTER_MEMORY_DREAM_AUTO=0` 关闭） | 🧪 **Phase 1–2 已实现（[Unreleased]）** |

### 层间流动与相比 Native Memory 的核心护栏

```text
L0 原始会话 ──(SessionStart / bootstrap, 向前捕获)──► L1 SQLite 事实账本（可配结构 · 溯源 · 防回滚锁 · 命中热度）
                                                     │
                   ┌─── L1 护栏（protection=1/2 强制保留 · invalidated 反例黑名单 · use_count 客观热度）
                   ▼
             离线 Dreaming（向后整合 · 消歧纠错 · 跨页综合 · 抽象压缩）
                   │
        ┌──────────┴──────────┐
        ▼                     ▼
L2 主题表征 (.smemory/wiki/*.md)     L3 顶层雷达 (.smemory/MEMORY.md, 严格有界)
（面向人类阅读 & 复杂任务深度背景）        （面向 Agent 开场视野 & 向下穿透指针）
```

这套分层直接补齐了纯文本 Native Memory 的两块短板：
- **长尾永不丢失**：L3/L2 严守篇幅上限、主动淘汰过时噪音；被沉降的冷门坑点与细节仍留在 L1 SQLite，随时可被 `memory_search` 精准捞回。
- **Dreaming 有锚点、不回滚**：L1 的 `protection=1/2` 锁定条目、`invalidated` 黑名单与真实 `use_count` 命中统计，为上层 Markdown 整合提供确定性护栏，避免模型在重写文档时丢失人工修正或复活过期结论。

---

## 3. 当前已落地能力（含开发分支的多宿主控制面）

### F1. 配置驱动的 L1 结构化事实层
- 项目配置存于 `<project>/.smemory/config.yaml`，默认提供 **9 页预设**（`nav` 导航 / `convention` 约定 / `pitfall` 避坑 / `recent` 动态 / `experience` 经验 / `preference` 偏好 / `environment` 环境 / `pointer` 指针 / `term` 术语）。
- **条目 = 控制字段 + 业务字段**：
  - 控制字段由引擎维护，不进配置：`id / project_key / page / title / status / protection / version / use_count / last_used_at / created_at / updated_at / invalidated_at / invalidated_reason`。
  - 业务字段由每页配置声明（如 `convention` 的 `rule/scope/why`），不做置信度/过期时间等功能预设。
- 生成 JSON Schema、字段校验、0-LLM 门控正则（`signals`）、L2/L3 章节结构与页目录全部从同一份配置派生；默认提示词是随包分发的源码文本模板；改 `config.yaml` 按请求即时生效，无需重启 daemon。

### F2. SessionStart 惰性异步生成与一次性冷启
- **仅注册 `SessionStart` 钩子（零注入）**：新会话启动时异步入队去重 `catchup` 任务，扫描本项目最近未沉淀历史会话（排除当前刚启动会话），不输出上下文、不阻塞交互；daemon 不可达时落盘 `spool/` 并懒启动补沉淀，严格 Fail-open。
- **冷启（`bootstrap`）**：按项目扫描最近 $k$（默认 5）个历史会话（支持 Codex `sessions/*.jsonl` 与 Antigravity `conversation_summaries.db` / `transcript.jsonl`），经 Stage1 确定性压缩 → 按页信号门控 → Stage2 逐页 `extract`（必要时 `reconcile`）→ 守卫 `applyOps` 落库。
- `sessions.transcript_hash` 保证重复执行幂等跳过。

### F3. 零注入、0-LLM 召回 + 同源浅召回引导
- 不做重型 Hook 强制注入，不破坏 Prompt Cache。
- **同源浅召回引导**（`RECALL_INSTRUCTIONS`）：同步写入 MCP `initialize.instructions`、Codex 用户级 `~/.codex/AGENTS.md` 可逆托管块（可用 `--no-agents-md` 关闭）、Antigravity Plugin `rules/AGENTS.md` 以及 Claude Code `~/.claude/CLAUDE.md` 托管块。
- **两步 0-LLM 召回**：Agent 先调 `memory_pages` 看页目录（每页用途、业务字段、active 条数，跳过 0 条页），再调 `memory_search(page, query)` 做页内词法检索（毫秒级、零 LLM 消耗，带 `readOnlyHint` 等标准 MCP annotations 降低审批打扰）。

### F4. 反馈与主动新增（`memory_edit` / `memory_add`）
- Agent 核对当前代码或用户指令后，若发现既有记忆不准确/过时，通过 `memory_edit(id, title?, fields?, reason?)` 就地修正。
- 用户明确要求记住某条项目事实时，先用 `memory_search` 查找，已有则纠偏，没有则通过 `memory_add(page, title, fields, reason?)` 新增受保护条目（固定 `protection=1`、`source=agent`）；同页同名（含已作废）返回冲突与已有 ID，不隐式覆盖或复活。
- 严格收敛权限：**`memory_edit` 只允许编辑已有 `active` 条目的标题和声明字段**；`memory_add` 只允许按有效页与声明字段新增；不提供删除或直接作废入口，`invalidated` 条目拒绝编辑。

### F5. 确定性防回滚与全链路溯源
- **保护级别只升不降**：自动生成为 `0`，Agent `memory_edit` / `memory_add` 为 `1`，人工 CLI `edit` 升为 `2`。
- **代码级守卫（`applyOps`）**：自动沉淀不得覆盖或作废 `protection >= 1` 条目（`blocked_protected`），不得复活 `invalidated` 条目（`blocked_resurrect`），无保护同名 `create` 自动降级为 `merge`；所有守卫命中写入 `jobs` trace 可观测。
- **全量修订账本**：每次创建、合并、更新、作废、Agent 编辑、人工编辑均记录前后快照、动作、来源与 `session_id` 到 `revisions`。

### F6. 跨宿主适配、单一 Skill 与终端引导
- **多宿主共享项目记忆**：
  - **Codex**：增量注册 `SessionStart` Hook + `config.toml` MCP 托管块 + 用户级 `~/.codex/AGENTS.md` 浅召回块 + 单一 Skill（`SKILL.md` + `references/` 分册）。
  - **Antigravity**：以原生 Plugin（`~/.gemini/config/plugins/smarter-memory/`）形态自包含安装（`plugin.json` / 扁平 `SessionStart` `hooks.json` / `mcp_config.json` / `rules/AGENTS.md` / 单一 Skill 含 `references/`），不改用户已有配置。
  - **Claude Code**：以 skills-directory plugin（`~/.claude/skills/smarter-memory/`）形态安装，含 hooks / `.mcp.json` / 单一 Skill 含 `references/`，另写 `~/.claude/CLAUDE.md` 托管块；生成走 `claude -p`。
  - 三者在同一项目目录下共享 `<project>/.smemory/memory.db`，支持 `--target codex|antigravity|claude|all|auto`。
- **单一 Agent Skill**：`skills/smarter-memory/SKILL.md` 负责按任务分流，按需读取同目录 `references/{onboarding,configuration,memory,troubleshooting}.md`，覆盖未安装 CLI 的委托接入、模型与配置、主动记忆、检索与排障；安装/检查/卸载按 manifest 逐文件记录，保留独立安装与用户修改的文件。
- **终端引导与日常概览**：裸命令 `smarter-memory` 在 TTY 首次进入七阶段行式问答（了解 → 来源 → 模型 → 授权 → 策略 → 确认 → 执行验证，含「先试试」单次提取），接入后再次运行显示一屏项目状态；无 TTY 不读输入不阻塞。`setup options|inspect|check|plan|trial|apply --json` 供脚本与 Skill 共用同一套选项、预览与确认语义；`setup` 明确重配且已启用来源走增量。

### F7. 全本地、零密钥、跨平台运行
- **模型通道复用本机 CLI 或直接 API**：`SMARTER_MEMORY_LLM=codex|agy|claude|auto|mock`，复用本地 `codex exec`（兼容 OpenAI 登录与自定义网关/provider 如 `bearer-token`）、`agy -p --json-schema` 或 `claude -p`；统一接入也可选择 OpenAI Compatible 直接 API（`baseUrl/model/keyEnv`，密钥只经环境变量提供），离线测试可切 `mock`。
- **跨平台原生支持（macOS / Linux / Windows）**：POSIX 走 Unix Socket，Windows 走 Named Pipe（`\\.\pipe\sm-<hash>`）；Windows 自动探测 MSIX Codex Desktop 内置 `codex.exe`，`codex exec` 经 stdin 传 prompt，Hook 适配 PowerShell 调用语法（`& '...'`）。

---

## 4. L2 / L3 Markdown 表征与 Dreaming（Phase 1–2 已在 `[Unreleased]` 实现）

> 本节描述的 **Phase 1（L3 `MEMORY.md` + `PINNED.md` + 确定性护栏 + 手动 `dream` CLI/RPC）** 与 **Phase 2（L2 `wiki/*.md` 自然涌现专题 + 后台低频自动触发 + 同源浅召回指引）** 均已在未发版分支实现，MCP 工具保持为 `memory_pages` / `memory_search` / `memory_add` / `memory_edit` 4 个。

### 4.1 产物定位与边界
1. **L3 顶层工作雷达：`<project>/.smemory/MEMORY.md`（Phase 1 已实现）**
   - 严格篇幅上限（默认 ≤120 行 / 6000 字），避免超载稀释注意力。
   - 固定承载高密信息：**项目脉络**、**核心红线与约定**（优先晋升 `protection >= 1` 的核心约定）、**高频避坑与环境**、**近期主线**、**L2 专题文档向下指针**与 **L1 页目录速查**。
2. **L2 主题知识表征：`<project>/.smemory/wiki/*.md`（Phase 2 已实现）**
   - **按真实模块 / 问题域自然涌现**（例如 `windows-support.md`、`ipc-daemon.md`），代码护栏明确禁止 1:1 镜像 9 个 L1 页面 ID；slug 仅允许 `[a-z0-9-]`。
   - 受 `max_wiki_pages`（默认 6，夹取 `[0, 20]`）、`wiki_max_lines`（默认 160）、`wiki_max_chars`（默认 8000）硬上限约束；支持 `upsert` / `archive` 与反复活净化。
   - 段落可附带引用的 L1 `itm_xxx` 溯源标识，支持从文档顺藤摸瓜查到原始修订记录。
3. **人类介入的清晰边界**
   - L2 / L3 Markdown 均为 **Dreaming 单向派生**，**绝不引入双向 HTML 注释解析回填**。
   - 人类希望直接手写永久性背景/规矩时，通过独立的只读人工文件 `<project>/.smemory/PINNED.md` 提供最高权威输入，或通过 CLI `edit` 钉死 L1 条目（`protection=2`），由 Dreaming 自动反映到 L2/L3。

### 4.2 Dreaming 离线整合机制（Phase 1–2 已实现）
- **低频异步触发（去重队列 `kind='dream'`）**：
  - 手动触发：`smarter-memory dream [--dry-run] [--force]`；
  - `bootstrap` 结束且有新增/更新/作废时自动入队；
  - `deposit` 结束且累计修订增量 `>= dream.min_changes`（默认 5）时自动入队；
  - 可通过 `config.yaml` `dream.enabled: false` 或环境变量 `SMARTER_MEMORY_DREAM_AUTO=0` 关闭。
- **四项核心动作**：
  1. **消歧与纠错**：跨会话识别矛盾条目，以高保护条目和更新事实为准；
  2. **跨页综合**：将分散在 `nav / convention / pitfall / recent / environment` 中同一主题的碎片编织进 L2 专题文档；
  3. **晋升与沉降**：结合 L1 的 `protection`、`use_count` 与时效，将高频/核心红线晋升至 L3 `MEMORY.md`，将低频/过期动态沉降回 L1 留底；
  4. **护栏校验**：检查受保护的核心规则是否在整合后丢失，防止语义漂移与旧结论复活。

### 4.3 渐进消费路径（规划）
- **第一阶段（零注入验证）**：新增/扩展 MCP 工具（如 `memory_brief` 或在 `memory_pages` 中附带 L3 摘要与 L2 目录），同时支持 Agent 直接用宿主原生读文件工具读取 `.smemory/MEMORY.md` 和 `.smemory/wiki/*.md`，复杂细节继续下钻 L1 `memory_search`。
- **第二阶段（按实测决定是否微注入）**：仅在实测证明开场极薄摘要（如 L3 索引头）能显著提升效果且不破坏 Prompt Cache 时，再评估极低预算的 `SessionStart` 接入。

---

## 5. 当前实现的范围边界（In Scope / Out of Scope）

| 维度 | 明确要做（In Scope） | 明确不做（Out of Scope） |
| --- | --- | --- |
| **部署与归属** | 单机、个人开发者、项目内 `.smemory/` 隔离存储 | 云端同步、多人团队知识库、跨设备托管、遥测上报 |
| **宿主与平台** | Codex + Antigravity + Claude Code 共享项目记忆；macOS / Linux / Windows 原生运行 | 强绑单一宿主；依赖 WSL 或 C++ 原生编译模块 |
| **存储与呈现** | L1 SQLite 结构化事实账本（已落地）+ L2/L3 单向 Dreaming Markdown 表征（开发分支） | L1 条目到 Markdown 的 1:1 投影与 HTML 注释双向回填 |
| **召回与写入** | 同源浅引导 + 0-LLM 页目录/页内检索 + `memory_add` 主动新增 + `memory_edit` 只编辑 + L2/L3 渐进读取（规划） | 无节制全量注入、复杂向量检索/外部 Embedding 服务、开放随意新增/删除条目的写工具 |
| **侵入性边界** | 用户级可逆安装与精确卸载（manifest 快照）；项目内仅在授权时追加 `.smemory/` 到 `.gitignore` | 修改项目源码、Git 历史或项目内 `AGENTS.md`；强制关闭宿主原生记忆 |

---

## 6. 验收与评测思路

在 `eval/` 评测基础设施（SWE-Bench-CL 序列、本地 Codex provider 统一配置、`none / native / smarter-memory` 三对照）基础上，围绕 **效果 × 效率 × 净总成本** 评估：

1. **L1 底座验收（已验证）**：
   - 新项目 `init → bootstrap` 后，Agent 凭 `memory_pages + memory_search` 准确召回跨会话事实；
   - `memory_edit` / `memory_add` / CLI 修改后的条目，在重复沉淀与冷启中 100% 受守卫保护、永不回滚；
   - Codex、Antigravity 与 Claude Code 在同一项目共享读写 `.smemory/memory.db`，Windows / macOS / Linux 全链路通过。
2. **L2/L3 Dreaming 验收（规划）**：
   - **开场触达率**：Agent 借助 L3 `MEMORY.md` 减少冷场漏查和前期探索步数；
   - **压缩比与不回滚**：L2/L3 严格受控于篇幅预算，且 L1 `protection >= 1` 关键约束保留率达到预期；
   - **净总账**：在线探索节省的 Token 与轮次，整体抵消 L1 沉淀 + 低频 Dreaming 的离线开销。

## 7. 统一接入与会话生成（T01–T14 已交付）

用户在终端或对话里都能完成首次接入，清楚哪些会话将被读取、生成由谁计费、插件会改什么，有产出时能立即核验一条真实记忆。进入日常使用后，Agent 承担检索、记录、纠偏和排障，用户可以随时查看或修改授权。

| 用户任务 | 本期交付 | 验收位置 |
| --- | --- | --- |
| 把安装交给已有 Agent，或自己在终端接入 | 仓库提供独立 Skill，裸命令提供行式引导。双入口复用同一套产品选项。替代旧双 Skill 与旧全屏入口（已移除） | T11–T14 |
| 理解历史范围与未来行为 | 按 Agent → Project → Session 决定来源，来源按宿主项目落到各自目录；当前已选项目显式保留，以后新项目另有自动/手动策略。相同目录共享已生成知识，不同落点分别生成与验证 | T01–T03、T05、T08 |
| 控制用量和环境改动 | 生成与 Dreaming 共用一个明确选择的 Provider。本期支持本地 Agent 与直接 API。逐模块授权，Git 忽略只有是或否。可在正式接入前单次试用 | T04、T07、T10 |
| 确认记住了什么 | 对照实际结果与生成历史，允许明确要求 Agent 当场新增受保护的条目 | T06、T09 |

**交付判断**。同样的选择通过两个入口得到相同作用范围。来源按宿主项目驱动，多个项目落点分别写入、生成与重试；两个宿主同目录可共享一份知识，关闭其中一个来源后不会继续采集该来源。用户可以在确认前退出，也可以只体验一次，且能区分配置完成与真正生效。

完整问答、默认值和例外见[产品设计](docs/superpowers/specs/2026-12-29-onboarding-design.md)。实施顺序与跨宿主样例见[独立任务清单](docs/superpowers/plans/2026-12-29-onboarding.md)。本期不增加常驻客户端、逐会话长期权限矩阵或跨目录知识同步。

**交付状态**：T01–T14 已在本地开发分支集成并通过联合验收（详见计划索引与 `test/unit-onboarding.test.ts`），未发版；npm 版本与发布保持 `0.1.0-alpha.2`。
