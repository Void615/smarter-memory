# 委托接入（未安装 CLI / 从零开始）

本资料用于用户要求安装、委托接入或「请检查我的环境，先说明影响，再带我完成接入」时。无论终端运行 `smarter-memory` 还是 Agent 代为操作，都使用同一套结构化接口与决策：`smarter-memory setup <options|inspect|check|plan|trial|apply> --json`。Agent 负责解释与收集回答，不另造一套选项、默认值或确认结果。

## 0. 检查环境与 CLI

1. 检查运行时与现有 CLI：`node -v`（需 ≥ 22.5）、`which smarter-memory` / `smarter-memory version`。
2. **CLI 未安装时**：先说明两种安装路径和影响，取得用户同意后再执行；不要未经同意改动机器全局环境。
   - npm 包：`npm install -g smarter-memory@alpha`（`latest` 仍是旧版，尚未包含 `setup` 引导接口；已装旧版请先升级到 `@alpha`）。
   - 仓库源码：`git clone https://github.com/Void615/smarter-memory.git && cd smarter-memory && npm install && npm run build && npm link`。
3. 若 CLI 已安装，直接进入只读检查；不要先跑 `install` 或修改宿主配置。
4. 若用户尚未安装 Skill，但已从独立目录获得本 Skill，可先按本资料说明产品与环境，再提议安装 CLI 后继续。

## 1. 读取选项与本地现状（只读）

- `smarter-memory setup options --json`：读取七个阶段、宿主、授权模块及影响/关闭后果、冷启与新项目默认策略、Git 忽略默认值、Provider 类型和用量参考。必须从输出中取当前选项，不凭记忆编造。
- `smarter-memory setup inspect --json`（可选 stdin：`{ "sources": ["codex","claude"] }`）：读取 `agents → projects → sessions` 的数量、最近活动、已处理/待处理、安装与信任状态、既有配置状态；不创建项目数据库、不启动 daemon、不调用模型。
- `smarter-memory setup check --json`（stdin 传入当前草稿）：只做本地可用性检查（Provider 本地配置、来源统计、宿主工具就绪、阻塞条件），不调用模型。区分「主动关闭/未选中」与「本应启用但缺失」。

## 2. 七个阶段与草稿映射

按以下顺序向用户收集回答；用户已经表达的选择可预填到草稿 `draft`，任何阶段都可以返回修改：

1. **了解**：项目级长期记忆、跨 Agent 复用、自动整理、纠错；说明本地存储、会话读取、模型请求、宿主行为与额度影响。选择继续、先试试或退出。
2. **选择来源**：先选 `codex` / `claude` / `antigravity`（`sources`），再按宿主查看 Project 和 Session 的最近活动、数量、已处理与待处理（`inspect` 提供视图）。来源按宿主发现的项目驱动，不按启动目录筛选；每个项目落到自己的 `.smemory/` 目录，同目录多宿主共享一次落点写入。无会话的新项目也可配置（此时落点为启动目录）。选完项目后统一问一次是否为本次所选项目开启自动 Dreaming，按 `setup options` 的 `dreaming.default` 提供默认值，并在草稿中填写 `dreaming: true|false`。
3. **选择模型**：`provider` 复用本机 Agent 配置（`{ "kind": "codex|claude|antigravity" }`），或配置 OpenAI Compatible（`{ "kind": "api", "baseUrl": "...", "model": "...", "keyEnv": "ENV_VAR_NAME" }`）。生成与 Dreaming 共用同一配置。API Key 只通过本机环境变量提供，引导中只显示变量名和是否已配置，不要求把密钥粘贴到对话。本地检查失败时停在本步，可更换、重试或退出。
4. **授权**：按宿主确认 `modules[<harness>]` 的 `guidance` / `mcp` / `hook` / `skill` 与 `ignoreGit`。各宿主可独立开启或关闭（例如只给 Codex 启用 MCP/Hook），重配时保留宿主间的差异。展示开启影响、落盘位置和关闭后果；Codex 信任 Hook、Claude Code / Antigravity 重载步骤单列。
5. **选择策略**：给所选来源统一设置 `coldStart`（`recent` 最近 N 个 / `window` 近 7 天全部 / `skip` 跳过历史），另设 `autoEnable`（`true` 自动启用以后新发现的项目 / `false` 手动启用）。窗口默认滚动 7×24 小时、每 Project 默认最多 5 个合格会话。**当前已选项目与以后新项目独立**：当前保留的项目通过 `overrides[sourceKey] = "on"` 显式记录，明确取消/关闭的项目记录 `"off"`；仅未设置的项目和以后新发现的项目按 `autoEnable` 策略。设置为 `false` 时若未写 `"on"`，当前项目也会变为未启用。终端在切到手动策略时会自动把当前已选项目记为 `"on"`；Skill/脚本按同样方式在草稿中传入（`sourceKey` 取自 `setup inspect --json` 的 `agents[].projects[].sourceKey`）。
6. **确认**：先用 `setup plan` 预览并展示模型、来源与项目、会话数量、文件新增/修改、授权范围、新项目策略、用量参考和宿主手动步骤。`plan.targets` 按落点列出每个已选项目、会话数、自动 Dreaming 状态（`dreaming_enabled`）、写入位置（`memory_dir`）和变更；多宿主同目录合并为一个落点，不同落点分别写入与生成，不互相混杂。`apply` 只执行已确认计划的落点和会话，不重新发现或扩大纳入未授权项目；确认前不写文件、不创建项目资产、不调用模型。
7. **执行和验证**：仅在明确确认后执行，并分开报告配置写入、宿主信任/重载、工具可用、实际生成与检索结果；区分待信任、无历史、无有效内容、部分失败与已就绪。

