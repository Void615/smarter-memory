# eval/ — SWE-Bench-CL 评测基础设施

> **给谁看**：要跑评测、接 LLM provider、或验收 M4 的人。
> **一句话**：以 [SWE-Bench-CL](https://github.com/thomasjoshi/agents-never-forget) 为标准，把「无 Memory / Codex Native / Smarter Memory」放在同一套任务流里跑，并输出成功率、效率、成本与 CL 指标。
> **当前状态（2026-12-25）**：基础设施已就绪，**加入 provider 即可跑**。离线链路（fixture 仓库 + MockProvider + 真实 mini agent 循环 + command grader + 报告）已端到端跑通；本机没有 API key / Codex 登录 / Docker，所以**真实 LLM 调用与官方 SWE-bench 判分尚未实跑**，见 [§10 已验证 / 未验证](#10-已验证--未验证)。

相关文档：产品侧评测口径（3×3 矩阵、埋点映射、实验 SOP）见 [docs/evaluation.md](../docs/evaluation.md)；本文档是 `eval/` 的运行手册与指标实现口径。

---

## 1. 一分钟离线验证（不需要 API key、不需要 Docker）

```bash
cd smarter-memory
npm run build                      # 需要 dist/cli.js（smarter-memory 条件与 eval:test 会用到）
npm run eval:smoke                 # 离线端到端：临时 git fixture + MockProvider，约 3 秒，13 项检查
npm run eval:test                  # 32 项：dataset / metrics / providers / graders / e2e，约 8 秒
node eval/cli.mjs list-sequences   # 首次运行会下载并校验 SWE-Bench-CL 数据（sha256 pin）
node eval/cli.mjs doctor           # 体检：provider key、codex 登录、docker、swebench、数据缓存
```

`eval:smoke` 不碰真实 `~/.codex`、不发网络请求；它在 `/tmp/sm-eval-smoke-*` 里建一个两个任务的 git 仓库，用脚本化 MockProvider 驱动真实的 mini agent 循环（`read_file` / `bash` / `write_file`），跑一正一负两轮，验证判分、指标、`predictions.jsonl`、`learning_curve.csv`、`summary.md` 全部落盘。

---

## 2. 评测标准：SWE-Bench-CL

| 项 | 值 |
| --- | --- |
| 上游 | `thomasjoshi/agents-never-forget`（MIT），论文 arXiv:2507.00014 |
| 固定 commit | `74a38a90baace25635f3827ee2f98caff24b3768`（`eval/lib/config.mjs` 的 `DATASET_PIN`） |
| 主数据 | `data/SWE-Bench-CL-Curriculum.json` · 5,862,595 B · sha256 `91bc39a769b6218419bd44308650e5d2c846ecd3e6f7a6c086f74a37b6db90f7` |
| 规模 | **8 条序列 / 273 个任务**：django(50)、sympy(50)、sphinx(44)、matplotlib(34)、scikit-learn(32)、astropy(22)、pydata/xarray(22)、pytest(19) |
| 备用格式 | `SWE-Bench-CL-Task-Stream.json`（`T_1..T_5` 共 500 条，按 repo 聚成序列）同样可加载 |

- 数据首次使用时下载到 `eval/.cache/datasets/`，**下载后强制校验 sha256**，不匹配直接报错；也可用 `--dataset-path <file>` 或 `dataset.path` 指向本地副本。
- 任务字段统一归一化为：`instance_id / repo / base_commit / problem_statement / hints_text / patch / test_patch / FAIL_TO_PASS[] / PASS_TO_PASS[] / sequence_position / difficulty / difficulty_score / dependencies / modified_files`（Curriculum 的 `evaluation.*` 与 Task-Stream 的平铺字段都支持；`FAIL_TO_PASS` 兼容 JSON 数组字符串与 Python repr 字符串）。
- 选择子集：`--sequence <id,id>`（按序列 id 或 repo）、`--limit <n>`（**每条序列取前 n 个任务**——CL 流是有序的，不能随机打乱）、`--task <instance_id,...>`。

```bash
node eval/cli.mjs list-sequences
node eval/cli.mjs run -c eval/configs/swebench-cl.openai.json --sequence pytest-dev_pytest_sequence --limit 2 --dry-run
node eval/cli.mjs export-instances --out eval/.cache/exports/swc-instances.jsonl   # 273 行 SWE-bench JSONL
```

---

## 3. 加入 LLM provider 即可跑

三条路径，任选其一；配置都在 `eval/configs/`，也可以复制一份改。

### 路径 A：OpenAI 兼容 API（mini agent）

```bash
export OPENAI_API_KEY=sk-...
# 只改模型/网关：编辑 eval/configs/swebench-cl.openai.json 的 provider.model / base_url
node eval/cli.mjs doctor -c eval/configs/swebench-cl.openai.json     # 应无 ❌
node eval/cli.mjs run -c eval/configs/swebench-cl.openai.json --sequence pytest-dev_pytest_sequence --limit 2
```

任意 OpenAI 兼容网关（DeepSeek、通义/DashScope、OpenRouter、vLLM、Ollama `/v1`…）只需改 `base_url`、`model`、`api_key_env`。请求走标准 `/chat/completions` + function calling（`eval/lib/providers/openai.mjs`，纯 `fetch`，无 SDK 依赖）。

### 路径 B：Anthropic Messages API（mini agent）

```bash
export ANTHROPIC_API_KEY=sk-ant-...
node eval/cli.mjs run -c eval/configs/swebench-cl.anthropic.json --sequence pytest-dev_pytest_sequence --limit 2
```

请求走 `/v1/messages` + tool use（`eval/lib/providers/anthropic.mjs`），自动合并连续 `tool_result` 与 system 块。

### 路径 C：Codex CLI（唯一支持 `native` 与 `smarter-memory` 条件的路径）

```bash
codex login                                   # 一次即可；eval 会把 ~/.codex/auth.json 拷到每个序列隔离的 CODEX_HOME
node eval/cli.mjs doctor -c eval/configs/swebench-cl.codex.json
node eval/cli.mjs run -c eval/configs/swebench-cl.codex.json --condition none --sequence pytest-dev_pytest_sequence --limit 2
node eval/cli.mjs run -c eval/configs/swebench-cl.codex.json --condition native --sequence pytest-dev_pytest_sequence --limit 2
node eval/cli.mjs run -c eval/configs/swebench-cl.codex.json --condition smarter-memory --sequence pytest-dev_pytest_sequence --limit 2
```

Codex 路径把 `codex exec` 当 agent 后端（`eval/lib/agents/codex.mjs`）：`--cd <workspace> --sandbox workspace-write --json -o <last-message> -`，prompt 走 stdin；**不加 `--ephemeral`**（记忆条件需要会话落盘与 Stop hook）。`--model` 来自 `provider.model`（`null` 则用 Codex 默认模型）。

### provider / agent / condition 的关系

| 维度 | 可选值 | 说明 |
| --- | --- | --- |
| `provider.type` | `openai` `anthropic` `mock` | mini agent 的对话后端；`mock` 只给 smoke/测试用 |
| `agent.type` | `mini` `codex` | `mini`：通用 ReAct 循环（工具 `bash` / `read_file` / `write_file`，`max_steps` 上限），仅支持 `condition=none`；`codex`：Codex CLI，支持三种 condition |
| `condition` | `none` `native` `smarter-memory` | 见下方 3×3 矩阵 |
| `grader.type` | `command` `swebench` | 离线 fixture 判分 / 官方 SWE-bench harness 判分 |

主要配置字段（完整默认值见 `eval/lib/config.mjs` 的 `defaultConfig()`；字符串支持 `${ENV_VAR}` 展开）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `provider.model / base_url / api_key_env / temperature / max_tokens / timeout_ms` | — | API 模型、网关、key 所在环境变量 |
| `agent.max_steps / command_timeout_ms / task_timeout_ms` | `40 / 60000 / 1800000` | mini 步数、单条 bash 超时、单任务总超时 |
| `agent.codex.bin / sandbox / native_memories / bypass_hook_trust / auth_source / extra_args` | `codex / workspace-write / false / true / ~/.codex/auth.json / []` | Codex 后端细节 |
| `condition` | `none` | 见 §4 |
| `memory.llm_mode / drain_timeout_ms` | `codex / 120000` | 本产品沉淀用的 LLM 通道（`SMARTER_MEMORY_LLM`）与每任务等待沉淀完成的上限 |
| `workspace.root / repos_dir / update_mirrors / keep` | `eval/.cache/…` | 任务工作区、bare mirror 缓存、是否清理工作区 |
| `run.dir / run_id / sequences / limit / task_ids / resume` | `eval/runs` / 自动 / `null` / `true` | 运行目录与选择；`resume=true` 时跳过 `tasks.jsonl` 里已记录的任务 |

---

## 4. 3×3 条件矩阵怎么跑

| 条件 | 怎么实现（每个序列独立隔离） | 适用 agent |
| --- | --- | --- |
| `none`（A 无 Memory） | 隔离 `CODEX_HOME` 写 `[features] memories = false`，不装本产品 | mini / codex |
| `native`（B Codex Native） | 隔离 `CODEX_HOME` 写 `memories = true`，不装本产品 | 仅 codex |
| `smarter-memory`（C 本产品） | 隔离 `CODEX_HOME`：拷入 `auth.json` → `node dist/cli.js install --codex-home <home>` 写入 5 个 Hook + MCP 托管块 → 追加 `memories = false`（可用 `agent.codex.native_memories=true` 改为共存）→ `codex exec --dangerously-bypass-hook-trust` 无人值守放行 Hook；同时隔离 `SMARTER_MEMORY_HOME` 与 `SMARTER_MEMORY_SOCKET` | 仅 codex |

关键隔离与续接语义（`eval/lib/memory.mjs`、`eval/lib/runner.mjs`）：

- **每个序列一套全新环境**：`<runDir>/env/<sequence_id>/{codex,memory,memory.sock}`。同一序列内跨任务共享记忆（这就是 CL 的「持续学习」），不同序列互不污染。
- **每任务结束后 drain**：调 `status --json` 轮询到 `daemon.queued_jobs=0 && running=false`，确保 Stop hook 的异步沉淀在下一题开始前完成；随后把 `metrics` 与 `totals` 的差分记入任务行（`deposits / llm_calls / llm_tokens_in/out / hooks / hook_hits / searches / job_errors / active_delta / invalidated_delta …`）。
- **序列结束停 daemon**：`daemon stop`；产物在 `env/<sequence_id>/` 下保留完整 `memory.db` 与 4 个 Markdown 页，可人工检查「到底记住了什么」。
- **与产品内部 `codex exec` 的区别**：产品沉淀/精排时用 `--ephemeral --disable hooks --sandbox read-only`；eval 的 codex agent 是「被记忆服务的对象」，必须保留会话与 hooks，所以不加 `--ephemeral`。
- **3×3 推荐跑法**：同一模型下 `--condition none / native / smarter-memory` 各跑一遍，`run_id` 会带条件与模型名；完成后：

```bash
node eval/cli.mjs report --runs eval/runs/<run-none>,eval/runs/<run-native>,eval/runs/<run-sm> --out eval/runs/compare.md
```

> 局限：mini agent 只有 `none` 一种条件（没有接入 hooks/MCP 的宿主）。要跑 B/C 列，用 Codex 路径；mini 用于 A 列基线与快速验证。

---

## 5. 判分（grader）

### 5.1 `command`（离线 fixture / 自建仓库）

`apply test_patch → 在 workspace 执行 grader.command → exit code 0 即 resolved`。不隔离依赖环境，**只适合 smoke、测试、自定义本地仓库**，不能替代官方判分。

### 5.2 `swebench`（官方 harness，标准判分）

1. `run` 时每个任务都会写出：`predictions.jsonl`（`{"instance_id","model_patch","model_name_or_path"}`，patch 已过滤 `__pycache__ / *.pyc / .pytest_cache / node_modules / .venv` 等运行垃圾）、`instances.jsonl`（SWE-bench 标准实例 JSONL，含 `FAIL_TO_PASS / PASS_TO_PASS`）。此时行 `resolved=null, resolved_source="swebench"`（pending）。
2. 跑完后执行官方判分（需要 **Docker + `pip install swebench`**，且每个 repo/instance 对应专用镜像）：

```bash
python3 -m pip install swebench
node eval/cli.mjs grade-swebench --run-dir eval/runs/<run_id> --dry-run   # 先看要执行的命令
node eval/cli.mjs grade-swebench --run-dir eval/runs/<run_id> --max-workers 2
# 或在别的机器上跑官方 harness 后回填报告：
node eval/cli.mjs grade-swebench --run-dir eval/runs/<run_id> --report /path/to/report.json
```

`grade-swebench` 调用 `python3 -m swebench.harness.run_evaluation --dataset_name <instances.jsonl> --predictions_path <predictions.jsonl> --report_dir <runDir>/swebench-report`，读取报告里的 `resolved_ids` 回填 `tasks.jsonl` 并重算 `metrics.json / summary.md / learning_curve.csv`。

> 成本提醒：SWE-Bench-CL 的 273 个实例分散在 8 个历史仓库，官方 harness 需要为每个实例拉取/构建对应版本镜像（多为 x86_64）。先 `--limit 1~2 --max-workers 1` 打通，再放大。

---

## 6. 指标口径

### 6.1 单遍顺序流可得（runner 直接输出）

| 指标 | 定义 / 来源 |
| --- | --- |
| `success_rate` | `resolved=true` 的任务数 / 已判分任务数（pending 不计入分母，单列 `pending`） |
| `avg_duration_ms` / `total_duration_ms` | 任务墙钟（含 agent、沉淀 drain、判分） |
| `steps` / `tool_calls` / `tokens_in/out` | mini agent 精确计数；codex 从 `--json` 事件流尽力解析（解析不到为 `null`，报告显示 `—`） |
| `tool_use_efficiency` | 数据集定义 `successfulToolCalls / totalToolCalls`（仅 mini 有 `tool_ok`） |
| 记忆指标（仅 C 条件） | 每任务 `status --json` 差分：`deposits / deposit_skipped / active_delta / invalidated_delta / llm_calls / llm_tokens_in/out / hooks / hook_hits / searches / mutations / job_errors` |
| 学曲线 | `learning_curve.csv`：按序列、按 `sequence_position` 的逐题 resolved / 耗时 / tokens / 累计成功率 |

**为什么只有这些**：SWE-Bench-CL 官方公式里的 `forgettingRate / forwardTransfer / backwardTransfer / clScore` 需要「学完任务 i 后重测任务 j」的**性能矩阵**，单遍顺序跑只观测到对角线 `a[i][i]` 与时间/工具统计。

### 6.2 矩阵型 CL 指标（已实现、有单测；runner 暂不调度 replay）

`eval/lib/metrics.mjs` 的 `computeCLMetrics(rows, params)` 从 `kind="probe"` 行（`sequence_id / probe_round / probe_task_index / resolved`）计算；`aggregateRun` 只要有 probe 行就会自动出结果并写入 `metrics.json`、`summary.md`：

| 指标 | 定义 |
| --- | --- |
| 矩阵 | `a[i][j]` = 学完第 i 个任务后，任务 j 的成功率；`probe_round=0` 为未学习时的 zero-shot |
| `ACC` | 最后一行均值 `mean_j a[n][j]` |
| `F` ↓ | `mean_{j<n}( max_{i<n} a[i][j] − a[n][j] )` |
| `BWT` | `mean_{j<n}( a[n][j] − a[j][j] )` |
| `FT` | `mean_j( a[j][j] − a[0][j] )`（缺 `probe_round=0` 时为 `null`） |
| `AULC` | `mean_i( mean_{j≤i} a[i][j] )` |
| `CL-P / CL-S` | `CL-P = ACC`，`CL-S = 1 − F` |
| `CL-Fβ` | `(1+β²)·P·S / (β²·P + S)`（`β` 来自 `metrics.beta`） |
| `CL-Score` | `ACC − λF·F + λFT·FT + λBWT·BWT + λAULC·AULC + CL-Fβ`（λ 来自 `metrics.*`；`null` 项按 0 计） |

- 矩阵不完整（缺轮次/缺列）会标 `incomplete_matrix` 而不是硬算；无 probe 行时 `cl_metrics.status="not_available"`，报告里会写明原因。
- **当前 runner 只跑单遍流，不调度 replay 探针**（重测旧任务会带来 O(n²) 的 agent 调用与记忆污染风险）。要出 F/FT/BWT，下一步在 runner 增加 replay 调度（建议：探针只读记忆、禁写；每学完 i 个任务重跑 1..i）。在此之前请把 `CL-Score` 视为**待补齐**，不要对外宣称已有遗忘率数字。

### 6.3 与数据集自带 `evaluation_metrics` 的对照

数据集 `evaluation_metrics` 字段定义的是 `successRate = successCount/totalTasks`、`forgettingRate = (recentSuccess−currentSuccess)/recentSuccess`（需重测）、`forwardTransfer/backwardTransfer`（需 with/without 对比）、`toolUseEfficiency = successfulToolCalls/totalToolCalls`、`clScore = successRate·(1−forgettingRate)·(1+0.5·forwardTransfer+0.5·backwardTransfer)·toolUseEfficiency`。本实现给出的 `success_rate / tool_use_efficiency` 与之同口径；其余项在单遍模式下诚实留空，矩阵补齐后再对齐。

---

## 7. 产物目录

```
eval/runs/<run_id>/
├── run.json                  # 运行元信息：condition / agent / provider / dataset sha / 脱敏后的 config
├── tasks.jsonl               # 每题一行：status / resolved / duration / agent 统计 / patch 摘要 / 记忆差分 / grader 明细
├── predictions.jsonl         # SWE-bench 标准预测（model_patch）
├── instances.jsonl           # SWE-bench 标准实例（供官方 harness）
├── metrics.json              # aggregateRun 结果（totals / per_sequence / memory / cl_metrics）
├── summary.md                # 人读报告（总览 / 分序列 / 记忆 / CL / 学曲线表 / 限制）
├── learning_curve.csv        # 逐题曲线
├── tasks/<instance_id>/      # agent.json、transcript.json（mini）或 codex-exec.*.jsonl（codex）、agent.patch、grade.*.log
├── env/<sequence_id>/        # 隔离的 codex/（hooks.json、config.toml、sessions）+ memory/（memory.db、*.md）+ memory.sock
└── swebench-report/          # 官方 harness 的 report json 与日志（若已运行 grade-swebench）
```

`eval/.cache/`（数据集缓存、bare mirror、任务工作区）与 `eval/runs/` 都在 `.gitignore` 中，不入库。

---

## 8. eval/ 目录结构

```
eval/
├── cli.mjs                   # 入口：doctor / list-sequences / export-instances / run / report / grade-swebench / smoke / help
├── configs/
│   ├── swebench-cl.openai.json
│   ├── swebench-cl.anthropic.json
│   └── swebench-cl.codex.json       # condition=smarter-memory，可 --condition 覆盖
├── lib/
│   ├── config.mjs            # 默认配置、合并、${ENV} 展开、校验、脱敏、DATASET_PIN
│   ├── dataset.mjs           # 下载/缓存/sha256 校验、两种格式解析、子集选择、SWE-bench 实例转换
│   ├── workspace.mjs         # bare mirror + 每任务独立 checkout、垃圾文件过滤、patch 收集
│   ├── providers/            # index / openai / anthropic / mock / util（fetch，无 SDK）
│   ├── agents/               # index / mini（ReAct 循环 + 3 工具）/ codex（CLI 封装）/ prompt
│   ├── memory.mjs            # 序列级隔离环境、install、status 快照、drain、差分、停 daemon
│   ├── graders.mjs           # apply test_patch、command grader、swebench harness 调用与报告回填
│   ├── metrics.mjs           # aggregateRun、computeCLMetrics、learningCurveCSV、compareSummaries
│   ├── report.mjs            # metrics.json / summary.md / learning_curve.csv、多 run 对比
│   ├── runner.mjs            # 序列→任务编排、resume、超时与错误捕获、产物落盘
│   └── smoke.mjs             # 离线 fixture（2 任务）+ 正/负两轮 smoke
├── test/                     # dataset / metrics / providers / graders / e2e 共 32 项（node:test）
└── README.md
```

零第三方依赖：只用 Node 22 内置的 `fetch`、`node:test`、`child_process`、`node:sqlite`（仅产品侧用到）。`eval/` 不进 npm `files`（开发/评测基础设施，随 GitHub 仓库分发）。

---

## 9. 常见问题

**`run` 时 provider 报 401 / Missing API key？** 先 `node eval/cli.mjs doctor -c <config>`：❌ 就是缺 key 或配置写错；`api_key_env` 指定的环境变量未导出时会回退读 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`。

**`condition=smarter-memory requires agent.type=codex`？** 对：`native` / `smarter-memory` 依赖 Codex 的 hooks/MCP，只能由 Codex CLI 承载。

**跑 `smarter-memory` 条件时 Codex 提示 Hook 未信任？** eval 已加 `--dangerously-bypass-hook-trust`（可用 `agent.codex.bypass_hook_trust=false` 关掉）；隔离 `CODEX_HOME` 里也会自动禁用原生 memories，避免两套记忆混淆。

**任务卡住/超时？** `agent.task_timeout_ms`（默认 30 分钟/题）到点杀 `codex exec`；mini 受 `max_steps` 限制。已记录的任务行在 resume 时跳过；要重跑某题，删 `tasks.jsonl` 对应行或 `--no-resume`/换 `--run-id`。

**没有 Docker 怎么判分？** 只能跑 `command` grader（fixture/自建仓库）。真实 SWE-Bench-CL 判分必须在有 Docker 的 x86_64 机器上执行 `grade-swebench`，或把 `predictions.jsonl` 拿去过官方 harness 后用 `--report` 回填。

**数据集能离线吗？** 可以：`--dataset-path /path/to/SWE-Bench-CL-Curriculum.json`（仍建议校验 sha256，缓存的默认文件已校验）。

---

## 10. 已验证 / 未验证

**已验证（本机实测，2026-12-25）**

- `npm run eval:smoke`：13/13 检查通过（正例 2/2 resolved、负例 1/2、垃圾文件不进 patch、tool 统计、报告三件套）。
- `npm run eval:test`：32/32 通过——含 dataset（两种格式 + 真实缓存 8 序列/273 题）、metrics（单遍聚合 + 3×3 矩阵手算校验 + CL-Score）、providers（本地 HTTP stub 验证 OpenAI/Anthropic 请求体与响应解析）、graders、mini agent 工具执行与越界拒绝、resume 跳过、`prepareSeqEnv(smarter-memory)` 真实写入 `hooks.json`（5 事件）+ `config.toml` MCP 块并拉起 daemon。
- 真实数据：`list-sequences` 下载并校验 sha256，8 序列 273 题；`export-instances` 导出 273 行。
- 真实仓库链路：对 `pytest-dev__pytest-5262` 完成 GitHub mirror clone → `base_commit` checkout → `test_patch` 用 `git apply` 干净应用（F2P 1 条 / P2P 108 条）。
- `doctor` 对三种配置的检查输出（缺 key / 缺 codex auth / 缺 docker 均如实报 ⚠️/❌）。

**未验证（需要外部条件，如实说明）**

- 未发起任何真实 LLM API 调用（本机无 API key），mini agent + openai/anthropic provider 的线上行为仅由本地 HTTP stub 验证了协议层。
- 未用 `codex` agent 实跑任务（本机 `codex-cli 0.139.0` 未登录）；`smarter-memory` 条件的 hooks/MCP 安装与 daemon 生命周期经单测验证，但 Codex 实际触发 Hook 的端到端行为待登录后确认。
- 未执行官方 `swebench` harness（本机无 Docker、未安装 `swebench`）；`grade-swebench` 的命令拼装、报告回填逻辑由单测覆盖，真实镜像构建耗时与 `dataset_name=<instances.jsonl>` 的兼容性需首次实跑确认。
- 矩阵型 CL 指标（F/FT/BWT）尚无 replay 调度器，报告里为 `null`。
