# TUI 与首次引导（v0.2）

> 面向使用者与维护者：说明 TUI 的产品定位、进入条件、首次引导（含冷启）、主界面导航与键位、行内编辑、边界与单测覆盖。
> 接口见 [contracts.md](./contracts.md)，口径见 [product.md](./product.md)。

## 1. 定位与布局

- `smarter-memory tui` 是一个**薄客户端**：所有业务数据走 daemon RPC，TUI 只负责终端渲染与键盘状态机（渲染是 `renderScreen(state, cols, rows)` 纯函数，便于单测）。
- 首次启动进入引导（冷启是一次性引导过程）；完成后持久化 `meta.onboarding_completed_at`，之后直接进主界面。
- 非 TTY 直接退出 1；窗口建议 ≥ 80×24（最小 50×14，更小显示「终端窗口太小」提示）。

主界面固定三段：

```
 ◆ Smarter Memory v0.2.2   ● 在线   ·   项目 demo-repo   ·   LLM codex · openai
──────────────────────────────────────────────────────────────────────────────
 左导航树（约 24 列）        │  右内容（随左树选择切换）
──────────────────────────────────────────────────────────────────────────────
 当前上下文提示（键位）       │
 最近一条 toast / 输入提示   │
```

- 风格只用**反色选中 + 语义色（cyan/yellow/red/green）+ 少量标记（▸ · ●）**，不再画满屏字符画边框；`--no-color` 或 `NO_COLOR` 时所有 ANSI 颜色降级为纯文本，选中靠 `▸`（聚焦时）与 `·` 区分。
- 中文对齐统一走 `text.ts` 的 `displayWidth / padEndWidth / truncateToWidth / wrapText`；长文本按显示宽度换行，ASCII 片段（路径 / URL / provider 字段）优先在空格处折行。

## 2. 首次引导（四步，一屏一步）

顶栏固定为 `Smarter Memory v… · 首次引导` + 步骤条（`● 当前 ─ ○ 下一个`：欢迎 → 环境检查 → 项目与冷启 → 完成）。

1. **欢迎**：一句话说清生成（会话结束按页沉淀为结构化条目）与召回（页目录 → 页内检索）及「冷启只做一次」，并列出默认 9 页各自记什么；`Enter` 下一步。
2. **环境检查**：`doctor` 列表（`[PASS]/[WARN]/[FAIL]` 按状态着色）；`i` 安装/修复 SessionStart hook + MCP + 单一 Skill（含 `references/` 分册；toast 按实际计数显示 `hook N 项 / skill 1/1`），`r` 刷新，`Enter` 下一步。
3. **项目与冷启**：显示项目名、已有记忆数、冷启会话数 k（`←→` 调 1–20）、最近会话列表（`[已沉淀]/[待处理]`）；`e` 改项目目录（单行输入，`Enter` 重新扫描），`Enter` 开始冷启，`s` 跳过（只写引导标记，不冷启）。
4. **冷启 / 结果**：调用 `bootstrap(k)`，运行中显示 spinner 与阶段说明；完成后逐页展示 signal / 新建 / 更新 / 作废 / 守卫 / tokens，`Enter` 进入主界面；失败可 `r` 重试或 `s` 跳过。

运维里的「重新运行首次引导」只重置引导标记、不清记忆；已沉淀会话在冷启时会自动跳过（幂等）。

## 3. 主界面：左导航树 + 右内容

左侧只有**四个入口**，`↑↓` 移动即切换右内容（状态栏的提示随焦点变化）：

| 入口 | 右内容 |
| --- | --- |
| **记忆 · 全部**（页头，兼任跨页总览） | 全部 active 条目；`←` 折叠子页、`→` 展开；展开后下面挂 9 页目录（每页显示 active 条数） |
| **各页**（nav / convention / pitfall / recent / experience / preference / environment / pointer / term） | 该页条目列表 |
| **生成记录** | 最近 job 列表（`#id kind 状态 汇总 · 时间`，来自 `recent_jobs` RPC）；`Enter` 看逐页 trace（有信号/无信号、新建/更新/作废/跳过、守卫命中、tokens） |
| **状态** | daemon（pid/运行/队列/空闲退出）、本地 Codex provider（`describeCodexProvider`）、`doctor` 自检（进入时刷新）、项目与计量 |
| **运维** | `init_config` / `install` / `reonboard` / `clear`（需输入 `yes`）/ `toggle_disable`，每项带说明与危险标记 |

### 记忆列表

- 行格式：`标题`（`全部` 下带 `[页]` 前缀）+ 右侧 `徽标 v版本 · 相对时间`；徽标 `人工`（protection 2）/ `agent`（1）/ `auto`（0），已作废条目加 `已作废 ·` 并变暗。
- `Enter` 打开详情；`a` 切换是否包含已作废；`r` 刷新；`Esc`：有检索词先清检索，再按一次回到导航树。

### 记忆详情

- 第一行 `[页标题] 条目标题`，第二行控制字段摘要：`保护 人工锁定 · v2 · 更新 2 小时前 · 使用 0 次 · itm_xxx`。
- 业务字段 hero 区：每行 `字段名 · 字段说明`（青色）+ 换行后的值；未在页里声明的字段标 `（未声明）`；已作废条目只读并提示。
- 溯源：最近 6 条 revisions（动作 / source / session / 时间 / 原因），其余提示用 CLI `show` 查看。
- `↑↓ / PgUp / PgDn` 滚动（详情内容可超过一屏）。

### 检索（`/`）

