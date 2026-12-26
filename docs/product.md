# 产品口径（v0.2）

> 适用版本：**v0.2.1 原型**。本文件是产品口径的唯一来源；README 是入口摘要，其余文档是技术展开，不得与本文冲突。
> 接口细节见 [contracts.md](./contracts.md)，实现见 [architecture.md](./architecture.md)，ADR 见 [decisions.md](./decisions.md)。

## 1. 一句话定位

**给 Codex 的项目级结构化记忆层**：会话结束时把值得留下的项目事实按可配置的「页」结构生成成结构化条目存进项目自己的 SQLite；之后 agent 先看页目录、再在页内检索；agent 或人编辑过的内容永不被自动沉淀回滚。数据、配置、产物都留在项目目录。

## 2. 目标用户与场景

- 用 Codex 在**同一个项目**里长期开发的人（不限是否 git 仓库）。
- 跨会话续做、不想反复交代项目约定/踩过的坑/上次做到哪；希望记忆「看得见、改得动、不会被模型回滚」。
- 不在目标内：团队共享知识库、跨项目记忆市场、云同步、向量检索服务。

## 3. 核心概念（一期口径）

| 概念 | 定义 |
| --- | --- |
| **生成（generate）** | agent 从 session 到**第一级（L1）memory 结果**的过程。L1 保留原始粒度；后续整合（dreaming 等）消费 L1，不在一期范围。 |
| **页（page）** | 一种 memory 结构：`id / title / description / fields / include / exclude / signals / prompt`。由项目内 `.smarter-memory/config.json` 定义，默认 9 页预设。 |
| **条目（item）** | 一页里的一条结构化记忆 = **控制字段**（系统维护：`id, project_key, page, title, status, protection, version, use_count, last_used_at, created_at, updated_at, invalidated_at/reason`）+ **业务字段**（`fields`，内容本身，字段名与说明由页声明）。 |
| **控制字段** | 引擎不变量，不进配置：身份、归属、状态（active/invalidated）、保护级别（0 自动 / 1 agent 纠偏 / 2 人工）、版本、使用计数、时间戳。 |
| **业务字段** | 描述这条记忆内容本身的字段，因页而异（如约定页 `rule/scope/why`）。不做「置信度 / 生效条件 / 过期时间」之类功能预设。 |
| **生成侧配置** | 页、业务字段、收录/排除、信号正则、prompt、长度上限——可以改；引擎不变量（守卫、状态机、溯源）不进配置。 |
| **整合文档形态 memory** | 如 `AGENTS.md` / `CLAUDE.md` 一类的文档形态记忆。**一期不做**：Markdown 不是条目的投影，具体形态与用途后续再定。 |
| **召回** | agent 主动通过 MCP 工具使用记忆：先页目录，再页内检索。一期取消 hook 强制注入。 |
| **反馈** | `memory_edit`：只编辑已有 active 条目；不新增、不直删、不直接作废。 |
| **项目级** | 项目根 = 含 `.smarter-memory/` 的目录（向上查找），否则为 cwd；一个项目一个 daemon、一份配置与数据库。不要求 git，不写 `.gitignore`。 |

## 4. 默认 9 页结构

| 页 | id | 用途 | 业务字段 | 信号（0-LLM 门控，节选） |
| --- | --- | --- | --- | --- |
| 导航 | `nav` | 代码库结构、入口、运行方式 | `area` 模块·`what` 是什么·`entry` 入口·`howto` 怎么构建/验证 | `## Files` / `## Commands` 段存在 |
| 约定 | `convention` | 明说或隐性的规矩、边界、红线 | `rule` 规则·`scope` 范围·`why` 为什么 | 必须/禁止/不要/不得/约定/规范/红线/约束/… |
| 避坑 | `pitfall` | 现象、根因、解法 | `symptom` 现象·`cause` 根因·`fix` 解法·`where` 涉及文件 | FAILED / error / 失败 / 报错 / 踩坑 / … |
| 动态 | `recent` | 近期改动、决策、做到哪、下一步 | `event` 事件·`why` 依据·`status` 状态·`next` 下一步 | 决定/决策/取舍/重构/迁移/切换/改为/待续/TODO/… |
| 经验 | `experience` | 可复用做法 | `scene` 场景·`practice` 做法·`why` 依据·`boundary` 边界 | 经验/做法/套路/复盘/下次/以后/有效/… |
| 偏好 | `preference` | 人/团队的习惯、偏好、雷区 | `who` 对象·`pref` 偏好·`apply` 怎么照做 | 偏好/喜欢/习惯/风格/口味/称呼/… |
| 环境 | `environment` | 本机与工具链事实 | `item` 工具/路径·`fact` 事实·`limit` 限制 | 环境/路径/CLI/凭证/token/代理/端口/安装/版本/npm/… |
| 指针 | `pointer` | 去哪儿看 | `name` 名称·`loc` URL/路径/ID·`when` 何时去 | URL / 文档 / 看板 / 链接 / 入口 / … |
| 术语 | `term` | 术语、缩写、内部系统名 | `term` 术语·`meaning` 含义·`alias` 别称 | 术语/简称/缩写/别名/指的是/含义/… |

