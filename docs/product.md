# 产品口径

> 适用版本：**`0.1.0-alpha.2`**。本文件是日常开发与对外表述的精炼产品口径；完整需求与演进设计见 [PRD.md](../PRD.md)，高层技术蓝图见 [TECH_SPEC.md](../TECH_SPEC.md)，接口契约见 [contracts.md](./contracts.md)，实现见 [architecture.md](./architecture.md)，ADR 见 [decisions.md](./decisions.md)。

## 统一接入与会话生成（T01–T14 已交付）

用户可以自己运行 `smarter-memory`，也可以请 Agent 按同一份引导协助接入。用户选定会话来源、共用的生成模型和授权范围。各 Agent 分开记录处理进度，同一目录共享项目记忆；来源按宿主发现的项目驱动并落到各自项目目录，多落点分别写入、生成和验证；宿主模块可按宿主独立授权。当前已选项目与以后新项目的启用策略相互独立，当前选择通过 `overrides` 显式保留。

[引导与产品规则](superpowers/specs/2026-12-29-onboarding-design.md) · [独立任务与验收](superpowers/plans/2026-12-29-onboarding.md)

下文记录当前实现：单一 Skill（含按需 `references/` 分册）、裸命令行式引导与 `setup` 机器接口、Direct API、可选 Git 忽略规则、`memory_add` 与跨宿主来源进度均已落地；旧全屏入口及其引导 RPC 已移除。

## 1. 一句话定位

**面向 Codex / Antigravity / Claude Code 的跨平台、项目级分层记忆系统**：新会话启动时异步整理历史，把值得留下的项目事实按可配置的「页」结构沉淀进项目自己的 SQLite（L1 事实账本）；Codex、Antigravity 与 Claude Code 共享这份记忆，经同源浅召回引导先看页目录、再做页内 0-LLM 检索；Agent 或人编辑过的内容永不被自动沉淀回滚；开发分支通过后台 Dreaming 在 L1 护栏之上单向生成 L2 主题 Markdown 与 L3 顶层工作雷达。全部资产留在 `<project>/.smemory/`。

## 2. 目标用户与场景

- 在**同一个项目**里长期使用 Codex、Antigravity 或 Claude Code（或多者切换）的个人开发者（支持 macOS / Linux / Windows，不限是否 git 仓库）。
- 跨会话续做、不想反复交代项目约定 / 踩过的坑 / 上次做到哪；希望记忆「看得见、改得动、不会被模型回滚、不污染项目代码仓」。
- 不在目标内：团队共享知识库、跨项目记忆市场、云同步、重型向量检索服务。

## 3. 分层记忆模型与核心概念

L0–L3 **不是谁替代谁**，而是角色、结构形态、内容粒度与服务对象各司其职：

