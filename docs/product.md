# 产品说明（产品口径 · 权威来源）

> 适用版本：**v0.1.0 原型**（M1–M3 已落地：底座、冷启与沉淀 DAG、在线消费与自愈；M4 评测基础设施已就绪；TUI 与一次性引导冷启、本地 Codex provider 统一已落地）。
> 本文是产品口径的**唯一权威来源**。README 是入口摘要，其余文档是技术展开，均不得与本文冲突；口径变更须先改本文（见 [maintenance.md](./maintenance.md)）。
> 文中标记「V1 实现」的内容以当前代码为准；标记「规划」的内容尚未实现。

---

## 1. 一句话定位

**Smarter Memory 是给 Codex 装的本地业务记忆层：把会话里值得留下的项目事实压成四类可编辑的记忆页，在之后的会话里按需轻推与深查，并且永远不会把 agent 或人纠正过的结论回滚。**

展开成三句：

- **记什么**：只记「这个项目的业务事实与教训」——代码导航、隐性约定、踩过的坑、近期动态；不记通用编程知识，不记个人偏好。
- **怎么用**：平时静默；关键节点用 ≤400 字摘要或 1–2 条提示轻推；需要细节时由 agent 主动 `memory_search` 深查。
- **怎么管**：数据全部存在本机，SQLite 是真源、Markdown 是可读视图；人直接改 Markdown 即生效并锁定，agent 可纠偏但不可回滚，人可一键停用、清空、卸载。

**一句话对比**：它不训练模型，不建向量库，不连云；它是 Codex 的 hooks + MCP 两个薄壳，外加一份随安装写入的 Codex Agent Skill，卸载即还原。

---

## 2. 目标用户与典型时刻

**目标用户**：长期用 Codex 在同一个（或少数几个）代码仓库里干活的工程师，单机、个人使用。

| 时刻 | 场景 | 产品期望 |
| --- | --- | --- |
| **T1 新会话冷启动** | 开新会话，不想重新解释项目结构 | 一次 SessionStart 摘要（≤400 字）让 agent 知道「有什么、去哪查」 |
| **T2 长任务中段** | 正改某个文件、跑某条命令、刚报某个错 | 只推相关的 1–2 条约定/避坑，同一会话不重复推 |
| **T3 隔天续做** | 不记得上次做到哪、为什么这么决策 | `recent` 页 + 摘要承接上下文，决策带依据 |
| **T4 记忆过时** | agent 发现记忆与当前代码不符 | agent 主动纠偏并留痕；纠偏结果不会被下一次沉淀覆盖 |
| **T5 人工审阅** | 想知道它记住了什么、想亲手改一条 | 打开本机 Markdown 直接改，改完即锁定生效 |

**V1 非目标用户**：团队共享知识库、跨项目个人助理、非 Codex 的 Agent 宿主（协议层是 Codex hooks + MCP 与 `.agents/skills` 分发，通用化属规划）。

---

## 3. 问题定义

| 现象 | 没有 Memory 时 | 有 Smarter Memory 后 |
| --- | --- | --- |
| 每次新会话重摸代码 | 反复 grep、读目录、找入口 | 冷启摘要 + `nav` 页给出主链路与入口 |
| 隐性约定只活在上次对话 | 违反约束、返工 | `convention` 页在相关文件/命令出现时轻推 |
| 同一个坑踩两次 | 重复排障 | `pitfall` 页按错误指纹/命令在 PostToolUse 触发 |
| 跨天任务断片 | 忘记决策与待续事项 | `recent` 页沉淀阶段性决策与下一步 |
| 记忆塞爆上下文 / 不可信 / 改不了 | 大而全的「记忆文件」很快腐烂 | 有预算、有去重、有守卫、可手改、可溯源 |

---

## 4. 特征清单（F1–F6）

F 编号来自原始 PRD，对外沟通、评测与路线图统一使用这套编号。