每页都有 `description`、`include`（收录）、`exclude`（排除）；全部写在 `.smarter-memory/config.json`，可增删页、改字段、改 prompt。字段与信号的精确值以 `src/memory-config.ts` 的默认预设为准，见 [contracts.md](./contracts.md#configjson)。

## 5. 核心特征（F1–F7）

- **F1 配置驱动结构**：页、字段、规则、prompt 单一来源派生；改配置即改生成与校验，不改引擎。
- **F2 生成只在会话结束**：`Stop` 钩子只入队；后台去抖后按页执行 DAG；daemon 不可达时 spool 兜底并懒启动。
- **F3 召回先目录后页内**：`memory_pages` 让 agent 知道「有哪些页、每页做什么、有哪些字段」；`memory_search` 只搜指定页，0-LLM 词法打分。
- **F4 反馈只编辑**：`memory_edit` 只能改已有 active 条目的 title/fields；不新增、不删除、不直接作废。
- **F5 防回滚**：agent 编辑 `protection=1`、人工 `protection=2` 只升不降；受保护条目不被自动沉淀 update/invalidate；已作废条目不复活；守卫命中记入 trace。
- **F6 可控与可逆**：CLI / TUI 可查看、编辑、清空、停用；`uninstall` 精确还原 Codex 配置与 skill；记忆与配置留在项目目录。
- **F7 全本地**：无云端、无遥测；LLM 通道复用本地 Codex 登录或 Mock。

## 6. 边界与非目标（一期）

- 不写 `AGENTS.md` / `CLAUDE.md`，不修改 `.gitignore`；默认不侵入用户项目（只建 `.smarter-memory/`）。
- 不做 hook 强制注入 / 会话摘要 / 关键词轻推（等上下文结构稳定后再议）。
- 不产出 Markdown 文档形态 memory；不做条目→Markdown 投影与手改回填。
- 不做跨项目共享、团队协作、向量检索、复杂语义路由（页内词法检索 + 人工/agent 选择页）。
- 不做删除条目的工具；条目作废只来自生成侧 reconcile op（并受守卫保护）。
- 不新增「新增条目」类反馈；`memory_edit` 不能改 id / page / 控制字段。
- 不预设通用功能字段（置信度、生效条件、过期时间等）。

## 7. 交互契约（摘要）

- **Codex → 记忆**：MCP 3 工具 `memory_pages` → `memory_search(page, query)` → `memory_edit(id, title?, fields?, reason?)`。
- **记忆 → 自动生成**：唯一入口 Stop 钩子入队；`bootstrap` 用于一次性冷启。
- **人 → 记忆**：CLI `list/show/search/edit/clear` 与 TUI；`edit` 固定 `actor=human`（`protection=2`）。
- **人对自动生成的否决**：当前只能编辑；直接作废入口留待后续（可清空整个项目数据或等待生成侧 invalidate）。

## 8. 术语表

| 术语 | 含义 |
| --- | --- |
| L1 memory | 生成后的第一级结构化条目（SQLite `items`） |
| page / 页 | 一种记忆结构（配置定义） |
| 控制字段 / 业务字段 | 系统维护字段 / 页声明的业务字段（`fields`） |
| protection | 0 自动生成；1 agent 纠偏；2 人工编辑（CLI/TUI） |
| invalidated | 已作废，不再被召回，不可被编辑或复活 |
| catalog / 页目录 | `memory_pages` 返回的页清单（用途、字段、active 条数） |
| deposit | 把 session 生成成 L1 条目的过程（bootstrap 或 Stop 触发的 job） |
| dreaming | 未来对 L1 做整合的层（一期未做） |
| `.smarter-memory/` | 项目内稳定目录：`config.json` / `memory.db` / `runtime/` / `spool/` |

## 9. 表述红线

- 不说「自动注入」「轻推」「hook 摘要」——一期没有注入，召回靠 agent 调工具。
- 不说「Markdown 是记忆真源/视图」——一期只有 SQLite 结构化条目；文档形态 memory 是后续话题。
- 不说「会新增/删除记忆条目」——反馈工具只编辑；作废来自生成侧。
- 不说「跨项目」「团队共享」「云同步」。
- 不把「置信度/生效条件/过期时间」当作已有字段描述。

## 10. 成功标准

- 新项目 `init` → `bootstrap` 后，agent 仅凭 `memory_pages` + `memory_search` 能在正确页找到相关条目。
- 任意 agent / 人工编辑后的条目，在重复沉淀同一会话时保持不变（守卫命中可观测）。
- 配置新增一页后（配置按请求重新加载，daemon 无需重启），新页即可被生成与检索。
