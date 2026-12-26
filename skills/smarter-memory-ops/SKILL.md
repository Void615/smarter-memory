---
name: smarter-memory-ops
description: 运维 Smarter Memory：用 CLI 安装、自检、初始化、冷启、查询、人工编辑、停用与卸载（install / uninstall / doctor / init / bootstrap / status / pages / list / show / search / edit / clear / disable / enable / daemon / tui），编辑 <project>/.smarter-memory/config.json 调整页结构、业务字段、收录规则、signals、limits 与提示词，排查「记忆没生成 / 召回为空 / 配置不生效 / MCP 工具没加载」等问题。用户问怎么开启、怎么看或改记忆、怎么调整优化记忆结构、为什么没沉淀时使用；日常会话中召回与纠偏编辑记忆内容用 smarter-memory skill，不要用本 skill。
---

# Smarter Memory（运维 · CLI / 配置 / 排障）

Smarter Memory 的数据都在项目内 `<project>/.smarter-memory/`：`config.json`（页与字段结构）、`memory.db`（SQLite 条目）、`runtime/`（`daemon.pid`、`daemon.log`、`spool/`）。全局 `~/.smarter-memory/` 只放安装清单 `install-manifest.json`、`disabled` 标志与 skill 备份；Codex 侧改的是 `~/.codex/hooks.json`（仅 Stop）与 `~/.codex/config.toml` 的 MCP 托管块；两个 skill 写到 `~/.agents/skills/{smarter-memory,smarter-memory-ops}/SKILL.md`。所有命令都支持 `--cwd DIR` 指定项目目录，查询类命令支持 `--json`；项目根从 cwd 向上找 `.smarter-memory/` 锚定，不要求 git 仓库。

## 何时使用

- 用户问 Smarter Memory 怎么开启 / 关闭、怎么看或改记忆、为什么没生效、怎么调整页结构或字段。
- 需要安装、自检、冷启、重置引导、清空、停用、卸载、看 daemon 日志或升级后重装。
- 需要修改或优化 `.smarter-memory/config.json`（增删页、改字段、调 signals / include / exclude / limits / prompts）。

**不要用**：普通任务里查记忆、纠偏编辑条目（那是 `smarter-memory` skill 的 `memory_pages / memory_search / memory_edit`，内容编辑别用 CLI 代劳）。

## 1. 安装与体检

```
smarter-memory install [--codex-home DIR] [--dry-run]   # 幂等：Stop hook + MCP 块 + 两个 skill；manifest 记录首次快照
smarter-memory uninstall [--codex-home DIR]             # 精确还原 Codex 配置与 skill（按 manifest），项目记忆保留
smarter-memory doctor [--json]                          # 体检；有 FAIL 时退出码 1
```

- `install` 后提醒用户：打开 Codex 执行 `/hooks` 信任一次新的 Stop hook（否则不会自动沉淀）；MCP 工具加载可在 `/mcp` 确认。
- `install` 是增量的：用户自己的 hooks / config 内容原样保留；预先存在的同名非托管 skill 会被备份进 manifest，`uninstall` 时还原；用户改过的已装 skill 卸载时不删。
- `doctor` 检查项：`node_version`、`node_sqlite`、`codex_binary`、`codex_login`、`codex_provider`、`data_home`、`memory_config`（页数/来源/是否 invalid_fallback）、`memory_dir`、`hooks`、`mcp`、`skill`（两个 skill 是否都存在）、`daemon`、`llm_mode`。WARN 通常不阻塞，FAIL 要先处理。
- 停用 / 启用：`smarter-memory disable` 写 `~/.smarter-memory/disabled` 并停 daemon，hook 仍装着但静默退出；`smarter-memory enable` 恢复。
- 升级或重装包后：`smarter-memory daemon stop` 让旧进程退出，下次请求会用新版本懒启动。

## 2. 首次引导与冷启

```
smarter-memory tui [--cwd DIR] [--reset-onboarding]     # 四步引导（欢迎 → 环境检查 i 修复 → 选项目与 k → 一次性冷启）；主界面左树四入口：记忆 / 生成记录 / 状态 / 运维
smarter-memory bootstrap [--k N] [--cwd DIR]            # 非 TTY 的幂等冷启入口（默认 k=5，已沉淀会话跳过）
```

- 冷启只属于首次引导：把最近 k 个历史会话批量沉淀一次；之后每次 Codex 会话结束由 Stop hook 入队增量沉淀。
- `tui --reset-onboarding` 只重置引导标记，不清记忆；要在 TUI 运维页或 CLI 真正重跑冷启时用 `bootstrap` 或重新走引导。
- 离线演练或无私网模型时可用 `SMARTER_MEMORY_LLM=mock`（确定性 mock runner，不调 Codex）。

