# TUI 与首次引导（v0.2）

> 面向使用者与维护者：说明 TUI 的产品定位、进入条件、首次引导（含冷启）、主界面五个页面、键位与边界。
> 接口见 [contracts.md](./contracts.md)，口径见 [product.md](./product.md)。

## 1. 定位

- `smarter-memory tui` 是一个**薄客户端**：所有业务数据走 daemon RPC，TUI 只负责终端渲染与键盘状态机（纯函数渲染便于单测）。
- 首次启动进入引导（冷启是一次性引导过程）；完成后持久化 `meta.onboarding_completed_at`，之后直接进主界面。
- 非 TTY 直接退出 1；窗口建议 ≥ 80×24（最小 50×14）。

## 2. 首次引导（四步）

1. **欢迎 / 产品概述**：说明生成（Stop → 逐页结构化条目）与召回（页目录 → 页内检索）、反馈只编辑。
2. **环境检查**：`doctor` 列表（codex 登录、hooks、mcp、skill、memory_config 等）；`i` 执行安装/修复（hooks + MCP + skill），`r` 刷新，`s` 跳过。
3. **项目与 k**：确认项目目录（当前 cwd）与冷启会话数 k（默认 5）；可编辑路径。
4. **执行冷启**：调用 `bootstrap(k)`，逐页显示结果（signal / 新建 / 更新 / 守卫 / token）；完成写入引导标记。

维护页的「重新运行首次引导」只重置引导标记、不清记忆；已沉淀会话在冷启时会自动跳过（幂等）。

## 3. 主界面（5 页）

| 页 | 键 | 内容 |
| --- | --- | --- |
| 概览 | `1` | daemon / 项目 / 配置来源；**页目录**（页 id、标题、用途、字段名、active 条数）；条目总数与计量；提示下一步 |
| 记忆 | `2` | 按页筛选的条目列表（`Tab` 切换页 / All）；`Enter` 看详情（控制字段 + 业务字段 + 页字段定义 + revisions）；`a` 含已作废；`/` 过滤；`r` 刷新 |
| 检索 | `3` | `←→` 或 `Tab` 选页 → `Enter` / `/` 输入查询 → 结果列表（score、命中字段、更新时间） |
| 状态 | `4` | daemon 状态、本地 Codex provider 信息、基本计量、`r` 刷新 |
| 配置（维护） | `5` | `init_config`（写出/修复 `.smarter-memory/config.json`）、`install`（安装/修复 Stop hook + MCP）、`reonboard`（重跑引导）、`clear`（清空当前项目记忆，需输入 `yes`）、`toggle_disable`（停用/启用） |

## 4. 编辑向导（`e`）

在记忆详情页按 `e` 打开多字段编辑向导：

1. 编辑标题（`Enter` 下一步，`Esc` 取消）。
2. 依次编辑该页声明的每个业务字段（`Enter` 下一项，可留原值）。
3. 可选修改原因（可空）。
4. 保存：调用 `memory_edit`，`actor=human` → `protection=2`、`version+1`、revision `human_edit`。

编辑只针对 active 条目；invalidated 条目在详情页不可编辑（只读展示）。TUI 没有新增/删除/作废按钮（与 MCP 工具口径一致）。

## 5. 键位总表

| 上下文 | 键 | 行为 |
| --- | --- | --- |
| 全局（主界面） | `1`–`5` | 切换页面 |
| | `?` | 帮助（任意键 / `Esc` 关闭） |
| | `q` / `Ctrl+C` | 退出 |
| 记忆列表 | `↑↓` | 选择 |
| | `Enter` | 查看详情 |
| | `Tab` / `Shift+Tab` | 切换页过滤 |
| | `a` | 显示/隐藏已作废 |
| | `/` | 输入过滤词 |
| | `r` | 刷新 |
| 详情 | `e` | 编辑（向导） |
| | `b` / `Esc` | 返回列表 |
| 检索 | `←→` / `Tab` | 切换目标页 |
| | `Enter` | 对当前页执行检索（空词先输入） |
| | `/` | 修改查询词 |
| | `↑↓` | 选结果 |
| 配置（维护） | `↑↓` / `Enter` | 选择 / 执行；危险操作需输入确认词（`clear` 输入 `yes`） |
| | `r` | 刷新 |

## 6. 数据边界

- TUI 不直接写数据库；业务读写全部经 daemon RPC（`status/pages/list_items/show_item/memory_search/memory_edit/bootstrap/clear_project/...`）。
- 仅两处直接操作本机文件：安装器（install/uninstall，经 `installer.ts` 与 daemon 调用）与 `disabled` 标志（toggle_disable）。
- 配置（页 / 字段 / prompt / 信号）通过编辑 `<project>/.smarter-memory/config.json` 完成；TUI 的 `init_config` 只在缺失时写出默认 9 页预设，不覆盖已有修改。
- 引导标记在 `meta` 表中（`status.onboarding` 字段）；切换项目后可在配置页重跑引导。

## 7. 单测覆盖

`test/unit-tui.test.ts` 与 `test/unit-onboarding.test.ts` 覆盖：渲染纯函数（概览页目录 / 记忆列表筛选 / 详情 / 检索页选页 / 帮助 / 引导各步）、选择器（页过滤、可见条目、编辑字段序列）、表单与键位状态机、非 TTY 行为与引导完成态持久化。
