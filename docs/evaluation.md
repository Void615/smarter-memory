# 评测口径（3×3 矩阵 · M4 契约）

> 来源：原始 PRD 的评测设计；结合 V1 已实现的埋点（`metrics` 表、`revisions` 表、`DepositSummary`）给出可执行口径。
> **状态（2026-12-25）**：M4 评测基础设施已落地在 [`eval/`](../eval/README.md)——以 SWE-Bench-CL 为标准，provider-ready；**评测与记忆生成统一复用本机 Codex 配置 provider**（`~/.codex/config.toml` + `auth.json`，隔离 `CODEX_HOME` 时继承 provider/model 并只合并 `features.memories`），另保留 openai / anthropic / mock 作为后备/离线通道。本文件保留**产品侧评测口径、埋点映射与实验 SOP**；运行手册、配置字段、判分命令与指标实现细节以 [eval/README.md](../eval/README.md) 为准。

## 1. 评测要回答的问题

> 在真实仓库的跨会话任务里，加了 Smarter Memory 相比「没有 Memory」和「Codex 原生 Memory」，是否在**效果**上更好、**效率**上更快、**成本**上可接受？

### 3×3 矩阵

| 组 \ 维度 | 效果（Effectiveness） | 效率（Efficiency） | 成本（Cost） |
| --- | --- | --- | --- |
| **A. 无 Memory**（关闭 hooks、不装、原生 memories 关） | 任务成功率等 | 轮次/tokens/wall-clock | 基线 |
| **B. Codex Native**（仅 Codex 自带 memories） | 同上 | 同上 | 同上 + 原生开销 |
| **C. Smarter Memory**（本产品；建议再加消融组） | 同上 | 同上 | 同上 + 本产品开销（hook 延迟、LLM 调用、磁盘） |

**消融组（可选，用于归因）**：C-no-judge（`SMARTER_MEMORY_RERANK_MIN=1` 使 Judge 恒不命中 → 退化词法）、C-no-guard（仅测试环境，代码层关闭守卫）、C-mock（`SMARTER_MEMORY_LLM=mock`，只测读路径行为）。

## 2. 基准与数据集

| 层级 | 基准 | 用途 |
| --- | --- | --- |
| **主评测** | SWE-Bench-CL | 跨会话长程任务；最能体现「冷启 + 续做 + 避坑」 |
| 专项 | DreamBench-SWE | 多轮/长程软件工程任务（按上游版本口径） |
| 专项 | SWE-CC | 代码改动/风格与约束类任务（按上游版本口径） |
| 专项 | SWE-Explore | 代码探索与导航类任务（按上游版本口径） |
| 快测 | LongMemEval | 长会话记忆召回（快速回归） |
| 快测 | MemoryAgentBench | 记忆 Agent 综合能力（快速回归） |

接入要求：固定数据集版本/commit、固定任务子集（先 20–30 题快测，再全量）、固定模型与 `codex` 版本，并在报告中注明。基准具体字段与官方指标以上游仓库为准；本文件只定义**本产品侧**如何采数。