| 概念 | 定义 | 状态 |
| --- | --- | --- |
| **L0 · 原始轨迹** | 宿主本地日志（Codex `sessions/*.jsonl` / Antigravity `transcript.jsonl` / Claude Code `projects/*/*.jsonl`），只读底材与溯源依据。 | ✅ 已接入 |
| **L1 · 结构化事实账本** | `<project>/.smemory/memory.db` 中的原子级结构化条目（控制字段 + 业务字段），负责高精度检索、单条纠偏、热度统计与防回滚护栏。 | ✅ 已落地 |
| **L2 · 主题知识表征** | `<project>/.smemory/wiki/*.md`：由 Dreaming 跨页综合产出的模块/主题级连贯文档（**禁止镜像 9 个 L1 页**），面向人类审阅与 Agent 复杂任务深度参考。 | 🧪 Phase 2 已实现（[Unreleased]） |
| **L3 · 顶层工作雷达** | `<project>/.smemory/MEMORY.md`：严格有界篇幅（默认 ≤120 行 / 6000 字）的项目全局地图、硬红线、当前主线与向下指针，面向每次新会话开场视野。 | 🧪 Phase 1–2 已实现（[Unreleased]） |
| **Dreaming（离线整合）** | 低频异步把 L1 事实向上提炼为 L2/L3 Markdown 的过程（消歧纠错、跨页综合、按 `protection` / `use_count` / 时效做晋升与沉降），单向派生、不做双向 HTML 锚点回填。 | 🧪 Phase 1–2 已实现（[Unreleased]） |
| **生成（generate / deposit）** | 从 L0 session 到 L1 结构化条目的向前捕获过程（`SessionStart` 异步沉淀 + `bootstrap` 一次性冷启）。 | ✅ 已落地 |
| **页（page）** | L1 的结构单元：`id / title / description / fields / include / exclude / signals`。定义在 `<project>/.smemory/config.yaml`，默认 9 页预设。 | ✅ 已落地 |
| **条目（item）** | 一页里的一条结构化记忆 = **控制字段**（引擎维护：`id, project_key, page, title, status, protection, version, use_count, last_used_at, created_at, updated_at, invalidated_at/reason`）+ **业务字段**（`fields`，由页定义声明，不做置信度/过期时间等功能预设）。 | ✅ 已落地 |
| **召回与浅引导** | 无重型 Hook 强制注入；通过同源 `RECALL_INSTRUCTIONS`（MCP `initialize.instructions` + Codex 用户级 `~/.codex/AGENTS.md` 可逆托管块 + Antigravity `rules/AGENTS.md` + Claude Code `~/.claude/CLAUDE.md`）+ 单一 Skill（按需读取 `references/` 分册），引导 Agent 先 `memory_pages` 看目录，再 `memory_search(page, query)` 页内 0-LLM 检索。 | ✅ 已落地 |
| **反馈（edit）** | `memory_edit`：只编辑已有 `active` 条目的标题/字段；不新增、不删除、不直接作废。 | ✅ 已落地 |
| **主动新增（add）** | `memory_add`：用户明确要求记住某条项目事实时新增受保护条目（`protection=1`、`source=agent`）；只接受有效页与声明字段，同页同名（含已作废）冲突返回已有 ID，不覆盖或复活。 | ✅ 已落地 |
| **项目级目录** | 项目根 = 向上查找到含 `.smemory/` 的目录（跳过全局 `SMARTER_MEMORY_HOME`），否则为 `cwd`；一个项目一个 daemon、一份配置与数据库。不要求 git；Git 忽略仅在用户确认的接入流程中可选追加一次 `.smemory/` 规则。 | ✅ 已落地 |

## 4. L1 默认 9 页结构

| 页 | id | 用途 | 业务字段 | 信号（0-LLM 门控，节选） |
| --- | --- | --- | --- | --- |
| 导航 | `nav` | 代码库结构、入口、运行方式 | `area` 模块·`what` 是什么·`entry` 入口·`howto` 怎么构建/验证 | `## Files` / `## Commands` 段存在 |
| 约定 | `convention` | 明说或隐性的规矩、边界、红线 | `rule` 规则·`scope` 范围·`why` 为什么 | 必须/禁止/不要/不得/约定/规范/红线/约束/… |
| 避坑 | `pitfall` | 现象、根因、解法 | `symptom` 现象·`cause` 根因·`fix` 解法·`where` 涉及文件 | FAILED / error / 失败 / 报错 / 踩坑 / … |
| 动态 | `recent` | 近期改动、决策、做到哪、下一步 | `event` 事件·`why` 依据·`status` 状态·`next` 下一步 | 决定/决策/取舍/重构/迁移/切换/改为/待续/TODO/… |
| 经验 | `experience` | 可复用做法 | `scene` 场景·`practice` 做法·`why` 依据·`boundary` 边界 | 经验/做法/套路/复盘/下次/以后/有效/… |
| 偏好 | `preference` | 人/团队的习惯、偏好、雷区 | `who` 对象·`pref` 偏好·`apply` 怎么照做 | 偏好/喜欢/习惯/风格/口味/称呼/… |
| 环境 | `environment` | 本机与工具链事实 | `item` 工具/路径·`fact` 事实·`limit` 限制 | 环境/路径/CLI/凭证/token/代理/端口/安装/版本/npm/… |
| 指针 | `pointer` | 去哪儿看 | `name` 名称·`loc` URL/路径/ID·`when` 何时去 | URL / 文档 / 看板 / 链接 / 入口 / … |
| 术语 | `term` | 术语、缩写、内部系统名 | `term` 术语·`meaning` 含义·`alias` 别称 | 术语/简称/缩写/别名/指的是/含义/… |