| 编号 | 特征 | 用户可感知的行为 | V1 实现锚点 | 验收信号 |
| --- | --- | --- | --- | --- |
| **F1** | **冷启（引导中的一次性过程）** | `smarter-memory tui` 首次引导里对当前项目取最近 k（默认 5）个 Codex 会话做一次性冷启，完成后记住引导完成态，之后不再自动进入；CLI `smarter-memory bootstrap` 保留为自动化/高级入口，自身幂等 | `tui/app.ts`、`daemon/server.ts`（onboarding_*）、`deposit/engine.ts`、`session-reader.ts`、`sessions` 表 | 首次引导后四类记忆有内容；再次打开 TUI 直接进主界面；同会话 `already_deposited` 跳过；维护页重置引导只清标记不清记忆 |
| **F2** | **轻触达 + 主动深查** | 5 个 Hook 静默运行，命中才注入 ≤2 条提示；需要细节时 agent 调 `memory_search` 做三段深查 | `consume/push.ts`、`consume/search.ts`、`shell/hook.ts`、`shell/mcp.ts` | Hook 预算 10–25 ms；同一会话同一事件同一条目不重复推；深查能短路就不调 LLM |
| **F3** | **全链路溯源** | 每条记忆可查到从哪来、谁改的、改前改后；搜索结果带 sources | `revisions` 表、`SourceInfo`、`show` 命令 | `show <id>` 返回完整 revision trail；search 结果每条带 `sources[]` |
| **F4** | **自主纠偏 + 防回滚** | agent 用 `memory_mutate` 纠偏（protection=1）后，自动沉淀不得覆盖/作废；已作废条目不复活 | `store` + `deposit/stage2.ts` 守卫、`blocked_protected / blocked_resurrect / missing_item` | 守卫命中数进 `totals.guards`；E2E 覆盖两类回滚场景 |
| **F5** | **任务后异步增量沉淀** | 会话结束（Stop）只入队，后台去抖 1.5 s 后处理；不拖慢会话 | `jobs` 表、`spool/` 兜底、Stage1 压缩、四分类局部 DAG | 压缩率 ≥70%（fixture 实测）；无信号类别不调 LLM；`job_errors` 有计量 |
| **F6** | **用户最小掌控** | 4 个 Markdown 文件可直接读改；CLI 可查看/纠偏/同步/清空/停用；TUI 提供概览/记忆浏览编辑作废/深查/状态/维护；`uninstall` 精确还原 Codex 配置 | `markdown.ts`、`installer.ts`、`tui/`、CLI `tui/list/show/search/mutate/sync/clear/disable/enable/uninstall` | 手改回填即 `protection=2`；TUI 人工编辑/作废即 `protection=2`；`uninstall` 后 `hooks.json`/`config.toml`/skill 与原文件深等（用户改过 skill 则保留） |

---

## 5. 功能边界

### 5.1 V1 做什么（In Scope）

- **宿主**：Codex CLI 的 hooks（`~/.codex/hooks.json`）、MCP server（`~/.codex/config.toml` 托管块）与用户级 Codex skill（`~/.agents/skills/smarter-memory/SKILL.md`）。
- **记忆模型**：固定四类（`nav / convention / pitfall / recent`），项目级隔离，每类一个 Markdown 文件。
- **读**：5 个 0-LLM Hook（SessionStart 摘要、UserPromptSubmit / PreToolUse / PostToolUse 轻推、Stop 仅入队）+ MCP `memory_search`（三段深查，仅歧义时调用 Judge）。
- **写**：首次引导中的一次性冷启 / `bootstrap`（最近 k 会话）与 `Stop` 异步沉淀；Stage1 确定性压缩 → 四分类局部 DAG（extract → 条件 reconcile → 守卫 apply）。
- **治理**：防回滚守卫、`memory_mutate`（agent 纠偏，protection=1）、Markdown 手改回填（protection=2）、revisions 全量留痕。
- **掌控**：TUI（概览 / 首次引导 / 记忆查看与管理 / 检索 / 状态 / 维护）与 CLI：install / uninstall / doctor / status / list / show / search / mutate / sync / clear / disable / enable / daemon / tui；install 同时写入随包分发的 Codex skill（卸载可逆）。
- **运行形态**：单实例本地 daemon（Unix Socket），懒启动、空闲 60 s 退出；CLI / Hook / MCP 均可触发；失败一律 fail-open。
- **LLM 通道**：默认复用本机 `codex exec` 及其本地 Codex 配置（`~/.codex/config.toml` 的 model / model_provider / 自定义 `[model_providers.*]` / `openai_base_url` 与 `auth.json`，子进程显式继承 `CODEX_HOME`）；产品不保存独立 API key；测试/离线用 MockRunner；`SMARTER_MEMORY_LLM` 可切换。OAuth 等复杂鉴权（`auth.command`）由 Codex CLI 自己执行。
- **计量**：`metrics` 表记录 LLM 调用、tokens、Hook 命中、搜索/沉淀次数、守卫数、手改数。

