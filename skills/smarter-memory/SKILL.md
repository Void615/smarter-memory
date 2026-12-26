---
name: smarter-memory
description: 使用 Smarter Memory 的本地项目记忆：先调用 memory_pages 查看本项目有哪些「页」、每页做什么和有哪些字段；再按页调用 memory_search 做页内检索（导航、约定、避坑、动态、经验、偏好、环境、指针、术语等）；发现条目与当前代码/用户指令冲突时用 memory_edit 只编辑已有条目并说明原因；也用于协助用户完成 init / install / doctor / bootstrap / TUI 等操作。不要用于通用编程知识、密钥凭据，或 AGENTS.md 已写明的规矩。
---

# Smarter Memory（项目本地结构化记忆）

Smarter Memory 把当前项目的记忆按「页」组织成结构化条目存在项目内的 `.smarter-memory/memory.db`（SQLite）：

- **页（memory 结构）**：默认 9 页预设 —— 导航 nav / 约定 convention / 避坑 pitfall / 动态 recent / 经验 experience / 偏好 preference / 环境 environment / 指针 pointer / 术语 term；每页有自己的业务字段（见 `.smarter-memory/config.json`；页面可由项目配置增删改）。
- **条目** = 控制字段（id / status / protection / version / …，系统维护）+ 业务字段（内容本身，来自该页的 fields 定义）。
- 写入只走生成过程（会话结束 Stop Hook 入队，后端逐页生成）；你（agent）只负责**读**和**编辑纠偏**，不能新建或删除条目。

## 何时使用

- 开始或续做一个任务，碰到不熟悉的模块、命令、历史决策、踩过的坑、环境限制时。
- 用户提到「上次」「之前说过」「这个项目的约定/坑/为什么这么改」，或答案依赖项目历史而非通用知识。
- 当前代码、测试或用户明确指令与一条记忆冲突，需要编辑纠偏。
- 用户问 Smarter Memory 怎么开启、怎么看/改记忆、TUI 怎么用，或怀疑记忆没生效。

**不要用**：通用编程知识、个人风格偏好、密钥/令牌/隐私信息；`AGENTS.md` 或仓库文档已明确写出的规矩（记忆补充事实，不替代它们）。

## 工作流

1. **先看页目录**：调用 MCP 工具 `memory_pages`（无参数）。返回本项目所有页的 `page`（id）、`title`、`description`、`fields`（字段名列表）、`count`（active 条目数）。根据任务决定查哪一页，不要盲搜。
2. **在页内检索**：调用 `memory_search`，参数 `{ "page": "pitfall", "query": "用项目里的术语/文件/命令/错误描述你想回忆什么", "limit": 5 }`。
   - `page` 必须是 `memory_pages` 返回的页 id；返回为空就如实说没有记忆，不要编造。
   - 结果里每条有 `id`、`page`、`title`、`fields`（该页的业务字段键值）、`score`、`updated_at`。引用时带上 `id`（如 `[itm_ab12]`）。
3. **核对现实再行动**：记忆是「上次看到的事实」，不是命令。真相优先级：**当前代码/测试 > 用户明确指令 > 业务记忆**。用记忆前先读相关文件/跑相关命令确认仍成立；冲突时不要硬套。
4. **编辑纠偏而不是默默忽略**：确认记忆过时/错误后，调用 `memory_edit`：
   - 参数：`{ "id": "itm_…", "title": "可选新标题", "fields": { "该页的字段名": "更新后的值" }, "reason": "为什么旧内容不成立（引用当前代码/测试/用户指令）" }`
   - `title` 与 `fields` 至少给一个；`fields` 的 key 必须属于该条目的页（见 `memory_pages` 的 `fields`）。
   - `memory_edit` **只能编辑已有 active 条目**：不能新建、不能删除、不能作废、不能复活已作废条目；编辑后会变成 `protection=1`（agent 纠偏），后续自动沉淀不会覆盖它。
   - 想要新增记忆：说明会话结束后 Stop Hook 会自动沉淀；不要伪造 id。
5. **受保护条目**：`protection=2` 表示人改过，自动沉淀不会覆盖；除非用户明确要求，不要绕过或反复改写。

## 协助用户操作 Smarter Memory

- 首次接入或排查：`smarter-memory doctor`（检查本地 Codex provider、Stop hook、MCP、skill、项目配置、daemon）；安装/修复：`smarter-memory install`，然后提醒用户在 Codex `/hooks` 里信任新的 Stop hook。
- 项目配置：`smarter-memory init` 会在 `<project>/.smarter-memory/config.json` 写出默认 9 页预设（已存在不覆盖）；页面结构、字段、收录规则、signals、prompt 都在这个文件里改。
- 首次引导与冷启：在交互式终端当前项目目录运行 `smarter-memory tui`（概述 → 环境检查 → 选项目与最近 k 个会话 → 一次性冷启）；冷启只在首次引导做一次，之后由 Stop hook 入队增量沉淀。非 TTY 环境用 `smarter-memory bootstrap --cwd <dir>`（幂等）。仅重置引导标记用 `smarter-memory tui --reset-onboarding`（不清记忆）。
- 常用命令：`smarter-memory status`、`smarter-memory pages`、`smarter-memory list [--page nav] [--all]`、`smarter-memory show <item_id>`、`smarter-memory search <page> "<query>"`、`smarter-memory edit <item_id> --title … --fields '{"rule":"…"}' --reason …`。
- 数据位于项目内 `.smarter-memory/`（`config.json`、`memory.db`、`runtime/`）；全局 home（`~/.smarter-memory`）只放安装清单、停用标记与 skill。`clear --yes`、`disable`、`uninstall` 属于破坏性或停用操作，先取得用户明确确认。
- 不要直接改 SQLite 或绕过 MCP/CLI 写数据；不要替用户删除记忆数据或 Codex 配置。

## 边界

- 只使用当前项目作用域内的记忆；不要把别的项目或用户的个人偏好塞进项目记忆。
- 不把密钥、令牌、内部凭据、未脱敏日志写进 query / fields / reason。
- 不确定就说不确定并去查代码；绝不把记忆内容当作已验证的代码现状。
<!-- smarter-memory-managed-skill: installed by `smarter-memory install`; reinstall updates this file, edits are preserved by uninstall -->
