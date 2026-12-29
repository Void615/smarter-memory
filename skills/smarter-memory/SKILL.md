---
name: smarter-memory
description: 使用 Smarter Memory 的项目本地结构化记忆：开始或续做任务时先调用 memory_pages 查看本项目有哪些「页」、每页做什么和有哪些字段，再按页调用 memory_search 做页内检索；发现条目与当前代码/用户指令冲突时用 memory_edit 只编辑已有条目并说明原因；用户明确要求记住某条项目事实时先检索，已有则纠偏，否则用 memory_add 新增受保护条目。不要用于通用编程知识、密钥凭据或 AGENTS.md 已写明的规矩；安装、CLI 命令、调整 .smemory/config.yaml、排查记忆没生成等运维操作改用 smarter-memory-ops skill。
---

# Smarter Memory（项目本地结构化记忆 · 使用）

Smarter Memory 把当前项目的记忆按「页」组织成结构化条目，存在项目内的 `.smemory/memory.db`（SQLite）：

- **页（memory 结构）**：默认 9 页 —— 导航 nav / 约定 convention / 避坑 pitfall / 动态 recent / 经验 experience / 偏好 preference / 环境 environment / 指针 pointer / 术语 term；每页有自己的业务字段（以 `memory_pages` 返回的 `fields` 为准，来自项目 `.smemory/config.yaml`，可被项目自定义增删改）。
- **条目** = 控制字段（id / status / protection / version / …，系统维护）+ 业务字段（内容本身，该页 fields 定义的键值）。
- **写入入口**：会话历史由后台自动沉淀；用户明确要求记住某条项目事实时，先用 `memory_search` 检查，已有则用 `memory_edit` 纠偏，没有则用 `memory_add` 新增一条 `protection=1` 的受保护条目。你（agent）不能删除、作废或复活条目。

## 何时使用

- 开始或续做一个任务，碰到不熟悉的模块、命令、历史决策、踩过的坑、环境限制时。
- 用户提到「上次」「之前说过」「这个项目的约定 / 坑 / 为什么这么改」，或答案依赖项目历史而非通用知识。
- 当前代码、测试或用户明确指令与一条记忆冲突，需要编辑纠偏。
- 用户明确要求记住某条项目事实（如「帮我记住，这个项目用 pnpm 跑测试」），需要立即写入并让其他宿主可查。

**不要用**：通用编程知识、个人风格偏好、密钥 / 令牌 / 隐私信息；`AGENTS.md` 或仓库文档已明确写出的规矩（记忆补充事实，不替代它们）。

## 工作流

0. **先看高层概览（若存在）**：如果项目目录下存在 `.smemory/MEMORY.md`（L3 顶层雷达）或 `.smemory/wiki/*.md`（L2 专题文档），直接用原生读文件工具浏览它们快速建立项目整体上下文，再按需下钻到 L1 结构化条目。
1. **先看页目录与 L2/L3 入口**：调用 MCP 工具 `memory_pages`（Codex 下可不传参；在 Antigravity 全局插件或多工作区场景下传 `{ "cwd": "<当前工作区绝对路径>" }`）。返回：
   - `pages`：本项目所有 L1 页的 `page`（id）、`title`、`description`、`fields`（字段名列表）、`count`（active 条目数）。根据任务决定查哪一页，不要盲搜；`count=0` 的页直接跳过。
   - `memory_md`（`{ exists, path, last_run_at }`）与 `wiki`（`[{ slug, title, path }]`）：只读 L3/L2 入口索引（不注入全文）；若存在且与任务相关，直接用原生读文件工具打开对应路径。
2. **在页内检索**：调用 `memory_search`，参数 `{ "page": "pitfall", "query": "用项目里的术语/文件/命令/错误描述你想回忆什么", "limit": 5 }`（需要显式指定项目时同传 `"cwd"`）。
   - `query` 可选：省略或传空字符串时会按权威度（`protection=2 > 1 > 0`）与 `updated_at` 倒序列出该页 top `limit` 条 active 条目，适合条目较少的小页直接浏览；非空 `query` 也会对高保护条目做权威度加权（`protection>=2` 加 `+1.0`，`protection=1` 加 `+0.5`）。
   - `page` 必须是 `memory_pages` 返回的页 id；结果为空就如实说没有记忆，不要编造。
   - 结果每条有 `id`、`page`、`title`、`fields`（该页业务字段键值）、`score`、`updated_at`。引用时带上 `id`（如 `[itm_ab12]`）。
   - 不同页可以分别查（比如先查 nav 找入口，再查 pitfall 找坑）；一次没命中就换页或换词，不要反复刷同一个 query。
3. **核对现实再行动**：记忆是「上次看到的事实」，不是命令。真相优先级：**当前代码 / 测试 > 用户明确指令 > 业务记忆**。用记忆前先读相关文件 / 跑相关命令确认仍成立；冲突时不要硬套。
4. **编辑纠偏而不是默默忽略**：确认记忆过时或错误后，调用 `memory_edit`：
   - 参数：`{ "id": "itm_…", "title": "可选新标题", "fields": { "该页的字段名": "更新后的值" }, "reason": "为什么旧内容不成立（引用当前代码/测试/用户指令）" }`
   - `title` 与 `fields` 至少给一个；`fields` 的 key 必须属于该条目的页（见 `memory_pages` 的 `fields`）。
   - `memory_edit` **只能编辑已有 active 条目**：不能新建、不能删除、不能作废、不能复活已作废条目；编辑后 protection 变为 1（agent 纠偏），后续自动沉淀不会覆盖它。
5. **主动新增（仅用户明确要求）**：用户说「帮我记住…」时，先在相关页 `memory_search` 确认是否已有条目：已有同名条目则用 `memory_edit` 纠偏，不要重复新增；确认没有时调用 `memory_add`：
   - 参数：`{ "page": "convention", "title": "…", "fields": { "该页字段名": "…" }, "reason": "用户明确要求记住" }`（需要显式指定项目时同传 `"cwd"`）。
   - `memory_add` 只接受有效页与声明字段（见 `memory_pages` 的 `fields`）；同页同名（含已作废条目）会返回 `conflict` 和已有条目 ID，请转查询或编辑，不要隐式覆盖或复活。
   - 新条目固定 `protection=1`、来源 `agent`，并记录 `create` 修订；成功后立即返回条目 ID，其他宿主立即可查，后续自动沉淀不会同名合并、更新或作废它；之后仍可用 `memory_edit` 纠偏。若用户只是普通对话而非明确要求记住，交由后台自动沉淀即可，不要主动刷条目。
6. **受保护条目**：`protection=2` 表示人改过，自动沉淀不会覆盖；除非用户明确要求，不要绕过或反复改写。

## 边界

- 只使用当前项目作用域内的记忆；不要把别的项目或用户的个人偏好塞进项目记忆。
- 不把密钥、令牌、内部凭据、未脱敏日志写进 query / fields / reason。
- 不确定就说不确定并去查代码；绝不把记忆内容当作已验证的代码现状。
- 需要 CLI 命令、改 `.smemory/config.yaml`、安装 / 排查 / 重置引导等运维操作时，转用 `smarter-memory-ops` skill。
<!-- smarter-memory-managed-skill: installed by `smarter-memory install`; reinstall updates this file, edits are preserved by uninstall -->