### 5.2 V1 不做什么（Out of Scope / 非目标）

| 不做 | 原因 | 后续可能性 |
| --- | --- | --- |
| 跨项目／全局记忆、团队共享、云同步 | V1 作用域是「项目」，隐私边界是「本机」 | 规划中，需先定隐私与权限模型 |
| 向量检索 / embedding 索引 | 项目记忆规模小，分类路由 + 词法打分 + 按需 LLM 精排已够，且读路径要 0-LLM | 规模化后再评估 |
| 训练 / 微调模型 | 产品是检索与注入层，不碰权重 | 不做 |
| 自动改写用户的 prompt / 指令文件 | 轻推只追加 `additionalContext`，不替用户做决定 | 不做 |
| 非 Codex 宿主（Claude Code、Cursor…） | 协议按 Codex hooks / MCP 与用户级 Codex skill 落地 | 规划：MCP 部分天然通用，hooks/skill 需适配层 |
| Web / GUI 控制台 | V1 只提供终端 TUI 与 CLI，不引入浏览器/前端依赖；桌面端与移动端属规划 | 规划 |
| 记忆条目的硬性数量上限 | 用摘要截断（400 字）与推送上限（2 条）控预算；规模治理属规划 | 规划 |
| Windows 原生支持 | 依赖 Unix Socket 与 `node:sqlite`，当前面向 macOS / Linux | 规划 |

### 5.3 产品红线（不可违反的约束）

1. **不阻塞**：任何 Hook / MCP 路径在 daemon 不可用、超时、库损坏时必须放行（fail-open），退出码恒为 0。
2. **不回滚**：任何自动写入都不能覆盖或作废 `protection ≥ 1` 的条目，也不能复活已作废条目。
3. **不越权**：读路径（Hook、搜索路由与评分）不调用 LLM；LLM 只出现在沉淀与歧义精排。
4. **可反悔**：用户能停用、清空、卸载，且卸载后不残留对 Codex 配置的改动。
5. **真相优先**：当前代码现实 > 用户显式指令 > 业务记忆；记忆与现冲突时，先纠偏，不许硬套记忆。

---

## 6. 四类记忆（产品口径）

四类固定，不可自定义；每类一个 Markdown 文件，条目有标题（≤120 字）、正文（≤600 字）、触发条件（paths / commands / keywords / error_fingerprints）与保护级别。

| 页 | 文件 | 解决什么 | 收录（admit） | 排除（deny） |
| --- | --- | --- | --- | --- |
| **导航 `nav`** | `01-navigation.md` | 简化新任务初期的代码摸排 | 模块职责边界、核心入口位置、关键业务主链路、常用构建与验证路径 | 大段源码摘抄、完整目录树罗列、仓库 README 已有泛泛介绍 |
| **约定 `convention`** | `02-conventions.md` | 遵守项目隐性规矩，减少原则性失误 | 协作中确认的架构约束、数据与接口边界、业务特例、不可触碰的红线 | 指令文件已写明的个人通用风格、一次性临时口头要求 |
| **避坑 `pitfall`** | `03-pitfalls.md` | 避免重复踩坑与无效返工 | 已定位并解决的典型故障根因、被验证走不通的方案（负向知识）、环境与依赖暗坑 | 未经验证的猜测、低级拼写笔误、尚未收尾的排障流水账 |
| **动态 `recent`** | `04-recent.md` | 跨会话衔接上下文，避免断片 | 近期落地的核心改动背景、阶段性技术决策及取舍依据、待续工作上下文 | 过期日常琐碎记录、已被推翻且无警示价值的旧状态 |

**写作与治理原则**：