- 在**具体页**按 `/`：调 `memory_search(page, query, limit=20)`，页内检索，标题显示 `检索「词」· 页 … · 命中 x / 候选 y · zms`。
- 在**记忆 · 全部**按 `/`：对目录里每页各调一次 `memory_search(limit=5)`，合并按 score 降序取前 20，标题标 `跨页汇总` —— 只是把页内检索并行汇总，不引入新的打分或语义路由。
- 结果行带 `[页] score · 时间` 与字段预览；`Enter` 打开详情；`Esc` 清除检索回到普通列表。

### 生成记录

- 列表：`#12 deposit 新建 2 更新 1 作废 0 守卫 1  完成 · 1 分钟前`；失败 job 标红并显示错误。
- 详情：Session / 耗时 / 汇总（含 LLM 次数与 tokens）/ 逐页（无信号：跳过 0 LLM；有信号：四类计数 + `guard:` 行）。

## 4. 行内编辑（详情页 `e`）

- 编辑行序列固定为：`标题` → 该页声明的每个业务字段（带字段说明）→ `原因（可选，写入溯源）`；页未声明字段时回退到条目现有字段。
- 交互：`↑↓` 选行，`Enter` 进入该行输入（出现光标 `▏`，支持 `←→/Home/End/Backspace/Delete/Ctrl+A/Ctrl+E`），`Enter` 确认本行并自动下移，`Esc` 取消本行；`Ctrl+S` 保存全部，`Esc`（非输入态）退出编辑。
- 保存：只发送真正变化的 title / fields；空标题拒绝；无改动提示而不是发请求；调用 `memory_edit`，`actor=human` → `protection=2`、`version+1`、revision `human_edit`，成功后 toast `已保存并锁定 protection=2（人工）` 并刷新条目与详情。
- 只对 active 条目开放；invalidated 只读。TUI 没有新增 / 删除 / 作废入口（与 MCP 口径一致）。

## 5. 键位总表

**只有一套主键位**，所有面板一致：

| 键 | 行为 |
| --- | --- |
| `↑↓` | 在当前面板移动（左树即切换右内容；列表即选择；详情即滚动；编辑即选行） |
| `Enter` | 进入 / 打开 / 执行该行（导航树→焦点切到右侧；列表→详情；job→详情；运维→执行；编辑→进入该行） |
| `Esc` | 逐层返回：取消输入/本行编辑 → 关编辑 → 关详情 → 清检索 → 焦点回左树 → 清 toast |
| `Tab` | 在左导航树与右内容之间切换焦点 |
| `?` | 帮助覆盖层（任意键关闭） |
| `r` | 刷新当前数据（状态页同时重跑 doctor；详情页重载详情） |
| `q` / `Ctrl+C` | 退出（输入/编辑态下 `q` 是普通字符） |

仅在对应上下文生效的键：

| 上下文 | 键 | 行为 |
| --- | --- | --- |
| 左导航（记忆） | `←` / `→` | 折叠 / 展开 9 页子目录（`→` 已展开时进入右侧） |
| | `Space` | 在页头折叠/展开子目录 |
| 记忆列表 | `/` | 打开检索输入（预填当前词） |
| | `a` | 含 / 不含已作废（有检索词时重跑检索） |
| 记忆详情 | `e` | 进入行内编辑 |
| 编辑态 | `Ctrl+S` | 提交保存（输入中也可用：先确认本行再保存） |
| 运维 | `Enter` | 执行；`clear` 弹确认输入，必须输入 `yes` 才执行 |

引导态键位：`Enter` 下一步 / 开始冷启 / 进入主界面；`i` 安装；`r` 重试/刷新；`←→` 调 k；`e` 改项目目录；`s` 跳过；`Esc` 退出。

## 6. 数据边界

- TUI 不直接写数据库；业务读写全部经 daemon RPC（`status / list_items / show_item / recent_jobs / memory_search / memory_edit / bootstrap / onboarding_* / clear_project / ...`）。
- 仅两处直接操作本机文件：安装器（`install`，经 `installer.ts`）与 `disabled` 标志（`toggle_disable`，并尝试 `shutdown` daemon）。
- 配置（页 / 字段 / 规则 / 信号 / L2-L3 章节）通过编辑 `<project>/.smemory/config.yaml` 完成；TUI 的 `init_config` 只在缺失时写出默认 9 页预设，不覆盖已有修改（提示词为源码文本文件，不在项目配置内）。
- 引导标记在 `meta` 表（`status.onboarding`）；切换项目可在运维里重跑引导。

## 7. 单测覆盖

- `test/unit-tui.test.ts`（5 项）：`text.ts`（CJK 宽度 / 截断 / 换行含 ASCII 折行 / sanitize）；`selectors.ts`（`buildNavRows` 导航树、`navIndexFor` 派生选中、`visibleItems`、`pageCounts`、`relativeTime`、`protectionLabel`）；引导各步渲染；主界面全部视图（记忆列表 / 详情 / 行内编辑 / 跨页检索 / 生成记录与 job trace / 状态 / 运维 / 帮助 / 小窗口提示）；键位状态机（左树移动切页、Tab 焦点、帮助、`/` 输入与 `Esc` 取消、`←→` 折叠）。
- `test/unit-onboarding.test.ts` 覆盖引导标记持久化、冷启结果与「非 TTY 退出 1」。
- `test/e2e.test.ts` 的 05 步断言 `recent_jobs` 返回已完成 job 的 `result.totals` 与逐页 `signal`。