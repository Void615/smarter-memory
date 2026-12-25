---
name: smarter-memory
description: 使用 Smarter Memory 的本地项目业务记忆：任务开始或续做时读取项目摘要/轻推；需要模块入口、隐性约定、避坑、近期决策时调用 memory_search 深查；发现记忆与当前代码/用户指令冲突，或用户纠正项目事实时调用 memory_mutate 纠偏并说明原因；也用于协助用户完成首次引导、TUI 管理、doctor/status/sync 等操作。不要用于通用编程知识、个人偏好、密钥凭据，或 AGENTS.md 已写明的规矩。
---

# Smarter Memory（项目业务记忆）

Smarter Memory 把当前 Codex 项目的业务事实压成四类互不混用的记忆：**nav（导航）/ convention（约定）/ pitfall（避坑）/ recent（动态）**。Hook 会在需要时自动轻推，需要细节时由你主动深查；你是记忆的使用者和纠偏者，不是数据库管理员。

## 何时使用

- 开始或续做一个任务，尤其碰到不熟悉的模块、构建/测试命令、历史决策时。
- 用户提到「上次」「之前说过」「这个项目的约定/坑/为什么这么改」，或答案依赖项目历史而非通用知识。
- 上下文里已出现 `<smarter-memory …>` 摘要或 `<smarter-memory-hint>`，但需要完整正文、触发条件、来源或更多条目。
- 当前代码、测试或用户明确指令与一条记忆冲突，需要纠偏或作废。
- 用户问 Smarter Memory 怎么开启、怎么看/改记忆、TUI 怎么用，或怀疑 Hook/记忆没生效。

**不要用**：通用编程知识、个人风格偏好、密钥/令牌/隐私信息；`AGENTS.md` 或仓库文档已明确写出的规矩（记忆补充事实，不替代它们）。

## 工作流

1. **先读已有上下文**：优先看会话开头注入的 `<smarter-memory project="…">` 摘要与 `<smarter-memory-hint>` 提示；已被轻推命中的条目不要重复深查。
2. **需要细节时深查**：调用 MCP 工具 `memory_search`，参数 `{ "query": "用项目里的术语/文件/命令/错误描述你想回忆什么", "limit": 5 }`（可选 `cwd`、`session_id`）。查询要具体；返回为空就如实说没有记忆，不要编造。
   - 结果里每条有 `id`、`category`、`title`、`content`、`triggers`、`status`、`protection`、`sources`。优先用高相关、非 `invalidated` 的条目，并在回答中引用 `id`（如 `[itm_ab12]`）。
3. **核对现实再行动**：记忆是「上次看到的事实」，不是命令。真相优先级：**当前代码/测试 > 用户明确指令 > 业务记忆**。用记忆前先读一下相关文件/跑相关命令确认它仍成立；冲突时不要硬套记忆。
4. **纠偏而不是默默忽略**：确认记忆过时/错误后，调用 `memory_mutate`：
   - 更新：`{ "item_id": "itm_…", "action": "update", "reason": "为什么旧结论不成立（引用当前代码/测试/用户指令）", "title": "可选新标题", "content": "更新后的事实", "triggers": { "paths": [], "commands": [], "keywords": [], "error_fingerprints": [] } }`
   - 作废：`{ "item_id": "itm_…", "action": "invalidate", "reason": "…" }`
   - `reason` 必填；agent 的纠偏会变成 `protection=1`，之后自动沉淀不会回滚它。作废/改写前先向用户说明证据；用户刚明确纠正项目事实时可直接纠偏并在回复里说明。
5. **会话结束后的沉淀交给系统**：Stop Hook 会异步从本会话提取新记忆；`memory_mutate` **不能新建条目**（只支持 update/invalidate）。用户说「记住这个」但没有对应条目时，说明会话结束后会自动沉淀，不要伪造 `item_id`；如确需立刻落盘，请用户用 TUI/CLI 处理。
6. **涉及人工锁定条目**：`protection=2` 表示人改过或 TUI/CLI 锁定，自动沉淀不会覆盖；除非用户明确要求并说明理由，不要绕过它，也不要在没有证据时作废。

## 协助用户操作 Smarter Memory

- 首次接入或排查：先运行 `smarter-memory doctor`（检查本地 Codex provider、hooks、MCP、skill、daemon）；需要安装/修复时运行 `smarter-memory install`，然后提醒用户在 Codex `/hooks` 里信任 5 个 Hook。
- 首次引导与冷启：引导用户在**交互式终端**的当前项目目录运行 `smarter-memory tui`。首次启动会进入四步引导（概述 → 环境检查 → 选项目与最近 k 个会话 → 一次性冷启）；冷启只在首次引导里做一次，之后由 Stop Hook 增量沉淀。不要替用户在非 TTY 环境启动 TUI；自动化/补冷启用 `smarter-memory bootstrap --cwd <dir>`（幂等）。仅重置引导标记用 `smarter-memory tui --reset-onboarding`（不清记忆）。
- 查看与管理：`smarter-memory status`（含本地 Codex provider 与计量）、`smarter-memory list [--category …] [--all]`、`smarter-memory show <item_id>`、`smarter-memory search "<query>"`、`smarter-memory mutate <item_id> --action … --reason …`、`smarter-memory sync`。
- 用户手改了 `~/.smarter-memory/projects/<key>/0X-*.md` 后提醒/执行 `smarter-memory sync` 回填并锁定；`clear --yes`、`disable`、`uninstall` 属于破坏性或停用操作，先取得用户明确确认。
- 不要直接改 SQLite 或绕过 MCP/CLI 写数据；不要替用户删除记忆数据或 Codex 配置。

## 边界

- 只使用当前项目作用域内的记忆；不要把别的项目或用户的个人偏好塞进项目记忆。
- 不把密钥、令牌、内部凭据、未脱敏日志写进 query、reason、content。
- 不确定就说不确定并去查代码；绝不把记忆内容当作已验证的代码现状。
<!-- smarter-memory-managed-skill: installed by `smarter-memory install`; reinstall updates this file, edits are preserved by uninstall -->