- 一条只讲一件事，标题写成可检索的短句（「X 模块入口在 Y」「不要在 A 处做 B」）。
- 触发条件尽量具体到路径、命令或报错指纹，否则 Hook 命中不到、深查也排不上。
- 沉淀顺序（也是冷启补齐顺序）：`nav → convention → pitfall → recent`。
- 无信号不调用 LLM：没有对应证据的类别直接跳过（trace 里记 `skipped: no_signal`）。
- 条目「过时」用 `invalidated` 标记而非删除；历史版本永远保留在 `revisions`。

---

## 7. 交互契约（产品视角）

### 7.1 轻推（Push，0-LLM）

| 事件 | 何时 | 注入内容 | 上限 | 去重 |
| --- | --- | --- | --- | --- |
| `SessionStart` | 新会话开始 | 摘要块 `<smarter-memory …>`：项目名、导航标题、约定/避坑/动态的条数与首条标题 | ≤400 字（`DIGEST_MAX_CHARS`） | 无（每会话一次） |
| `UserPromptSubmit` | 用户发消息 | `<smarter-memory-hint>`：命中的条目「[分类] 标题: 正文首行」 | 2 条 | 同会话同事件同条目只推一次 |
| `PreToolUse` | 执行文件/命令工具前 | 同上，按路径/命令精确命中 | 2 条 | 同上 |
| `PostToolUse` | 工具返回后 | 同上，按错误指纹命中 | 1 条 | 同上 |
| `Stop` | 会话结束 | 不注入；仅入队异步沉淀（daemon 不在时写 `spool/` 兜底） | — | — |

### 7.2 深查（Pull，`memory_search`）

Agent 主动调用，四步：**分类路由 → 条目定位（0-LLM 打分）→ 短路判定 → 仅歧义时 Judge 精排**。

- 路由：按分类词表把查询映射到 1–4 个候选类（无命中则全类）。
- 打分：标题/正文/触发词（paths、commands、keywords）词法加权；同义词按 0.5 权重。
- 短路：候选只有 1 条，或第一名分数 ≥ 第二名 2 倍 → 直接返回，不调 LLM。
- 精排：仅当候选 ≥2 且分差接近时调用 Judge（输入最多 `max(8, 2×limit)` 条），相关度 < 0.35 的丢弃；Judge 失败保留词法序。
- 返回：`strategy`（empty / short_circuit / judge / judge_fallback）、路由分类、候选数、tokens、延迟、命中条目（含 triggers 与 `sources[]`）。

### 7.3 沉淀（Deposit，异步）

- 触发：TUI 首次引导中的一次性冷启或 CLI `bootstrap`（最近 k 个会话）；`Stop`（任务后，去抖 1.5 s 后处理）。
- 流程：读会话 → Stage1 确定性压缩 → 按类别信号决定是否进入该类 DAG → `extract`（LLM）→ 条件 `reconcile`（仅当出现 update/invalidate、同批次重名或与既有标题冲突）→ `applyOps`（确定性守卫）→ 写 Markdown 视图。
- 幂等：同一 `session_id` 已沉淀则跳过（`already_deposited`）；重复 `bootstrap` 不会重复写。
- 失败：单类失败只记录该 trace 与 `job_errors`，不影响其他类；任务失败不阻塞会话。

### 7.4 纠偏（Mutate）

- **agent 纠偏**：Codex 通过 MCP `memory_mutate(action=update|invalidate, reason=…)` 修正过时记忆 → `protection=1`，留 revision（source=`agent`）。
- **人改**：TUI 记忆详情 `e`/`i`、直接编辑 Markdown、或 `smarter-memory mutate …` → `protection=2`（Markdown 手改在下次同步时识别并回填）。
- 纠偏后的条目：自动沉淀**不得覆盖、不得作废**；只能由人再次显式修改。

### 7.5 用户掌控（最小充分集）

