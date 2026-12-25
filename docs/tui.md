# TUI 与首次引导（冷启是一次性引导过程）

> 适用版本：v0.1.0 原型（M1–M3 + 本地 Codex provider 统一 + TUI/一次性引导已落地）
>
> 面向使用者与维护者：说明 TUI 的产品定位、进入条件、首次引导（含冷启）、主界面五个页面、键位、状态与数据边界。

## 1. 一句话定位

`smarter-memory tui` 是一个**只依赖本机终端**的交互界面：让用户第一次安装后，用一次**引导式冷启**把历史会话变成首批记忆；之后日常只做三件事——看产品在记什么、检索/纠正记忆、查看运行状态与维护。

核心产品判断（来自用户反馈）：

> **冷启应该是「引导过程中的一次性过程」**，而不是常驻的、可反复触发的功能按钮。

因此：

- 首次运行 `tui` 时，若本机尚未完成引导（`meta.onboarding_completed_at` 为空），进入**四步首次引导**：欢迎与概述 → 环境检查 → 选择项目与冷启范围 → 执行冷启与结果。
- 引导完成后写入 `meta.onboarding_completed_at` / `onboarding_version` / `onboarding_project_key` / `onboarding_summary`；**再次运行 `tui` 直接进入主界面**，不再自动进入引导。
- 冷启本身仍幂等（已沉淀的 session 在 `sessions` 表里跳过），但产品上不再把它当作日常入口；日常增量沉淀由 Codex `Stop` Hook 异步完成。
- CLI `bootstrap` 保留，作为自动化、评测与高级用户入口；TUI 主界面不提供“随时再冷启”按钮，只在 **5 维护 → 重新运行首次引导** 里显式重置引导标记后重新走一遍引导（**只重置标记，不清空记忆**）。

## 2. 启动方式

```bash
smarter-memory tui [--cwd DIR] [--reset-onboarding] [--no-color]
```

| 选项 | 作用 |
| --- | --- |
| `--cwd DIR` | 当前项目目录（默认 `process.cwd()`）；用于项目解析、会话扫描、记忆查询 |
| `--reset-onboarding` | 仅重置引导完成标记（不清记忆），强制进入首次引导（与维护页“重新运行首次引导”等价） |
| `--no-color` | 关闭 ANSI 颜色（也可在 `NO_COLOR=1` 的终端里使用） |
| 非 TTY | 立刻提示“需要在交互式终端（TTY）中运行”，退出码 `1`，不修改任何状态 |

要求：终端至少 `50×14`；小于该尺寸时只显示“终端窗口太小”提示，不渲染主界面。

启动后会懒启动本地 daemon（经 Unix Socket RPC），读取 `status`（含本地 Codex provider 信息）与 `onboarding_status`；若无法连接 daemon，会在引导首屏显示错误提示。

## 3. 首次引导（Onboarding）

| 步骤 | 页面 | 内容与操作 |
| --- | --- | --- |
| 1/4 | 欢迎与产品概述 | 产品一句话、四类记忆（导航 / 约定 / 避坑 / 动态）、“为什么冷启只在这里做一次”；`Enter` 开始环境检查 |
| 2/4 | 环境检查 | 展示 `doctor` 检查结果（本地 Codex provider、hooks、MCP、skill、daemon 等）；`i` 自动安装/修复 hooks、MCP 与 Codex skill，`r` 重查，`Enter` 继续 |
| 3/4 | 选择项目与冷启范围 | 显示项目解析结果、最近 k 个会话（已沉淀 / 待沉淀）、现有活跃记忆数；`←/→` 调 k（1–20），`e` 修改项目目录，`r` 重扫，`Enter` 开始冷启，`s` 跳过冷启 |
| 3/4 | 正在冷启 | 调用 daemon `bootstrap`（使用本地 Codex provider / `SMARTER_MEMORY_LLM` 配置），显示 spinner；完成后进入结果页 |
| 4/4 | 完成 | 展示选中/处理会话数、新增/更新/作废/守卫命中、LLM 调用与 tokens、耗时；`Enter` 完成引导并进入主界面 |
| 3/4 | 冷启失败 | 显示错误；`r` 重试 `bootstrap`，`s` 跳过冷启并完成引导，`Esc` 退出 |

完成态：

- `onboarding_complete` 写入 `meta.onboarding_completed_at`、`onboarding_version=1`、`onboarding_project_key`、`onboarding_summary`，并记一条 `metrics(kind='onboarding', detail.action='complete')`；
- 跳过冷启也会写入完成标记（`summary.skipped=true`），之后靠 Stop Hook 增量沉淀。

## 4. 主界面（5 个页面）

顶栏显示：版本、当前项目、daemon 状态（pid / running）、LLM 通道与本地 Codex provider（provider id / model）；第二行是页面标签。

