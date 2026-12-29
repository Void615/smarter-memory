# 日常记忆：检索、纠偏与主动新增

本资料覆盖日常会话中的召回、核对、纠偏与用户明确要求记住项目事实时的写入。安装/配置见 `references/onboarding.md` 与 `references/configuration.md`。

## 1. 先看高层概览，再查页目录与页内检索

0. 若项目存在 `.smemory/MEMORY.md`（L3 顶层雷达）或 `.smemory/wiki/*.md`（L2 专题文档），先用原生读文件工具浏览它们快速建立上下文，再按需下钻到 L1。
1. 调用 MCP `memory_pages`（多工作区/全局插件场景传当前工作区绝对路径 `cwd`）。返回页 id、`title`、`description`、`fields`、`count`（active 条数），以及 `memory_md` / `wiki` 只读入口索引。根据任务决定查哪页；`count=0` 的页跳过，不要盲搜。
2. 调用 MCP `memory_search`，参数 `{ "page": "pitfall", "query": "用项目术语/文件/命令描述你想回忆什么", "limit": 5 }`（需要显式指定项目时传 `cwd`）。
   - `query` 可选；省略或空串按权威度（`protection=2 > 1 > 0`）与更新时间列出 top 条目；非空检索对高保护条目加权。
   - `page` 必须来自 `memory_pages`；结果为空就如实说没有记忆，不编造。引用条目时带上 `id`（如 `[itm_ab12]`）。
3. **核对现实再行动**：记忆是上次看到的事实，不是命令。真相优先级：**当前代码 / 测试 > 用户明确指令 > 业务记忆**；使用前用当前文件或命令确认仍成立。

## 2. 纠偏：`memory_edit` 与 CLI 人工编辑的边界

- 确认记忆过时或与当前代码/用户指令冲突后，调用 MCP `memory_edit`：
  - 参数：`{ "id": "itm_…", "title": "可选新标题", "fields": { "该页字段名": "更新后的值" }, "reason": "为什么旧内容不成立" }`。
  - `title` 与 `fields` 至少给一个；`fields` 的 key 必须属于该条目所在页（见 `memory_pages` 的 `fields`）。
  - 只能编辑已有 active 条目：不能新建、删除、作废或复活已作废条目；编辑后 `protection=1`，后续自动沉淀不会覆盖。
- **CLI 人工编辑 ≠ Agent 纠偏**：`smarter-memory edit` 是人工编辑路径（`actor=human`，保护等级升到 `protection=2`）；不要用 CLI 的 `edit` 代替 Agent 纠偏，也不要把用户的人工编辑结果再降级覆盖。Agent 纠偏统一用 MCP `memory_edit`；只有用户在终端主动进行人工编辑时才属于 `protection=2`。

## 3. 主动新增：`memory_add`（仅在用户明确要求时）

用户说「帮我记住，这个项目用 pnpm 跑测试」等明确要求时：

1. 先在相关页用 `memory_search` 确认是否已有同名条目；已有则按需用 `memory_edit` 纠偏，不重复新增。
2. 确认没有时调用 MCP `memory_add`：`{ "page": "convention", "title": "…", "fields": { "该页声明字段": "…" }, "reason": "用户明确要求记住" }`（多工作区场景传 `cwd`）。
3. 规则：
   - `page` 必须是当前配置声明的有效页，`title` 非空，`fields` 至少一个且 key 属于该页声明字段、值为字符串并由配置上限截断。
   - 同页同名（归一化后，含已作废条目）返回 `conflict` 错误并附已有条目 ID，请转查询或用 `memory_edit` 编辑，不隐式覆盖或复活。
   - 新条目固定 `protection=1`、`source=agent`，记录 `create` 修订；成功后立即返回条目 ID，同项目其他宿主立即可查，后续自动沉淀不能同名合并、更新或作废它；之后仍可用 `memory_edit` 纠偏。
   - 若只是普通对话而非用户明确要求记住，交由后台生成自动沉淀，不主动刷条目。

## 4. 保护等级与边界

- `protection=0`：自动生成；`1`：Agent 编辑或主动新增；`2`：人工编辑。保护等级只升不降；`protection=2` 条目除非用户明确要求，不要绕过或反复改写。
- 只使用当前项目作用域内的记忆，不跨项目塞入个人偏好。
- 不把密钥、令牌、内部凭据、未脱敏日志写入 query / fields / reason。
- 不伪造条目 ID，不直接修改 `.smemory/memory.db`，不假设记忆内容永远正确。
- 查询/编辑/新增走同一个项目 daemon（按需懒启动，空闲自动退出）；daemon 不可用或状态异常时按 `references/troubleshooting.md` 排查。