| 想做什么 | 怎么做 |
| --- | --- |
| 首次引导 / 一次性冷启 | 在项目目录运行 `smarter-memory tui`，按四步引导完成；之后自动增量沉淀 |
| 看产品概述与当前状态 | `smarter-memory tui` → `1` 概览 / `4` 状态（含本地 Codex provider、doctor、计量） |
| 看记住了什么 | `smarter-memory tui` → `2` 记忆（四类/过滤/含已作废，`Enter` 详情）；或打开 `$SMARTER_MEMORY_HOME/projects/<project_key>/01~04-*.md`；或 `smarter-memory list [--category]` |
| 查一条的来龙去脉 | `smarter-memory show <item_id>`（条目 + 完整 revisions） |
| 改一条 / 作废一条 | TUI 详情 `e` 编辑或 `i` 作废（填写原因，`protection=2`）；或直接改 Markdown，下次 sync 回填并锁定；或 `smarter-memory mutate` |
| 深查一条记忆 | TUI → `3` 检索（同 MCP `memory_search`）；或 `smarter-memory search <query>` |
| 停用 | `smarter-memory disable`（写 `disabled` 标记，Hook 直接返回）；`enable` 恢复 |
| 清空本项目记忆 | `smarter-memory clear --yes` |
| 卸载 | `smarter-memory uninstall`（还原 `hooks.json` / `config.toml`，保留记忆数据目录） |
| 排查环境 | `smarter-memory tui` → `4` 状态；或 `smarter-memory doctor` / `status` |
| 对另一个项目补一次冷启 | TUI → `5` 维护 → 重新运行首次引导（只重置引导标记，不清记忆）；或 CLI `bootstrap --cwd <dir>` |

---

## 8. 真相优先级与冲突仲裁

**当前代码现实 > 用户显式指令 > 业务记忆**

- 记忆是「上次看到的事实」，不是命令；与当前代码、测试、用户指令冲突时，以现实为准。
- agent 发现记忆过时，应调用 `memory_mutate` 说明原因（reason 必填）；这比默默忽略更好——下次会话不再被误导。
- 记忆之间冲突时，新的、来源更权威（人改 > agent 纠偏 > 自动沉淀）的赢；旧版本留在 `revisions` 里可追溯。

---

## 9. 异常与兜底矩阵

| 情形 | 系统行为 | 用户感知 |
| --- | --- | --- |
| daemon 未运行 | Hook/CLI/MCP 懒启动，最多等 2.5 s | 首次请求略慢，随后正常 |
| daemon 启动失败 / 超预算 | 该次 Hook 静默跳过（exit 0）；Stop 写 `spool/` 等下次补 | 无报错，会话不受影响 |
| `memory.db` 打不开或损坏 | 读路径返回空、写路径报错；不会破坏 Codex | 功能降级为「没有记忆」 |
| Codex 会话 `state_*.sqlite` 损坏 | 回退到上一个可用版本；都不可用才用 JSONL 兜底扫描 | 项目归组仍尽量正确 |
| `codex exec` 不存在 / 超时（180 s） | 本次沉淀失败，记 `job_errors`，不影响其他任务 | 记忆中少一批，可手动 `bootstrap` 重试 |
| LLM 输出不是合法 JSON / 字段非法 | schema 级校验直接丢弃非法 op（`validateOps`） | 不写脏数据 |
| `Stop` 时 daemon 不在 | 写 `spool/<ts>-<pid>.json`，daemon 下次启动补消费 | 不丢沉淀 |
| 手改 Markdown 写坏格式 | 解析失败的块被忽略并保留原文；下一次自动写回前先做手改检测 | 不静默覆盖人的内容 |

---

## 10. 与相邻方案的关系

| 相邻方案 | 关系 | 说明 |
| --- | --- | --- |
| **Codex 原生 memories** | 共存、不替代 | 我们只在沉淀时用 `codex exec` 做一次性提取，并显式传 `--no-read-memories`（不支持则 `-c features.memories=false`），避免递归与双重注入；不修改 Codex 自带的 memory 行为 |
| **AGENTS.md / 指令文件** | 分工 | 指令文件写「规矩」（应该怎么做）；Smarter Memory 记「事实与教训」（这个项目实际是什么样） |
| **通用记忆 MCP（mem0 等）** | 不同边界 | V1 是本地、单机、项目级、无向量库、无云服务；强调「可读可改可回滚」而不是「自动记住一切」 |
| **RAG / 代码索引** | 互补 | 代码索引回答「代码现在是什么」；Smarter Memory 回答「上次踩过什么、为什么这么做」 |

---

## 11. 成功指标与验收

评测矩阵与指标定义见 [evaluation.md](./evaluation.md)。V1 的功能验收基线：