草稿输入示例（stdin JSON，字段与 `setup options --json` 的 `defaults` 对齐）：

```json
{
  "sources": ["codex", "claude"],
  "provider": { "kind": "api", "baseUrl": "https://api.example.org/v1", "model": "example-model", "keyEnv": "MY_API_KEY" },
  "modules": {
    "codex": { "guidance": true, "mcp": true, "hook": true, "skill": true },
    "claude": { "guidance": true, "mcp": true, "hook": true, "skill": true },
    "antigravity": { "guidance": true, "mcp": true, "hook": true, "skill": true }
  },
  "dreaming": false,
  "autoEnable": true,
  "windowDays": 7,
  "coldStart": { "mode": "recent", "limit": 5 },
  "ignoreGit": true,
  "overrides": {
    "<sourceKey-of-selected-project>": "on",
    "<sourceKey-of-closed-project>": "off"
  }
}
```

`autoEnable: false` 时务必为当前要保留的项目传入 `overrides[sourceKey] = "on"`；不要把自动策略当成当前项目选择。`sourceKey` 由 `setup inspect --json` 给出，不要自行拼接。

## 3. 预览、试用与授权确认

- 预览：把草稿通过 stdin 传给 `smarter-memory setup plan --json`。计划包含 `selection`（选中/跳过及原因）、`targets`（每个落点的项目、会话数、写入位置与变更）、`provider`、`install`（宿主文件变更）、`manualSteps`、`project_changes`、`usage` 和 `confirmation`；计划阶段 `model_calls` 恒为 0，且不写任何文件。
- 先试试（可选）：向用户说明将消耗一次模型调用、内容去向和预计规模，单独确认后调用 `smarter-memory setup trial --json`，输入 `{ "plan": <SetupPlan>, "session": { "sourceKey": "...", "sessionId": "..." }, "confirm": true }`。只做一次提取，不运行 Dreaming、不安装宿主模块、不改变正式处理进度；没有有效会话就返回选择页，不自动扩大范围。
- **取消**：用户拒绝或要求退出时，不调用 `apply`；如需通过接口取消，可传 `{ "plan": <SetupPlan>, "confirm": false }`，接口返回 `CONFIRMATION_REQUIRED` 且不写任何文件。Agent 不得把未表达同意的回答当作确认。
- **确认应用**：只有用户明确同意预览中的模型、来源、授权和文件变更后，才执行：

```bash
smarter-memory setup apply --json <<'JSON'
{ "plan": <上一步返回的 SetupPlan>, "confirm": true }
JSON
```

`apply` 会重新校验计划是否过期/就绪；失败时不写入并报告错误码（如 `plan_not_ready`、`plan_stale`、`CONFIRMATION_REQUIRED`）。成功后向用户转述步骤结果与 `verification`（`config_writes`、`host_trust`、`tools`、`generation`、`retrieval`、`next_steps`），提示需要用户执行的信任/重载步骤，并给出可验证的问题或样例。不要用完成标记代替模型、Hook 或工具确实可用。

## 4. 与终端的共同约定

- 终端和 Agent 都读取同一份 `setup options`，用同样的草稿得到相同计划；相同回答产生相同 `sources`、`dreaming`、`provider`、`overrides`、文件清单、确认与取消结果。终端与 Skill 用同一套方式传递当前项目选择：显式 `overrides[sourceKey]`（`on` 保留、`off` 关闭），`autoEnable` 只作用于以后新发现项目。
- Schema/字段语义以 `smarter-memory setup options --json` 与 CLI `--help` 为准；选项变化时以命令输出为准，不硬编码旧默认值。
- 安装完成后告知用户可随时用 `smarter-memory setup inspect --json` / `doctor --json` 查看状态，日常记忆用法见 `references/memory.md`。