## 3. 查询、人工编辑与清理 CLI

```
smarter-memory status [--json]                         # daemon 状态、每页计数、计量、config 来源
smarter-memory pages [--json]                          # 页目录：id / 标题 / 用途 / 业务字段 / active 条数
smarter-memory list [--page ID] [--all] [--json]       # 列条目；--all 含已作废
smarter-memory show <item_id> [--json]                 # 条目 + 页字段定义 + revisions 全量修订
smarter-memory search <page> "<query>" [--limit N] [--json]   # 页内检索（与 MCP memory_search 同实现）
smarter-memory edit <item_id> [--title T] [--fields '{"字段":"值"}'] [--reason R] [--json]   # 人工编辑，protection=2
smarter-memory clear --yes                             # 清空当前项目记忆（必须 --yes）
```

- 查询与编辑走同一个项目 daemon（每个项目根一个，空闲 60s 自动退出，首次访问懒启动）。
- CLI `edit` 是**人工编辑**（`actor=human`，保护等级升到 2，后续自动沉淀不会覆盖）；MCP `memory_edit` 是 agent 纠偏（protection=1）。两者都只能改已有 active 条目，不能新建 / 删除 / 作废 / 复活；作废只来自生成侧 reconcile。
- `show` 的 revisions 用来看某条记忆是谁、何时、因何改的（`create / merge / update / invalidate / agent_edit / human_edit`）。

## 4. 调整配置 `.smarter-memory/config.json`

`smarter-memory init` 会把默认 9 页预设写到 `<project>/.smarter-memory/config.json`（已存在不覆盖）。配置是 JSON，字段如下：

| 位置 | 作用 | 说明 / 约束 |
|---|---|---|
| `pages[].id` | 页标识（= 条目的 `page`，也是 `memory_search.page` 入参） | 字母开头，仅字母数字 `_` `-`；重复 id 丢弃 |
| `pages[].title` / `description` | 名字与用途说明 | `description` 会出现在 `memory_pages` 页目录和提取 prompt 里，写清「什么时候该查这页」 |
| `pages[].fields[]` | 该页**业务字段**（内容本身的键） | 每项 `{name, description?}`，name 字母开头、仅字母数字下划线；空数组或非法字段名会让该页被判非法丢弃；条目里的字段键必须在这里声明 |
| `pages[].include` / `exclude` | 收录 / 不收录边界（自然语言） | 渲染进提取 prompt 的 `{{include}}` / `{{exclude}}` |
| `pages[].signals[]` | 0-LLM 页门控的正则数组（JS `RegExp(..., 'i')`） | Stage1 事实包整段匹配（支持 `\n` 多行锚点）；全不命中 → 该页不调 LLM；**不写或全非法 → 该页恒运行** |
| `pages[].prompt` | 页级提取提示词覆盖 | 优先级：页级 `prompt` > 全局 `prompts.extract` > 内置默认模板 |
| `limits.title_max` / `limits.field_max` | 标题 / 单字段长度上限 | 默认 60 / 400；范围 8–200 / 20–4000；写入时截断 |
| `prompts.extract` / `prompts.reconcile` | 全局提取 / 冲突消解模板 | 可用占位符：`{{page}} {{title}} {{description}} {{include}} {{exclude}} {{fields}} {{existing}} {{fact_pack}} {{title_max}} {{field_max}}`，reconcile 另有 `{{ops}}`；事实包标记被自动追加，`PAGE:` 头由系统加 |

生效与回退规则：
- daemon 每次请求重新读取 config，**改完即对后续请求与下一轮沉淀生效**，无需重启；但 `memory_pages` 的页目录变化要等下一轮请求才看得到。
- 文件不存在 → 用内置默认 9 页预设（`config_source=default`）；JSON 非法或没有可用页 → 回退默认预设并标 `invalid_fallback`，`doctor` 的 `memory_config` 会告警，**此时你的修改等于没生效**。
- 合法但个别页非法（无字段 / id 非法 / 重复）只丢那一页；字段名非法会被静默丢弃——改完务必 `smarter-memory pages` 复核页与字段清单。

### 优化手册（改结构时怎么想）