**已接入（M4）**：主评测 SWE-Bench-CL 固定为 `thomasjoshi/agents-never-forget@74a38a90baace25635f3827ee2f98caff24b3768` 的 `data/SWE-Bench-CL-Curriculum.json`（8 条序列 / 273 个任务，下载后强制校验 sha256；`SWE-Bench-CL-Task-Stream.json` 的 `T_1..T_5` 格式同样可加载），pin 值与选择器见 [eval/README.md §2](../eval/README.md#2-评测标准swe-bench-cl)。其余基准（DreamBench-SWE、SWE-CC、SWE-Explore、LongMemEval、MemoryAgentBench）**仍是规划项**，尚未接入。

## 3. 指标定义

### 3.1 效果（Effectiveness）

| 指标 | 定义 | 采集方式 |
| --- | --- | --- |
| **任务成功率** | 基准官方判定通过 / 总任务数 | 基准 harness |
| **关键约束遵守率** | 任务中「必须/禁止」类约束被遵守的条数 / 被检查条数 | 人工或 LLM 评审 rubric，盲评 |
| **重复踩坑率** | 同一任务序列中重复出现同类已沉淀 pitfall 的次数 / 任务数 | 日志标注 + `pitfall` 命中记录 |
| **跨会话衔接正确率** | 第 N 次会话正确引用第 <N 次会话结论的比例 | 人工/LLM 评审 |
| **纠偏有效率** | `memory_edit`（v0.2 起替代 `memory_mutate`）后该记忆不再误导的条数 / 纠偏总数 | 抽检 `revisions`（`agent_edit`/`human_edit`，以及生成侧 `update`/`invalidate`） |
| **错误记忆污染率** | 被人工判定为错误/过时且仍在 active 的条数 / active 总数 | 人工抽检 `list` |

### 3.2 效率（Efficiency）

| 指标 | 定义 | 采集方式 |
| --- | --- | --- |
| **任务完成 wall-clock** | 开始到通过/放弃的秒数 | harness 计时 |
| **交互轮数** | 用户/Agent 往返次数 | harness 计数 |
| **工具调用数** | shell/读文件/搜索调用次数 | rollout JSONL |
| **Agent tokens（输入/输出）** | 被测 Agent 自身消耗的 token（不含本产品内部调用） | harness usage |
| **冷启时间** | 新会话开始到首次有效编辑的时间 | rollout 时间戳 |

### 3.3 成本（Cost）

| 指标 | 定义 | 采集方式 |
| --- | --- | --- |
| **本产品 LLM 调用次数** | 沉淀（extract/reconcile）+ 深查 Judge 的调用总数 | `metrics`：`llm_calls`、`llm_call` 明细 |
| **本产品 LLM tokens** | 同上，分输入/输出（可按 `detail.purpose` 拆分：`deposit_extract` / `deposit_reconcile` / `judge_rerank`） | `metrics`：`llm_tokens_in/out`、`by_kind` |
| **Hook 延迟 p50 / p95** | `hook` 明细的 `latency_ms`（daemon 侧 `server_ms` + 壳耗时） | `metrics` `kind=hook` |
| **深查延迟与策略分布** | `search` `detail.strategy`（empty/short_circuit/judge/judge_fallback）分布与延迟 | `metrics` `kind=search` |
| **Judge 触发率** | `strategy=judge|judge_fallback` / 全部深查 | 同上 |
| **Stage1 压缩率** | `1 - kept_chars/original_chars` | `DepositSummary.stage1[]`（bootstrap/stop 返回，或日志） |
| **存储占用** | `du -sh $SMARTER_MEMORY_HOME`；条目数/项目 | 手动或脚本 |
| **Job 错误率** | `job_error` / 全部 deposit job | `metrics.job_errors`、`jobs.status=error` |

### 3.4 试用与用量预览口径

接入引导的「先试试」与用量预览分开呈现三类信息，不互相替代：

| 项 | 口径 | 采集/验证方式 |
| --- | --- | --- |
| **计划规模** | 选中来源/项目/会话数与预计批次；查看计划不调用模型 | 选择器与预览输出（0 次 `llm_call`） |
| **用量参考** | 用同模型且会话规模相近的本机历史样本按每会话均值线性推算，标注样本条数；没有可比记录时显示「未知」 | `estimateUsage(samples, count, { model })`，纯本地计算，不请求模型 |
| **试用实耗** | 单会话试用实际耗时、调用数、输入/输出 Token；模型未返回 usage 时保持 `null`（显示「未知」，不得按 0 计入） | `runTrial(ref, runner)` 返回的 `TrialResult` |

**试用边界**：只对一个有效会话发起一次 `deposit_extract`，跳过 reconcile、正式落库、宿主变更与 Dreaming；不消费正式处理进度，试用后同一会话仍可正式入选。空会话、低信号或无信号会话返回原因且 0 次模型调用，不替换为其他历史；请求失败只报告一次，不重试、不扩大范围。预览与估算始终为 0 次模型调用。

**参考样例（不计入历史样本）**：本仓库 2026-12-28 单次 agy 记录中，5 个会话的提取用时 28 秒，输入 28,082、输出 3,441 Token；后续整合另耗 39.5 秒，输入 24,590、输出 5,189 Token。该样例只说明提取与整合两阶段的区别，不代表计价或时长承诺，也不能推算单会话试用费用。没有明确计价依据时不换算金额。

## 4. 埋点映射（V1 已有 → 指标）

**表**：`metrics`（明细）、`revisions`（溯源/守卫）、`jobs`（队列）、`items`、`sessions`、`pushes`。

| 指标 | 数据来源 | 备注 |
| --- | --- | --- |
| 本产品 LLM 调用/tokens | `metrics` `kind=llm_call`：`tokens_in`, `tokens_out`, `latency_ms`, `detail.purpose`, `detail.channel` | `llm_error` 单独记录失败（`detail.purpose`、`error`） |
| Hook 命中与延迟 | `metrics` `kind=hook`：`detail`（event、hit、items、note）、`latency_ms` | 汇总在 `MetricsSummary.hooks` / `hook_hits` |
| 深查策略分布 | `metrics` `kind=search`：`detail.strategy`, `detail.candidates`, `detail.results` | `MetricsSummary.searches` |
| 沉淀次数/跳过/守卫 | `metrics` `kind=deposit`（`detail` 含各类 `applied/guards`）、`kind=deposit_skipped` | `DepositSummary`（bootstrap 输出 / job 结果） |
| 手改回填 | `metrics` `kind=markdown_human_edit`：`detail.human_edits/human_created/human_deleted` | `MetricsSummary.markdown_human_edits` |
| 纠偏量 | `metrics` `kind=mutation`：`detail.action`, `detail.actor`, `detail.item_id` | `MetricsSummary.mutations` |
| 溯源与守卫明细 | `revisions`：`action`, `source`, `session_id`, `reason` | `show <id>` / SQL 查询 |

**常用查询示例**（SQLite）：

```sql
-- LLM 成本按用途拆分
SELECT json_extract(detail,'$.purpose') AS purpose, COUNT(*) n, SUM(tokens_in) tin, SUM(tokens_out) tout, SUM(latency_ms) ms
FROM metrics WHERE kind='llm_call' GROUP BY purpose;

-- 深查策略分布
SELECT json_extract(detail,'$.strategy') AS strategy, COUNT(*) n FROM metrics WHERE kind='search' GROUP BY strategy;

-- 被守卫拦下的回滚尝试
SELECT action, source, COUNT(*) n FROM revisions GROUP BY action, source ORDER BY n DESC;
```

**缺口（接 M4 时补）**：Hook 壳侧耗时（`server_ms` 已由 daemon 记录，包含在 `detail` 中与否以 `hook` 明细为准）；跨会话任务级 trace 关联（需要 harness 侧注入 `session_id` 标签或额外日志文件）；`jobs` 失败原因汇总接口（当前只有 `job_errors` 计数，明细在 `jobs.error`）。

## 5. 实验 SOP

1. **环境隔离**：每次实验用独立目录 `SMARTER_MEMORY_HOME=/tmp/eval/<run>/home`、`CODEX_HOME=/tmp/eval/<run>/codex`；`SMARTER_MEMORY_SOCKET` 也指向该目录，避免相互污染；实验前清理进程与 state DB。隔离 `CODEX_HOME` 从用户本地 Codex 目录继承 `config.toml`（provider/model/网关）与 `auth.json`，只覆盖/合并 `[features].memories`，保证没有 Memory / Native / 本产品三条条件走的是同一个本地 provider。
2. **三组配置**：
   - A：不安装本产品；确认 Codex native memories 关闭（`config.toml` 中 `[features] memories = false` 或等价设置）；
   - B：不安装本产品；打开 Codex native memories；
   - C：按 [quickstart.md](./quickstart.md) 路径 B 安装并完成一次 `bootstrap`（冷启成本单独计时、单独统计）。
3. **跑任务**：同一 harness、同一模型、同一工具权限与时限；每题固定 seed（如适用）；记录每会话耗时、轮次、工具调用、Agent tokens、结果通过情况。
4. **采本产品指标**：每跑完一组，`smarter-memory status --json` 导出 `metrics` 汇总并落盘；需要明细时直接 `sqlite3 memory.db` 导出 `metrics`/`revisions`。
5. **人工/盲评**：抽检 ≥10% 任务的约束遵守、错误记忆污染、纠偏有效性；评审者不知道组别（可用统一格式日志去标识）。
6. **重复与汇总**：每组 ≥3 次独立运行（不同随机顺序），取中位数与四分位；报告均值 ± 标准差与样本量。
7. **归因**：若 C 优于 B/A，检查 `strategy` 分布与 `reduction_ratio`，确认增益不是单靠 Judge 的 LLM 开销换来的；若劣化，优先查「错误记忆污染率」与「Hook 延迟」。

## 6. 报告模板

```markdown
## 实验：<基准/子集> @ <日期>（run id）
- 环境：codex x.y.z，模型 <model>，Node 22.x，smarter-memory 0.2.0
- 数据集：<repo>@<commit>，N=<题数>，重复 <k> 次
- 冷启：k=5 会话，耗时 <s>，stage1 压缩率中位数 <xx>%，冷启 LLM tokens <in/out>

| 指标 | A 无 Memory | B Codex Native | C Smarter Memory | C/A | C/B |
| --- | --- | --- | --- | --- | --- |
| 任务成功率 | | | | | |
| 关键约束遵守率 | | | | | |
| 重复踩坑率 | | | | | |
| 任务 wall-clock | | | | | |
| 交互轮次 | | | | | |
| Agent tokens (in/out) | | | | | |
| 本产品 LLM calls/tokens | | | | | |
| Hook 延迟 p50/p95 (ms) | | | | | |
| Judge 触发率 | | | | | |
| 存储占用 | | | | | |

结论与风险：<2–3 句>；异常样本：<id / 说明>
```

## 7. 当前状态与下一步

- **已具备（M4 基础设施，2026-12-25）**：`eval/` 以 SWE-Bench-CL 为标准落地——数据加载与 sha256 校验；`none / native / smarter-memory` 三种条件（每序列隔离 `CODEX_HOME` + `SMARTER_MEMORY_HOME` + socket，C 条件自动 `install` hooks/MCP 并每任务 drain 异步沉淀）；本地 Codex config（默认，隔离 `CODEX_HOME` 继承本地 provider/model/auth）/ OpenAI 兼容 / Anthropic / Codex CLI / Mock；mini ReAct agent 与 Codex CLI agent；`command`（离线 fixture）与 `swebench`（官方 harness + 报告回填）两种 grader；单遍指标 + 矩阵型 CL 指标（`ACC/F/BWT/FT/AULC/CL-Fβ/CL-Score`，有单测）；`predictions.jsonl / instances.jsonl / tasks.jsonl / metrics.json / summary.md / learning_curve.csv` 产物与多 run 对比。离线 smoke 13 项检查、eval 测试 35 项全绿；**本地 Codex 配置就绪（`codex login` 或自定义 `[model_providers.*]` + env_key）即可实跑**，继承逻辑见 `eval/lib/codex-config.mjs`。[eval/README.md](../eval/README.md)
- **尚未完成**：真实 LLM / Codex 实跑与官方 Docker harness 判分（本机无 key、无 Docker，见 [eval/README.md §10](../eval/README.md#10-已验证--未验证)）；replay 探针调度（F/FT/BWT 在单遍模式下留空）；其余专项/快测基准接入；人工盲评与报告归档流程。
- **产品侧已具备**：`npm test` 192 项（含压缩率 ≥70%、守卫、去重、手改回填、计量字段、统一接入/试用与裸命令状态、单一 Skill 与三宿主安装/还原、跨宿主联合验收）；`metrics`/`revisions`/`jobs` 全链路埋点；demo 可离线复现读/写路径；`docs/quickstart.md` 记录人类入口。
- **回归门禁**：每次改读/写路径后先跑 `npm test`；改 hook / 安装器 / 沉淀或评测口径后追加 `npm run eval:smoke` 与 `npm run eval:test`；若 `strategy` 分布显著偏向 `judge`（Judge 触发率升高）或 `reduction_ratio` 中位数 <70%，视为成本回归，需解释。