每页都有 `description`、`include`（收录）、`exclude`（排除）；全部写在 `.smemory/config.yaml`，可增删页、改字段、调整收录规则与 L2/L3 章节结构。精确默认值以 `src/memory-config.ts` 为准，见 [contracts.md](./contracts.md#2-configyaml)。

## 5. 核心特征（F1–F7）

- **F1 配置驱动结构**：L1 页、字段、规则、prompt 单一来源派生；改配置按请求即时生效，不改引擎。
- **F2 惰性异步生成**：`SessionStart` 钩子只入队、不输出；后台异步捞取本项目近期未沉淀历史会话（排除当前会话），配合低信号门控与单次合并抽取；daemon 不可达时 spool 兜底并懒启动。
- **F3 召回先目录后页内 + 同源浅引导**：`RECALL_INSTRUCTIONS` 与单一 Skill（含按需参考资料）引导 Agent 先 `memory_pages` 看目录，再 `memory_search` 页内 0-LLM 词法检索（带标准 MCP 只读 annotations）。
- **F4 反馈与主动新增**：`memory_edit` 只能改已有 `active` 条目的 title/fields；`memory_add` 只在用户明确要求时新增 `protection=1` 条目；不提供删除、作废或复活，同页同名冲突返回已有条目 ID。
- **F5 防回滚**：Agent 编辑或主动新增 `protection=1`、人工 `protection=2` 只升不降；受保护条目不被自动沉淀覆盖或作废；已作废条目不复活；守卫命中记入 trace，并作为未来 L2/L3 Dreaming 的硬约束。
- **F6 多宿主可控与可逆**：支持 Codex、Antigravity 原生 Plugin 与 Claude Code skills-directory plugin 共享 `.smemory/memory.db`；配套单一 Skill（接入/配置/记忆/排障分册）、裸命令行式引导与 `setup` 机器接口；模块可按宿主独立授权，多项目按各自落点隔离生成与进度；`uninstall` 按 manifest 精确还原宿主配置，保留项目数据与独立安装的 Skill。
- **F7 本地存储与跨平台**。记忆保存在项目内，模型请求由本机 `codex exec`、`agy -p`、`claude -p` 或 OpenAI Compatible 直接 API 交给用户选定的服务处理（生成与 Dreaming 共用同一配置）。离线演练可用 `mock`。支持 macOS、Linux 和 Windows。

## 6. 边界与非目标

- 不修改项目内源码、Git 历史或项目级 `AGENTS.md` / `CLAUDE.md`；项目内只创建 `.smemory/`，并仅在接入确认时可选向 `.gitignore` 追加一次 `.smemory/` 规则（非 Git 项目跳过，关闭则不写）。安装 Codex 时默认在**用户级** `~/.codex/AGENTS.md` 写入可逆托管块（可 `--no-agents-md` 关闭）；Antigravity 写入独立 Plugin 内 `rules/AGENTS.md`；Claude Code 写入 `~/.claude/CLAUDE.md` 托管块（同样可 `--no-agents-md` 关闭）。
- 当前不做重型 Hook 强制注入 / 会话摘要 / 关键词轻推（L3 `MEMORY.md` 未来也优先走 Pull / 文件读取验证）。
- 不做 L1 条目到 Markdown 的 1:1 投影与 HTML 注释双向回填；规划中的 L2/L3 Markdown 均为 Dreaming 单向派生（人工固化规则走独立 `PINNED.md` 或 `memory_edit`）。
- 不做跨项目共享、团队协作、云同步、向量检索服务。
- 不做删除或直接作废单条记忆的工具；作废只来自生成侧 reconcile op（并受守卫保护）。
- 不预设通用功能字段（置信度、生效条件、过期时间等）。

## 7. 交互契约（摘要）

- **Codex / Antigravity / Claude Code → 记忆**：MCP 4 工具 `memory_pages` → `memory_search(page, query)` → `memory_add(page, title, fields, reason?)` / `memory_edit(id, title?, fields?, reason?)`；配合同源浅召回引导与单一 Skill。
- **记忆 → 自动生成**：唯一入口 `SessionStart` 钩子异步入队捞取历史会话；`bootstrap` 用于一次性冷启。
- **人 → 记忆**：裸命令 `smarter-memory` 行式引导与一屏状态、`setup` 重配；CLI `pages/list/show/search/edit/clear`；`edit` 固定 `actor=human`（`protection=2`）。
- **人对自动生成的否决**：当前通过编辑锁定（`protection=2`）或清空当前项目数据；单条作废入口留待后续评估。

## 8. 术语表

| 术语 | 含义 |
| --- | --- |
| L0 / L1 / L2 / L3 | 四层记忆：L0 宿主原始日志 · L1 SQLite 结构化事实账本（已落地）· L2 主题 Markdown 表征（`[Unreleased]` 已实现）· L3 有界 `MEMORY.md` 顶层雷达（`[Unreleased]` 已实现） |
| page / 页 | L1 的一种结构化记忆分类（`.smemory/config.yaml` 定义） |
| 控制字段 / 业务字段 | 引擎维护的系统字段 / 页声明的内容字段（`fields`） |
| protection | `0` 自动生成；`1` Agent 纠偏或主动新增；`2` 人工编辑（CLI）；只升不降 |
| invalidated | 已作废，不再被召回，不可被编辑或复活；规划中作为 Dreaming 反例黑名单 |
| catalog / 页目录 | `memory_pages` 返回的页清单（用途、字段、active 条数） |
| deposit | 把 L0 session 向前捕获成 L1 条目的过程（`bootstrap` 或 `SessionStart` 异步捞取触发） |
| dreaming | 离线异步整合过程（Phase 1–2 已在 `[Unreleased]` 实现）：以 L1 护栏为约束，单向生成/更新 L2 专题 `wiki/*.md` 与 L3 顶层雷达 `MEMORY.md` |
| `.smemory/` | 项目内稳定目录：`config.yaml` / `memory.db` / `MEMORY.md` / `wiki/` / `PINNED.md`（可选）/ `runtime/` / `spool/` |

## 9. 表述红线

- 不把未发版分支（`[Unreleased]`）上的 L2/L3 Dreaming 写成已发布的 `0.1.0-alpha.2` npm 包能力。
- 不说「自动注入」「轻推」「hook 摘要」——当前没有 Hook 注入，召回靠浅引导 + Agent 主动调工具。
- 不说「Markdown 双向同步 / 1:1 视图投影」——已下线且不再采用；未来 Markdown 属于 L2/L3 单向整合表征。
- 不说「完全不写任何 `AGENTS.md`」——应精确表述为「绝不修改项目内 `AGENTS.md`；Codex 安装默认在用户级 `~/.codex/AGENTS.md` 写入可逆托管块（支持 `--no-agents-md`）」。
- 不说 `memory_add` 可删除、作废或复活条目——它只在用户明确要求时按有效页与声明字段新增受保护条目；`memory_edit` 只编辑已有 active 条目。
- 不说「跨项目」「团队共享」「云同步」；不再宣传已下线的旧全屏入口或旧引导 RPC。
- 不把「置信度 / 生效条件 / 过期时间」当作已有字段描述。

## 10. 成功标准

- 新项目 `init` → `bootstrap` 后，Codex、Antigravity 与 Claude Code 仅凭 `memory_pages` + `memory_search` 能在正确页找到共享条目。
- 任意 Agent / 人工编辑后的条目，在重复沉淀同一会话时保持不变（守卫命中可观测）。
- 配置新增一页后（按请求重新加载，daemon 无需重启），新页即可被生成与检索。
- macOS / Linux / Windows 三平台自动化测试与真机核心链路闭环通过。