- **先看数据再加页**：用 `status` / `pages` 看现有每页条数与生成效果；页太少会混，页太多会让每轮生成多调几次 LLM。默认 9 页先跑一段，缺什么加什么（例如团队常有的 `decision`、`glossary`），不要一上来堆十几个页。
- **业务字段只放内容本身的键**：3–4 个为宜，名字直白（`symptom/cause/fix` 这类），`description` 写清该字段填什么、哪些可空；不要把置信度、生效条件之类的控制语义写成业务字段（控制字段由引擎维护）。
- **signals 宁准勿宽**：匹配对象是 Stage1 压缩后的会话事实包（一行行文本 + 代码块摘要），所以用领域名词、报错模式、路径关键词，别用「必须 / 应该」这类口水词，否则页页都命中、每页都花钱。改完 `status` 看下一轮 `pages`/metrics 与 `show` 条目质量，必要时跑 `SMARTER_MEMORY_LLM=mock` 的 `bootstrap --k 1` 做离线验证（mock runner 按页路由，自定义页回退 Assistant Notes 抽取）。
- **include / exclude 写边界与反例**：写「该收什么」也写「不该收什么（如大段源码、AGENTS.md 已有的规矩、一次性口头要求）」，能显著减少噪声条目。
- **改 prompts 时保留占位符**：自定义模板里至少保留 `{{fields}}`、`{{existing}}`、`{{fact_pack}}`（事实包没放会由系统追加）；模型必须能感知字段名约束，否则字段键会被丢弃导致空条目。
- **limits 别压太狠**：字段截断会丢关键信息，默认 60 / 400 一般够用，只在确实需要更长内容时调大。
- **改完的验证三连**：`smarter-memory pages`（页与字段是否符合预期）→ `smarter-memory doctor`（`memory_config` 是否 PASS、来源是否 `project`）→ 跑一轮会话或 `bootstrap` 后看 `smarter-memory status` 与 `smarter-memory show <id>`（是否新增了该页条目、字段内容对不对）。

## 5. 排障

| 现象 | 先查什么 | 常见原因与处理 |
|---|---|---|
| 会话结束没生成记忆 | `doctor` 的 `hooks` / `disabled` 标志；看 `runtime/spool/` 有没有积压、`runtime/daemon.log` 尾部 | Stop hook 未被 Codex 信任（提醒用户 `/hooks`）；`disable` 状态；daemon 启动失败或 Codex provider 不可用；hook 预算超时会把 session 写入 spool 由 daemon 异步补跑 |
| 召回总是空 | `smarter-memory pages` 看各页 `active` 计数；`memory_search` 的 `page` 是否存在 | 新项目尚未冷启（跑 `tui` 引导或 `bootstrap`）；页选错；查词与该页字段/标题措辞差异太大（换词、换页，或 `list --page` 直接看） |
| 改了 config 没变化 | `doctor` 的 `memory_config` 详情与 `status` 的 `Config:` 行 | `invalid_fallback`（改坏了 JSON / 所有页非法）；改错项目根（`.smarter-memory/` 在上级目录）；改完未等下一轮请求 |
| Codex 里看不到 `memory_*` 工具 | `doctor` 的 `mcp`；Codex `/mcp` 列表 | 未执行 `install` 或 `config.toml` 托管块被破坏；重跑 `install` 并重启 Codex |
| 升级后行为还是旧的 | `smarter-memory daemon status` | 旧 daemon 进程还在，`daemon stop` 后重新触发 |
| 体检 FAIL | `doctor --json` 逐项看 | `node_sqlite` 需 Node ≥22.5；`codex_login` / `codex_provider` 需先配置 Codex 本地 provider（或改用 `SMARTER_MEMORY_LLM=mock` 演练） |

## 6. 环境变量（按需）

`SMARTER_MEMORY_HOME`（默认 `~/.smarter-memory`）、`SMARTER_MEMORY_AGENTS_HOME`（默认 `~/.agents`，skill 安装根）、`SMARTER_MEMORY_CODEX_HOME` / `CODEX_HOME`、`SMARTER_MEMORY_CODEX_BIN`、`SMARTER_MEMORY_LLM=mock|codex|auto`、`SMARTER_MEMORY_K`（默认冷启会话数 5）、`SMARTER_MEMORY_SEARCH_LIMIT`（默认 5）、`SMARTER_MEMORY_IDLE_TIMEOUT_MS`（默认 60000）、`SMARTER_MEMORY_SOCKET`、`SMARTER_MEMORY_DEBUG=1`。

## 7. 安全边界（必须遵守）

- `clear --yes`、`uninstall`、`disable`、删除 `.smarter-memory/` 都是破坏性或停用操作：先向用户说明影响并取得明确确认再执行。
- 不要直接改 `memory.db`（SQLite）或绕过 CLI / MCP 写数据；不要替用户删除 Codex 配置或项目数据目录。
- 不把密钥、令牌、凭据写进配置里的 prompt / signals；也不要在终端输出完整凭证。
- 只操作当前项目的 `.smarter-memory/`，不跨项目读写。
<!-- smarter-memory-managed-skill: installed by `smarter-memory install`; reinstall updates this file, edits are preserved by uninstall -->