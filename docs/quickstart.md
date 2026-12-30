# 快速上手

本文适用于 `0.1.0-alpha.3`。运行 `npm install -g smarter-memory@alpha` 后，在项目目录运行 `smarter-memory` 进入[接入引导](superpowers/specs/2026-12-29-onboarding-design.md)。从旧版升级时请查看 [CHANGELOG](../CHANGELOG.md) 中的配置和会话进度变化。

| 路径 | 你要有 | 耗时 | 你会得到 |
| --- | --- | --- | --- |
| A 离线 demo（POSIX） | Node ≥ 22.5 + bash | 2 分钟 | 在 `/tmp` 隔离目录里跑完 8 步全链路（MockRunner，不碰真实环境） |
| B 裸命令接入（推荐） | 交互终端 TTY + 本机 Codex / Antigravity / Claude Code 或 API Key | 3–5 分钟 | 七阶段行式引导（含一次性冷启与验证），之后再次运行看一屏状态；也可先委托 Agent 按 Skill 走同一份 `setup` 选项 |
| C 手动分步接入真实 Codex / Antigravity / Claude Code | 同 B | 3–5 分钟 | 真实项目里的 SessionStart 生成 + MCP 召回 + 同源浅引导 + 单一 Skill（含 references/ 分册） |

---

## 路径 A：离线 5 分钟体验（MockRunner，不发任何请求）

```bash
git clone https://github.com/Void615/smarter-memory.git && cd smarter-memory
npm install && npm run build
bash scripts/demo.sh
```

脚本会导出 `SMARTER_MEMORY_HOME / SMARTER_MEMORY_CODEX_HOME / SMARTER_MEMORY_SOCKET / SMARTER_MEMORY_AGENTS_HOME` 到 `/tmp/sm-demo.XXXXXX`，并设 `SMARTER_MEMORY_LLM=mock`，不会读写你的 `~/.codex` 或 `~/.smarter-memory`。`KEEP=1 bash scripts/demo.sh` 可保留目录检查。

8 步与预期：

1. **install**：`hooks.json` 只多 1 个 `SessionStart`（无其它事件）；`config.toml` 多一个 MCP 托管块；单一 skill（`smarter-memory`，含 `references/` 分册）写入临时 agents 目录。
2. **init + doctor**：`<project>/.smemory/config.yaml` 写出 9 页预设；`doctor` 的 `memory_config` / `memory_dir` / `hooks` / `mcp` 为 PASS（`codex` 未登录只是 WARN）。
3. **bootstrap --k 1**：按页生成 L1 条目（MockRunner），输出 9 页 trace（有信号的页 `signal_active=true`）。
4. **pages + list**：先看到 9 页目录（用途、字段、条数），再看到条目与业务字段。
5. **search convention '启动入口'**：`page=convention results=1 candidates=1`，命中条目标题带 `(score=…)`。
6. **edit + show**：人工改 `rule` → `[protected:2]`、`v2`、`Revisions` 出现 `human_edit source=human`。
7. **SessionStart Hook** 运行 `dist/shell/hook.js SessionStart` 后无输出并返回 0。daemon 异步整理未处理的历史，排除当前会话。
8. **uninstall**：`hooks removed: 1`、`mcp block removed: true`、skill 已移除；记忆与配置留在 `<project>/.smemory`。

---

## 路径 B：裸命令接入与日常概览（推荐）

安装 npm 包（或源码 `npm link`）后，在项目目录运行（需要交互终端 TTY）：

```bash
cd /path/to/your/project
smarter-memory            # 首次：七阶段行式引导，完成后退出
smarter-memory            # 已接入：一屏项目状态
smarter-memory setup      # 明确重新配置（已启用来源走增量，不重复冷启）
```