| 键 | 页面 | 主要内容 |
| --- | --- | --- |
| `1` | 概览 | 产品概述、四类记忆计数、读写路径、当前项目摘要、引导/冷启完成态、Markdown 视图目录、快捷入口 |
| `2` | 记忆 | 四类记忆列表（`Tab` 切分类、`a` 显示/隐藏已作废、`/` 过滤、`↑↓` 选择、`Enter` 查看详情）；详情页 `e` 编辑、`i` 作废、`s` 同步 Markdown |
| `3` | 检索 | 输入查询词走 `memory_search` 三段深查；`↑↓` 选择结果，`Enter` 跳到记忆详情查看，`/` 修改查询 |
| `4` | 状态 | daemon 状态、本地 Codex provider 解析结果（config 路径、provider/model/base_url/wire_api/auth）、doctor 自检、计量（LLM 调用/tokens、hooks、searches、deposits、mutations 等） |
| `5` | 维护 | `↑↓` 选择、`Enter` 执行：安装/修复 hooks、MCP 与 Codex skill、同步 Markdown 手工修改、重新运行首次引导、清空当前项目记忆（需输入 `yes` 确认）、停用/启用插件 |
| `?` | 帮助 | 全局键位、记忆浏览/详情、检索与关键概念（protection 语义、冷启定位、读写路径） |

全局键：`1–5` 切页；`r` 刷新当前页；`?` 打开帮助（任意键关闭）；`Esc` 逐级返回（详情 → 列表 → 概览）；`q` 退出（引导中 `Esc`/`q` 退出）；`Ctrl+C` 强制退出。

### 4.1 记忆查看与管理

- **浏览**：默认只显示 `active`；`a` 可含已作废；`/` 按标题/正文/id 做本地过滤；`Tab` 在 全部→导航→约定→避坑→动态 间循环。
- **详情**：展示标题、分类、protection、来源、更新时间、正文、原因与 revisions 历史。
- **编辑（`e`）**：标题（`Enter` 下一步）→ 正文（多行，`Ctrl+S` 下一步）→ 修改原因（必填，`Enter` 提交）。通过 daemon `memory_mutate`（`actor: human`）提交，写入 `human_edit` revision，`protection=2`（人工锁定，只升不降）。
- **作废（`i`）**：填写原因后提交 `memory_mutate action=invalidate`，`protection=2`；已作废条目不会被后续自动沉淀复活。
- **同步（`s`）**：调用 `sync_markdown`，把外部编辑器对 4 个 Markdown 视图的手改回填到 SQLite 并锁定，然后刷新列表/详情/状态。

### 4.2 检索

- 查询经 daemon `memory_search`（与 MCP `memory_search` 同一实现）：Stage1 确定性召回 → 必要时 LLM Judge 精排 → 返回带 `sources` 的条目。
- 搜索结果 `Enter` 直接打开对应记忆详情，可在详情内继续编辑/作废。

### 4.3 状态与维护

- **状态页**：展示 daemon、本地 Codex provider、`doctor` 检查项、计量摘要；`r` 重新拉取。
- **维护页**：
  - `install`：调用共享安装器幂等写入 5 个 Hook、MCP 托管块与用户级 Codex skill；
  - `sync`：同记忆同步；
  - `reonboard`：调用 `onboarding_reset`，只删除 4 个 onboarding meta 键并记 `action=reset` 计量，**不动 items/revisions/Markdown**；随后进入首次引导；
  - `clear`：调用 `clear_project` 清空当前项目记忆（需输入 `yes` 二次确认，危险操作）；
  - `toggle_disable`：切换 `disabled` 标记文件，停用/启用插件（下一次 Hook/MCP 生效）。

## 5. 状态模型与边界

- TUI 自身**不直接读写 SQLite / 记忆文件**；除安装器与 `disabled` 标记文件外，全部业务操作通过 daemon Unix Socket RPC 完成。
- 使用的 RPC：`status`、`onboarding_status`、`onboarding_plan`、`onboarding_complete`、`onboarding_reset`、`bootstrap`、`memory_list`、`memory_show`、`memory_mutate`、`memory_search`、`sync_markdown`、`clear_project`。
- 引导完成态保存在 daemon SQLite 的 `meta` 表；不是按项目强制——一个本机只需完成一次引导（记录完成时的项目 key 与摘要）。换项目使用同一 daemon 数据即可；如需对另一个项目补冷启，可在维护页重置引导或使用 CLI `bootstrap --cwd`。
- 非 TTY 环境下不进入 raw mode、不输出 ANSI 控制序列。
- 终端 `resize` 会重绘；渲染为纯函数 `renderScreen(state, cols, rows)`，单测无需真实终端。

## 6. 与 CLI / Hook / MCP 的关系

| 入口 | 定位 |
| --- | --- |
| `smarter-memory tui` | 给人用的交互界面：首次引导（含一次性冷启）+ 日常查看/管理/检索/状态/维护 |
| `smarter-memory bootstrap` | 自动化/评测/高级入口；与引导中的冷启调用同一 daemon RPC |
| 5 个 Hook / MCP `memory_search`、`memory_mutate` | 给 Codex 用的轻推与深查/纠偏通道；TUI 展示并管理它们产生的结果 |
| `smarter-memory doctor` | 与引导环境检查、状态页共用 `collectDoctorChecks`（含本地 Codex provider 检查项） |

## 7. 验收与测试

- `test/unit-tui.test.ts`：文本宽度/截断/换行、选择器、引导/主界面/帮助/小终端渲染。
- `test/unit-onboarding.test.ts`：`onboarding_plan → complete → bootstrap → reset` 生命周期，验证重置只清引导标记不清记忆；`tui` 非 TTY 退出码 1。
- `npm test` 共 45 项（含上述新增与 skill 测试）；`npm run eval:test` 35 项；`npm run eval:smoke` 13 项检查。