- **功能**：`npm test` 45 项通过（30 单测 + 15 步 E2E）；覆盖本地 Codex config 解析、TUI 渲染与选择器、onboarding 一次性引导生命周期（完成/重置不清记忆）、非 TTY 行为、Codex skill 安装/备份恢复/卸载保留用户修改，以及 install → bootstrap → 5 Hook → MCP → 防回滚 → 手改回填 → disable/enable → 计量 → uninstall 精确还原 → 空闲退出/懒重启；`npm run eval:test` 35 项、`npm run eval:smoke` 13 项检查通过。
- **成本**：读路径 LLM 调用 = 0；Hook 预算 10–25 ms（可配置）；Stage1 压缩率 ≥70%（fixture 实测）；深查默认能短路就不调 Judge。
- **安全**：全本地数据；除用户自己的 `codex exec` 外无任何网络请求；无遥测。
- **可控**：手改即生效并锁定；`uninstall` 后 Codex 配置与原文件逐字节一致（manifest 记录哈希校验）。

---

## 12. 术语表

| 术语 | 含义 |
| --- | --- |
| 项目（project） | 一个 Codex 项目（`project_key` 形如 `p_<sha1[:10]>`，无法识别时为 `p_default`） |
| 记忆页 / 视图（view） | `projects/<project_key>/0X-*.md`，SQLite 的只读镜像（可手改回填） |
| 条目（item） | 一条记忆：标题 + 正文 + triggers + status + protection + version |
| triggers | 触发条件四元组：`paths`、`commands`、`keywords`、`error_fingerprints` |
| protection | 保护级别：`0` 自动沉淀 / `1` agent 纠偏 / `2` 人工修改或手改 Markdown |
| 轻推（push） | Hook 注入 `additionalContext` 的 0-LLM 行为 |
| 摘要（digest） | SessionStart 注入的 ≤400 字总览块 |
| 深查（pull / search） | MCP `memory_search` 的三段检索 |
| 深查短路（short_circuit） | 候选唯一或第一名显著领先时跳过 Judge |
| Stage1 | 沉淀前的确定性压缩（纯函数，0-LLM） |
| 局部 DAG | 四类各自独立的 extract → reconcile → apply 流程 |
| reconcile | 仅在有冲突/重复时触发的第二次 LLM 合并 |
| 守卫（guard） | applyOps 的确定性防回滚规则：`blocked_protected` / `blocked_resurrect` / `missing_item` |
| 回填（sync） | 把 Markdown 中的人工修改同步回 SQLite 并锁定 |
| 冷启（bootstrap） | 首次引导中的一次性过程：从最近 k 个历史会话批量沉淀；CLI `bootstrap` 仍可作为自动化/高级入口 |
| 首次引导（onboarding） | `tui` 首次启动的四步向导（概述 → 环境检查 → 项目/k → 一次性冷启/结果）；完成态存 `meta` 表，之后不再自动进入 |
| 本地 Codex provider | `~/.codex/config.toml` 声明的模型通道（官方 openai 登录或自定义 `[model_providers.<id>]` 网关）；产品与 `eval/` 都复用它，不另配 key |
| spool | Stop Hook 在 daemon 不可用时的本地兜底队列 |
| Runner | LLM 调用通道：`CodexRunner`（真实）/ `MockRunner`（测试） |

---

## 13. 对外表述红线

写文档、做分享、和别人介绍时，以下说法**不能说**：

- ❌「自动学习你的所有偏好 / 一切都会被记住」 → ✅「按项目沉淀四类业务记忆（导航/约定/避坑/动态）」
- ❌「语义向量检索 / RAG」 → ✅「分类路由 + 词法打分 + 仅歧义时 LLM 精排」
- ❌「云端同步 / 团队共享」 → ✅「全本地、单机、项目级；不联网、无遥测」
- ❌「训练 / 微调 / 模型记忆」 → ✅「本地记忆层：检索 + 注入」
- ❌「绝不会出错 / 100% 准确」 → ✅「防回滚守卫 + 全链路溯源；可手改纠正」
- ⚠️ npm 当前**未发布**，对外只说「源码安装 / `npm pack`」；发布后再改口径（见 [maintenance.md](./maintenance.md) 发布检查单）。