- **七阶段**：了解 → 选择来源（一屏表格列出 Codex / Claude Code / Antigravity 的项目、待整理数、最近活动与 `.smemory/` 落点；默认全选已检测到的宿主，Enter 继续，输入编号切换宿主，`p` 按项目调整，`v` 展开会话；无会话的新项目也可配置；选完项目后统一询问是否开启自动 Dreaming，回车默认关闭）→ 选择模型（复用本机 Agent 配置，或 OpenAI Compatible 的 Base URL / Model / API Key 环境变量名）→ 授权（一屏展示使用指引 / MCP / SessionStart Hook / Skill / Git 忽略，Enter 接受全部，输入编号切换，`e` 按宿主分别设置，`?` 查看写入位置与关闭影响；重配保留宿主差异）→ 历史策略与新项目策略（当前已选项目显式保留，新项目策略只决定以后新发现项目）→ 确认（按落点展示每个已选项目、候选/选中/跳过会话数、写入位置、自动 Dreaming 状态与变更，给出模型去向、授权范围、用量参考与非空忽略项；完整文件清单按 `v` 展开且每个路径只出现一次）→ 执行与验证（按落点隔离生成、进度与验证，按配置/整理/工具/宿主操作/检索分组报告，失败只重试未完成落点）。确认前不写入文件、不调用模型，中途可取消；模型本机检查未通过会留在模型步骤并给出修复指引（API Key 只显示变量名与 `export` 指引，不保存或回显密钥值）。
- **显示约定**：路径按 `~` 缩短；状态与提示中文化，不展示内部字段与枚举；颜色仅在真实 TTY 且未设置 `NO_COLOR`、`TERM != dumb` 时启用，非交互/脚本输出保持纯文本。
- **先试试**：在了解阶段选 `t`，选一个有效会话并显式确认后只做一次提取，展示耗时、调用次数、输入/输出 Token 与样例；不运行冲突消解或 Dreaming、不写宿主配置与正式进度，之后可继续正式接入或退出。
- **完成结果**：分开报告配置写入、宿主信任/重载步骤、工具可用、实际生成与检索验证，列出真实记忆样例与可验证的问题；待信任、无历史、无有效内容、部分失败和已就绪分别显示。
- **日常状态**：再次运行 `smarter-memory` 显示宿主、来源是否启用、共用模型、最近一次整理结果、记忆概览、计量及修复入口，区分空闲正常、需要修复、待宿主信任/重载与未验证；hooks 计数不作为模型或整理已验证的依据。
- **非交互不阻塞**：无 TTY 时裸命令不读取 stdin、不写入文件——未接入只输出引导说明，已接入输出一屏状态。脚本/Agent 请用 `smarter-memory setup options|inspect|check|plan|trial|apply --json`（见 [contracts.md §4.1](./contracts.md#41-setup-统一引导与非交互机器接口t11)）。

---

## 路径 C：手动分步接入真实 Codex

```bash
# 1. 安装命令（二选一）
npm install -g smarter-memory@alpha       # 方式 A：直接安装 npm 预发版（Windows PowerShell 如禁脚本用 npm.cmd）
# npm install && npm run build && npm link  # 方式 B：仓库根目录源码构建

# 2. 安装到 Codex（幂等，可反复执行；不想要用户级 ~/.codex/AGENTS.md 托管块可加 --no-agents-md）
smarter-memory install --dry-run          # 看会写什么
smarter-memory install                    # ~/.codex/hooks.json（SessionStart）+ config.toml MCP 块 + ~/.codex/AGENTS.md 托管块 + 单一 skill（含 references/）
smarter-memory doctor                     # 体检（codex 登录/自定义 provider、hooks、mcp、skill、项目配置等）

# 3. 到你的项目目录
cd /path/to/your/project
smarter-memory init                       # 写 .smemory/config.yaml（9 页预设，可改）
smarter-memory bootstrap --k 5            # 冷启：最近 5 个会话 → L1 条目
smarter-memory pages && smarter-memory list
```

- **信任钩子**：运行一次 `codex`，在 `/hooks` 里信任 smarter-memory 的 `SessionStart` 钩子（Codex 硬性要求）；Windows 下安装器会自动使用 PowerShell 语法（`& '...'`），并自动探测 MSIX Codex Desktop 内置的 `codex.exe`。
- **模型通道**：生成默认走 `codex exec`，复用 `~/.codex/config.toml`（含自定义 `[model_providers.*]` / `openai_base_url`）与 `auth.json`；也可在用户级 `$SMARTER_MEMORY_HOME/config.yaml` 的 `provider` 选择本机 Codex/Antigravity/Claude 通道或 OpenAI Compatible API（生成与 Dreaming 共用，修改后下一任务生效）；`doctor` / `status` 显示解析结果；`SMARTER_MEMORY_LLM=mock` 可离线。
- **验收**：
  1. 新会话里让 Codex「用 `memory_pages` 看看项目记忆」→ 返回 9 页目录（用途 / 字段 / 条数）。
  2. 「用 `memory_search` 在 convention 页查 xxx」→ 返回命中条目。
  3. 再开一个会话，等待后台整理上一段有效历史。用 `smarter-memory status` 和 `smarter-memory list` 核对实际结果。重复或低信号会话可能跳过。

---

## 路径 C2：接入 Antigravity（原生 Plugin）

```bash
smarter-memory install --target antigravity --dry-run   # 预览写入的 plugin 文件
smarter-memory install --target antigravity             # 写入 ~/.gemini/config/plugins/smarter-memory/
smarter-memory doctor --target antigravity              # 自检 agy 与 plugin 状态
# 同时接入 Codex + Antigravity + Claude Code：smarter-memory install --target all
```

- Plugin 目录自包含 `plugin.json`、`hooks.json`（扁平 `SessionStart`）、`mcp_config.json`、`rules/AGENTS.md` 和单一 skill（含 `references/` 分册），不改用户既有配置、不脏 Git 仓库。
- 触发宿主不决定模型通道：统一使用用户级 `provider`（未配置时回退 `SMARTER_MEMORY_LLM`）；旧模式仍可选 `SMARTER_MEMORY_LLM=agy`（使用 `agy -p --json-schema`）、`claude` 或 `auto`（探测 `codex` → `agy` → `claude`）；同一项目下各宿主共享 `.smemory/memory.db`。

## 路径 C3：接入 Claude Code（skills-directory plugin）

```bash
smarter-memory install --target claude --dry-run   # 预览 plugin 文件与 CLAUDE.md 托管块
smarter-memory install --target claude             # 写入 ~/.claude/skills/smarter-memory/ 与 ~/.claude/CLAUDE.md
smarter-memory doctor --target claude              # 自检 claude 与 plugin 状态
```

- 安装后新开 Claude Code 会话（或执行 `/reload-plugins`）即可加载 hooks、MCP 工具与 `smarter-memory` Skill（含 `references/` 分册）。
- Claude Code 会话触发的生成不再按宿主自动切换模型通道；统一使用用户级 `provider`（未配置时回退 `SMARTER_MEMORY_LLM`，默认 `codex`）。
- 卸载：`smarter-memory uninstall --target claude` 删除未修改的 plugin 文件并剥离 `~/.claude/CLAUDE.md` 托管块；用户改过的文件会保留。
- 安装后重载/新开 Antigravity 会话即可看到 MCP 工具与 plugin。

---

**模块授权与 Git 忽略（统一引导 / 结构化安装计划）**：`planInstall(cfg, settings, roots)` 按 `settings.modules` 逐宿主生成文件与托管块计划（不写盘），`applyInstall(plan)` 只应用计划中的写入/删除，预览与实际变更文件一致。关闭 `guidance` / `mcp` / `hook` / `skill` 时对应宿主文件或托管块不生成；仅把宿主选作会话来源（对应模块全关）时该宿主配置零写入。自动 Dreaming 在来源阶段统一选择，确认后仅写入各已选项目的 `.smemory/config.yaml`。各宿主模块可独立开关（例如只给 Codex 启用 MCP/Hook），重配不会用其他宿主的授权覆盖差异。是否把 `.smemory/` 加入项目 `.gitignore` 只由 `settings.ignoreGit` 控制：默认开启，按每个落点分别检查，仅对 Git 项目追加一次 `.smemory/`（保留原内容、不重复追加、不覆盖已有规则），非 Git 项目或关闭时不写。现有 `smarter-memory install` 命令仍按全部模块安装且不改项目 `.gitignore`。

---

---

## 试用一次与用量参考（下一版统一引导）

下一版统一引导提供「先试试」：先预览计划规模与用量参考，再单独确认对单个有效会话执行一次提取。行为与口径如下：

- **只试一次提取**：仅发起一次 `deposit_extract`，返回临时样例；不运行冲突消解（reconcile）、不写入正式进度与项目库、不改宿主配置、不触发 Dreaming。试用结束后同一会话仍可正式入选，正式接入前重复选择该会话可能再次消耗额度。
- **无效会话不替代**：空会话、低信号或无信号会话直接返回原因，0 次模型调用，不会自动换用其他历史；请求失败只展示失败，不自动重试或扩大范围。预览与用量估算始终不调用模型。
- **用量分列呈现**：计划规模、用量参考与试用实耗分开显示。有同模型且规模相近的历史样本时标注样本条数；无记录时显示「未知」。模型未返回 usage 时输入/输出 Token 显示「未知」，不会按 0 计入，也不在没有计价依据时换算金额。
- **参考样例（非承诺）**：本仓库 2026-12-28 单次 agy 记录，5 个会话提取用时 28 秒，输入 28,082 / 输出 3,441 Token；后续整合另耗 39.5 秒，输入 24,590 / 输出 5,189 Token。它只说明提取与整合两阶段的区别，不代表计价或时长承诺，不能推算单会话试用费用。

---

## 日常掌控

```bash
smarter-memory pages                                       # 页目录
smarter-memory list [--page convention] [--all]            # 条目（--all 含 invalidated）
smarter-memory search convention "启动入口"                  # 页内检索
smarter-memory show <item_id>                              # 条目 + 字段定义 + revisions
smarter-memory edit <item_id> --fields '{"rule":"新规则"}'    # 人工编辑 → protection=2
smarter-memory edit <item_id> --title "新标题" --reason "复核"
smarter-memory status | disable | enable
smarter-memory clear --yes                                 # 清当前项目数据
smarter-memory uninstall                                   # 还原 Codex 配置与单一 skill（含 references/），保留项目记忆
```

**改结构**：直接编辑 `<project>/.smemory/config.yaml`（pages/fields 用 map；可改字段说明、收录规则、信号、limits、`dream.l3.sections` 与 `dream.l2.guidance`）。保存后下一次生成与召回立即生效（配置按请求加载，无需重启 daemon）；`smarter-memory pages` 可立即看到新页。配置有 error 时阻止生成，`doctor` 的 `memory_config` 报 FAIL；旧 `config.json` 需手工迁移为 YAML。

**改条目**：`smarter-memory edit <item_id> --fields '{"rule":"…"}'`（human 编辑，protection=2）；让 Agent 调 `memory_edit`（protection=1）。两者都不会被后续自动沉淀覆盖。

---

## 排障

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `doctor` 的 `memory_config` FAIL | `config.yaml` 语法/字段错误，或仅存旧 `config.json` | 按 FAIL 详情修正 YAML；旧 JSON 需按 contracts §2 迁移为 YAML map 结构 |
| `doctor` 中某模块显示 `SKIP` | 该宿主未在用户设置中选中，或该模块在 `settings.modules` 中主动关闭 | 属预期状态；需要时在设置中开启后重新应用安装计划 |
| `status.config_source = default` | 项目还没 `init`/还没生成过 | `smarter-memory init` |
| SessionStart 后 `deposits` 不涨 | daemon 不可达（spool 已写）或该 session 已沉淀 | `smarter-memory doctor`、`daemon status`、`status`；看 `runtime/daemon.log`；检查 `list --all` |
| `memory_search` 报未知页 | 页 id 不在配置里 | 先调 `memory_pages`；错误信息列出可用页 |
| `memory_edit` 报 `unknown_field` | 字段名不在该页 fields 里 | 看 `show <id>` 的 `Page fields` |
| `memory_edit` 报 `invalidated` | 条目已作废 | 不可编辑/复活；重新生成新条目（或等生成侧） |
| 生成一直用到 mock | `SMARTER_MEMORY_LLM=mock` 还在环境里 | `unset SMARTER_MEMORY_LLM` |
| Codex 不调用记忆工具 | skill 未被发现或 MCP 未加载 | `doctor` 查 `mcp`/`skill`；显式 `$smarter-memory`（按需读取 Skill 内 `references/` 分册）；看 `/mcp` |

## 卸载清单

1. `smarter-memory uninstall --target all`（或指定 `--target codex|antigravity|claude`）：移除受管 SessionStart hook、MCP 块、用户级 `~/.codex/AGENTS.md` 与 `~/.claude/CLAUDE.md` 托管块、单一 Skill（含 `references/` 分册）、Antigravity 原生 Plugin 与 Claude Code skills-directory plugin，按 manifest 精确还原；预先存在或被用户修改的文件与独立安装的 Skill 会保留/还原。
2. 删除各项目里的 `<project>/.smemory/`（记忆 + 配置 + 运行时）；项目 `.gitignore` 中忽略 `.smemory/` 的规则保留，如需恢复可手动移除。
3. 删除全局 `~/.smarter-memory/`（manifest / disabled / skill 备份）；如全局安装则 `npm uninstall -g smarter-memory`（或 `npm unlink -g smarter-memory`）。
