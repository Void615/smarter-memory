# Changelog

本文件记录 Smarter Memory 所有值得注意的变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added
- `npm run lint` 使用 Oxlint 检查 `src/`、`test/`、`scripts/` 和 `eval/`，并由 Ubuntu CI 执行。首次接入以警告报告正确性问题，Oxlint 固定在兼容 Node.js 22.5 的 1.16.0。

### Changed
- **终端引导视觉与文案刷新**：新增零依赖 `src/terminal-style.ts`（16 色 SGR、CJK 显示宽度、列对齐、路径 `~` 缩短）；来源与授权合并为一屏表格（来源默认全选已检测宿主，编号切换、`p` 按项目调整、`v` 查看会话；授权 Enter 接受全部、编号切换、`e` 按宿主设置、`?` 查看写入位置与关闭影响）；确认页保留摘要并按 `v` 展开完整文件清单；执行结果按配置/整理/工具/宿主操作/检索分组，信任与重载步骤中文化且只出现一次；日常概览状态中文化并移除内部枚举/字段名；颜色仅在真实 TTY 且未设置 `NO_COLOR`、`TERM != dumb` 时启用，非 TTY/脚本输出保持纯文本。`setup` 机器接口、计划与执行语义不变。

## [0.1.0-alpha.3] - 2026-12-29

**升级提示**　请用 `npm install -g smarter-memory@alpha` 安装，在项目目录运行 `smarter-memory setup`。旧版 `config.json` 需要迁移为 `config.yaml`。数据库升级到 v3 时会保留旧修订，按宿主和项目重新记录会话进度。若不希望重新处理历史会话，接入时请选择「跳过历史」。

### Added
- **统一接入与会话生成的完整交付（T01–T14）**：裸命令 `smarter-memory` 首次七阶段行式引导与再次运行一屏状态、`setup options|inspect|check|plan|trial|apply --json` 共享机器接口、单次试用、直接 OpenAI Compatible API、来源限定进度与修订、模块级授权与可选 Git 忽略、`memory_add` 主动记忆；新增联合验收覆盖双宿主同落点与同 ID、5+3 预览、试用、跨宿主纠偏、跳过旧历史、关闭来源、自动/手动新项目与卸载还原；`npm test` 192/192（29 个单测文件 176 项 + E2E 16 步）。
- **单一 Agent Skill 与仓库安装入口**：合并为单入口 `skills/smarter-memory/SKILL.md`（分流至 `references/onboarding.md`、`configuration.md`、`memory.md`、`troubleshooting.md`）并移除旧 `smarter-memory-ops` 源目录；Skill 通过 `smarter-memory setup options/inspect/check/plan/trial/apply --json` 与终端共用模型、来源、计划、确认与取消语义，委托授权后才应用变更；三宿主安装完整嵌套资料，manifest 逐文件记录且保留独立安装与用户修改的文件；README 提供 Skill 目录链接与可复制安装委托语。
- **主动记忆 `memory_add`**：新增第四个 MCP 工具与 daemon RPC `memory_add({page, title, fields, reason?, cwd?})`，按目标页校验标题与声明字段并复用 `limits` 与 `create` 修订；新条目固定 `protection=1`、`source=agent`，其他宿主可立即查询，自动沉淀不能同名合并、更新或作废；同页同名（含已作废）返回 `conflict` 与已有 ID，不隐式覆盖或复活。
- **Claude Code 适配器（`src/adapters/claude.ts`）**：安装为 skills-directory plugin 目录 `~/.claude/skills/smarter-memory/`（`.claude-plugin/plugin.json`、`hooks/hooks.json`（静默 `SessionStart`）、`.mcp.json`、带 `references/` 的单一 Skill），自动加载、删目录即卸载；另向 `~/.claude/CLAUDE.md` 写入可逆浅召回托管块；`uninstall` 按 manifest 哈希只删未修改文件。
- **Claude Code transcript 与会话发现**：独立 `parseClaudeTranscript` 解析 Anthropic `message.content`（`text`/`tool_use`/`tool_result`）并跳过 `attachment`/`queue-operation`/`system` 等噪声、`isSidechain` 与 `isMeta`；会话扫描 `<claudeHome>/projects/*/*.jsonl`，按记录内 `cwd` 归项目，跳过 `subagents/`。
- **`ClaudeRunner`（`claude -p`）**：`--output-format json --json-schema ... --no-session-persistence --strict-mcp-config --disable-slash-commands`，prompt 经 stdin；不使用 `--bare` 以保留 OAuth/keychain 认证；子进程剥离 `CLAUDECODE` 等嵌套标记并设 `SMARTER_MEMORY_INTERNAL=1`。`SMARTER_MEMORY_LLM` 新增 `claude`，`auto` 顺序为 `codex → agy → claude`。
- **CLI / 环境变量**：`--target codex|antigravity|claude|all|auto`、`--claude-home DIR`、`SMARTER_MEMORY_CLAUDE_HOME` / `_BIN` / `_MODEL` / `_TIMEOUT_MS`；`doctor` 新增 `claude_binary` / `claude_plugin` / `claude_md`。
- **测试**：新增 `test/unit-claude.test.ts`（7 项：install/uninstall/status/doctor、三宿主共存、CLI dry-run、hook 契约、transcript 解析、会话发现、`ClaudeRunner`）；`npm test` 192/192。

### Changed
- **统一接入验收修复（多项目落点、当前选择与按宿主模块）**：`setup plan/apply` 不再按启动目录筛选来源，按宿主发现的项目与物理落点分组；同目录多宿主共享一次项目配置与 Git 忽略，不同落点隔离进度、生成、启用边界、验证与重试，`SetupPlan.targets` / `SetupVerification.targets` 暴露逐落点结果，`apply` 只执行确认计划且不扩张纳入未授权/新发现项目（无来源项目时仍以启动目录配置无会话新项目）。手动新项目策略下当前已选项目通过 `overrides[sourceKey]="on"` 显式保留，`autoEnable` 只作用于以后新发现项目；终端自动固定并尊重关闭/旧设置，Skill 文档写明同一传参。终端授权支持多宿主保留差异或按宿主分别设置；确认页按落点展示项目、会话数、写入位置与变更且文件清单不重复；开头文案改为直接功能与影响说明，CLI 帮助标题覆盖三宿主，Skill 安装说明指向 `npm install -g smarter-memory@alpha`。
- **项目配置改为 `.smemory/config.yaml`（breaking）**：`pages` / `fields` 使用 map，支持 `dream.l3.sections`（含唯一 `kind: wiki_index`）与 `dream.l2.guidance`；引入 `yaml` 运行时依赖。`resolveMemoryConfig` 严格校验——warning（未知 key、越界夹取、非法正则）不阻止生成，error（YAML/重复 key/类型/非法页字段/非法 sections）阻止生成并让 `doctor` FAIL；旧 `config.json` 不再读取，仅存在旧文件时拒绝加载与创建。
- **提示词收敛为源码文本模板**：默认模板移至 `src/llm/prompts/{system,extract,batch,reconcile}.md` 与 `src/dream/prompts/{system,user}.md`，构建时复制到 `dist`；移除 `config.prompts` 与 `pages[].prompt` 覆盖；所有信号命中页统一按 1 页 solo / ≥2 页 batch 路由。
- **Dream 结构单一来源**：L3 章节标题与 L2 规则由 resolved 配置同时驱动 prompt、guard 与 mock；guard 的 wiki 索引标题跟随 `kind: wiki_index` 章节，不再硬编码。
- **MockRunner 去 prompt 解析**：`LLMRequest` 新增结构化 `context`，mock 输出完全由 context 驱动（真实 runner 忽略该字段），不再解析 prompt 文本或依赖章节措辞。

### Removed
- 移除 `PageDef.prompt`、`MemoryConfig.prompts`（`extract` / `reconcile` 覆盖）与旧 `config.json` 读取路径；移除旧 `skills/smarter-memory-ops/` 源目录（内容合并进 `skills/smarter-memory/references/`）。
- **下线旧全屏 TUI（breaking）**：删除 `src/tui/`、`test/unit-tui.test.ts`、`docs/tui.md`、`smarter-memory tui` 子命令、`onboarding_status/plan/complete/reset` RPC、`StatusResult.onboarding`，并在打开数据库时清理旧 `meta.onboarding_*` 标记；保留 `recent_jobs` 与通用生成能力，旧 TUI 中的业务场景迁移至 CLI / `setup` / RPC 联合验收。同步 `scripts/demo.sh`、`eval/`、包说明与文档索引。

## [0.1.0-alpha.2] - 2026-12-26

### Added
- **多宿主适配器层（`src/adapters/`）与 Antigravity 支持**：引入 `HarnessAdapter` 抽象（`codex` / `antigravity`），Antigravity 以原生 Plugin（`~/.gemini/config/plugins/smarter-memory/`，内含 `plugin.json`、扁平 `Stop` `hooks.json`、`mcp_config.json`、`rules/AGENTS.md` 与双 skill）安装；支持解析 Antigravity `transcript.jsonl`、只读查询 `conversation_summaries.db` 发现历史会话、以及 `AgyRunner`（`SMARTER_MEMORY_LLM=agy|auto`）。
- **同源浅召回引导（`src/recall-instructions.ts`）**：注入 MCP `initialize.instructions`、Codex `~/.codex/AGENTS.md` 可逆托管块（支持 `--no-agents-md`）与 Antigravity `rules/AGENTS.md`。
- **CLI 多宿主选项**：`install` / `uninstall` / `doctor` 支持 `--target codex|antigravity|all|auto`、`--gemini-home DIR`、`--no-agents-md`。

### Changed
- **项目数据目录改名为 `<project>/.smemory/`**：避免与全局 `~/.smarter-memory/` 同名撞车；`findProjectRoot` 同时跳过全局 `SMARTER_MEMORY_HOME`。
- **`smarter-memory-ops` 技能升级**：新增从零到环境 Ready 的闭环 SOP（支持 npm 包安装与 `git clone` 本地构建双路径，涵盖 Codex 与 Antigravity）。

### Fixed
- `readSessionMeta` 改为 16KB 分块流式读取前 8 行（上限 4MB），修复真实 Codex `session_meta` >16KB 被截断导致冷启扫出 0 会话的问题。
- 修复 `bootstrap --session` 参数未在 daemon `handleBootstrap` 生效的问题。
- 修复 `codex-config.ts` 未识别 `experimental_bearer_token`（现脱敏显示为 `auth=bearer-token`）与 `doctor.ts` `probeDaemon === false` 死分支。

## [0.2.2] - 2026-12-26

### Changed
- **TUI 重做（左导航树 + 右内容，单一键位模型）**：去掉 5 个平级 tab 与满屏字符画边框，改为「左树 + 右内容」双栏（`src/tui/{types,selectors,render,app,index}.ts` 重写）。
  - 四个入口：**记忆**（页头 = 全部跨页总览，下挂 9 页目录与 active 计数，`←→` 折叠）、**生成记录**（最近 job 列表 + 逐页 trace / 守卫命中）、**状态**（daemon / 本地 Codex provider / doctor 自检 / 计量）、**运维**（保留 `init_config / install / reonboard / clear(输入 yes) / toggle_disable`）。
  - 统一键位：`↑↓` 移动、`Enter` 进入/执行、`Esc` 逐层返回、`Tab` 切焦点、`?` 帮助、`r` 刷新、`q` 退出；列表 `a` 含已作废；详情 `e` 行内编辑（`↑↓` 选行 / `Enter` 改本行 / `Ctrl+S` 保存 / `Esc` 取消）；`/` 检索（具体页 = 页内 `memory_search`，全部 = 逐页 `memory_search` 合并按 score 排序标「跨页汇总」）。
  - 视觉：反色选中 + 语义色 + `▸/·` 焦点标记，`--no-color`/`NO_COLOR` 纯文本降级；中文对齐走 `text.ts`，`wrapText` 对 ASCII 片段（路径 / URL / provider 字段）优先在空格折行。
  - 引导四步保留、改一屏一步 + 步骤条（`●` 当前），`project` 步改目录复用单行输入，安装 toast 显示 `skill 2/2`。
  - `selectors` 新增 `buildNavRows` / `navIndexFor`（导航选中由 `(section, pageFilter)` 派生，不另存状态）。
- **daemon RPC 新增 `recent_jobs {limit?}` → `{project, jobs:[{id,kind,session_id,status,created_at,finished_at,error,result}]}`**（`Store.listRecentJobs`，`result` 为 `jobs.payload.result` 解析，未完成 / 失败为 null），供 TUI「生成记录」。
- **文档**：`docs/tui.md` 重写；README / architecture §10 / contracts（`recent_jobs` + tui 命令）/ decisions 追加 D22 / product / maintenance 同步到 v0.2.2。
- **测试**：`test/unit-tui.test.ts` 重写为 5 项（文本、选择器与导航树、引导渲染、主界面全部视图渲染含行内编辑与跨页检索、键位状态机）；`test/e2e.test.ts` 01/14 恢复双 skill 断言、05 新增 `recent_jobs` 断言；`npm test` 44/44（9 单测 29 项 + E2E 15 步）。

## [0.2.1] - 2026-12-26

### Changed
- **Agent Skill 拆为两个**：`skills/smarter-memory/SKILL.md` 只讲使用（`memory_pages → memory_search → 核对现实 → memory_edit`、protection 语义、边界，并指向运维 skill）；新增 `skills/smarter-memory-ops/SKILL.md` 讲运维（CLI 全命令、`.smarter-memory/config.json` 字段作用 / 生效与回退规则 / 优化手册、排障表、环境变量、破坏性操作边界）。`install` 同时写入 `~/.agents/skills/{smarter-memory,smarter-memory-ops}/SKILL.md`。
- **安装器多 skill 支持**：manifest 新增 `skills[]`（逐 skill 记录 `path/existed/beforeContent/installedHash`，旧单 skill 字段保留为主 skill 镜像）；`uninstall` 逐 skill 删除或还原，用户改过的保留；旧版单 skill manifest 在 install/uninstall 时兼容迁移。`InstallResult` / `UninstallResult` / `installStatus` 新增 `skills[]`，CLI 与 TUI toast 展示两个 skill。
- **doctor `skill` 检查**：要求两个 skill 都已安装（`Codex skills installed at …`），缺任一个则 WARN 并列出缺失路径。
- **测试**：`unit-skill.test.ts` 重写为 4 项（双 skill 安装/还原、预置用户 skill 备份、dry-run 与编辑保留、旧 manifest 迁移），`unit-installer.test.ts` 与 e2e 01/14 同步断言；`npm test` 42/42。

## [0.2.0] - 2026-12-26

口径重构：从「四类固定记忆 + 5 事件注入 + Markdown 投影」改为「配置驱动的 9 页结构化条目 + 仅 Stop 生成 + 页目录→页内检索 + 只编辑反馈」。下文「移除」项均已在代码 / 测试 / 文档中同步删除。

### Added
- **配置驱动的记忆结构（`.smarter-memory/config.json`）**：`PageDef`（`id/title/description/fields/include/exclude/signals/prompt`）与 `MemoryConfig`（`limits/prompts/pages`）；默认 9 页预设 `nav / convention / pitfall / recent / experience / preference / environment / pointer / term`，每页有独立业务字段、收录/排除边界与 0-LLM 信号正则；`loadMemoryConfig` 支持项目配置、缺省内置预设与非法回退（`project | default | invalid_fallback`）；`normalizeMemoryConfig` 丢弃非法页与非法字段名。
- **条目模型 = 控制字段 + 业务字段**：`items(id, project_key, page, title, fields JSON, status, protection, version, use_count, last_used_at, created_at, updated_at, invalidated_at/reason)`；`revisions` 全量留痕（`action` 如 `create/merge/update/invalidate/agent_edit/human_edit`、`source`、`session_id`、前后快照）；schema 升级到 v2，旧表改名为 `legacy_v1_*` 保留后建新表。
- **项目内稳定目录 `<project>/.smarter-memory/`**：`config.json`、`memory.db`、`runtime/`（pid/log/socket 引用）、`spool/`；`findProjectRoot` 从 cwd 向上找 `.smarter-memory/` 锚定项目根（不要求 git 仓库，不写 `.gitignore`）；项目键 `p_<sha1(root)[:10]>`；每个项目根一个 daemon，socket 派生自 projectDir（`os.tmpdir()/sm-<sha1(projectDir)[:12]>.sock`，可用 `SMARTER_MEMORY_SOCKET` 覆盖）。
- **召回/反馈工具（`src/recall.ts`）**：`listPageCatalog`（页目录：用途/字段/active 条数）、`searchPage`（必须指定页，0-LLM 词法打分，active-only，命中即 `markItemUsed`）、`editItem`（只编辑已有 active 条目；字段名必须在该页声明；长度受 limits 约束；protection 升为 agent=1 / human=2）；`RecallError` 错误码 `unknown_page/not_found/invalidated/empty_edit/unknown_field/bad_field`。
- **MCP 工具收敛为 3 个**：`memory_pages`（无参）、`memory_search{page,query,limit?}`、`memory_edit{id,title?,fields?,reason?}`；schema `additionalProperties: false`。
- **CLI 重写**：`init / pages / bootstrap / status / list [--page] [--all] / show / search <page> <query> / edit <item_id> --fields --title --reason / clear / disable / enable / daemon / tui / doctor / install / uninstall / version / help`。
- **逐页生成 DAG（`src/deposit/stage2.ts`）**：输出 schema、字段校验、prompt（`{{page}}/{{title}}/{{description}}/{{include}}/{{exclude}}/{{fields}}/{{existing}}/{{fact_pack}}/{{title_max}}/{{field_max}}`）全部从页定义派生；`extract`（prompt 首行 `PAGE: <id>`）→ 条件 `reconcile`（出现非 create op、同批重名、或与现有 active 标题冲突）→ `applyOps` 守卫（`blocked_protected` / `blocked_resurrect` / `missing_item` / 同名无保护 create 降级 merge）。
- **按页可配置的 0-LLM 门控**：`detectPageSignals` 用每页 `signals` 正则匹配 Stage1 fact pack（支持多行锚点如 `## Files\n- `）；无匹配则跳过该页、0 次 LLM；无 `signals` 的页恒运行。
- **Stop-only 钩子**：`shell/hook.ts` 只处理 `Stop`，payload `{event,session_id,cwd,transcript_path,received_at}`，不输出 stdout；daemon 不可达时写 `spool/` 并懒启动 daemon；其它事件名静默忽略。
- **daemon RPC**：`pages / memory_search（必填 page）/ memory_edit / list_items（page/all）/ show_item（含 page 字段定义 + latest_source + revisions）/ clear_project`；`status` 返回 `project`（含 `counts` 按页、`active`、`invalidated`）、`catalog`、`config_source`、`totals`、`metrics`、`llm`、`onboarding`；`metrics` 表保留 `hooks/hook_hits/searches/deposits/deposit_skipped/job_errors/mutations`（`markdown_human_edits` 固定 0 兼容 eval）。
- **doctor 新增检查**：`memory_config`（页数/来源/非法回退）、`memory_dir`（项目目录可写）；`hooks` 详情显示事件列表（`1 events (Stop)`）。
- **TUI 重写**：页目录概览、按页筛选的条目列表、多字段编辑向导（title → 逐字段 → reason，`actor=human`）、选页后检索、`show` 详情含修订；维护页 `init_config / install / reonboard / clear / toggle_disable`。
- **测试**：新增 `test/unit-recall.test.ts`（配置加载/信号门控/页目录/页内检索/编辑守卫/merge/无效化/v1→v2 迁移）；重写 `test/e2e.test.ts` 15 步覆盖新口径（Stop-only 安装与 spool、init、bootstrap 9 页 trace、页目录→页内检索→编辑、防回滚 protected/invalidated、项目配置新增 `decision` 页并驱动结构、CLI 人工编辑、disable/enable、metrics、doctor、uninstall、idle 退出）；`build:test` 构建前清理 `dist-test/`；`npm test` 41/41、`npm run eval:test` 35/35（34 pass + 1 skip）、`npm run eval:smoke` 13/13。

### Changed
- **召回路径**：从「5 个 0-LLM Hook 注入摘要/轻推 + `memory_search` 三段深查（分类路由→定位→Judge 精排）」改为「无注入；agent 先 `memory_pages` 看页目录，再 `memory_search` 页内词法检索」；删除 `src/consume/`、`UserPromptSubmit/PreToolUse/PostToolUse/SessionStart` 注入与 session digest / hint 打分 / judge rerank。
- **反馈路径**：`memory_mutate`（update/invalidate/create）替换为 `memory_edit`：只编辑、不新增、不直删、不直接作废；作废只来自生成侧 reconcile op（`invalidate`）并受守卫保护。
- **安装器**：`HOOK_EVENTS = ['Stop']`；`uninstall` 只移除 1 个受管 hook；MCP 托管块与 skill 安装/还原逻辑不变。
- **Skill**：`skills/smarter-memory/SKILL.md` 重写为新工具与新口径（先页目录再页内检索；编辑前核对代码/用户指令；不伪造条目）。
- **安装脚本** `scripts/demo.sh` 重写为 8 步新链路；`eval/test/e2e.test.mjs` hooks 断言改为仅 `Stop`。
- `package.json`：版本 `0.2.0`，description 更新；`build:test` 先清 `dist-test/`。

### Removed
- Markdown 记忆视图与手改回填：`src/markdown.ts`、`src/consume/`、`sync/sync_markdown` RPC、`md_files`/`pushes` 表、`projects/<key>/0x-*.md` 产物、`SMARTER_MEMORY_HOME` 下的 `memory.db`（数据库迁入项目内）。
- `unit-consume.test.ts`、`unit-markdown.test.ts` 及对应旧口径 e2e 步骤；`test/helpers.ts` 中 fake Codex 状态 fixture。
- 文档中「5 事件注入 / 三段深查 / Markdown 真源视图 / 四类固定记忆」口径（已同步为新口径）。

## 历史开发记录（未单独发布）

### Changed

- **自动沉淀触发点从 `Stop` 切换为 `SessionStart` 惰性捞取 + 多层成本控制**：
  - `src/adapters/{codex,antigravity}.ts`、`src/shell/hook.ts`、`src/daemon/server.ts`：Codex 与 Antigravity 改为仅注册 `SessionStart` Hook（零注入、无防抖定时器；Codex 重装自动迁移清理旧 `Stop` 条目；旧 `Stop` 事件静默忽略），新会话启动时异步入队去重 `catchup` 任务，扫描本项目最近未沉淀历史会话并排除当前 `session_id`。
  - `src/llm/{agy-runner,codex-runner,runner}.ts`、`src/deposit/stage2.ts`、`src/dream/engine.ts`：新增推理深度分层（`deposit` 默认 `low`、`dream` 默认 `medium`，可通过 `SMARTER_MEMORY_AGY_EFFORT` / `SMARTER_MEMORY_CODEX_EFFORT` 覆盖），并在 `llm_call` 计量中记录 `cache_read_tokens` 与 `thinking_tokens`。
  - `src/deposit/engine.ts`：新增 `isLowSignalSession` 0-LLM 水会话前置门控（跳过单轮无文件/无报错/无非 `nav` 信号的轻量对话并记哈希）与 `combineFactPacks` 16,000 字符多会话批量输入上限。
  - `src/daemon/server.ts`、`src/memory-config.ts`、`src/types.ts`：移除多余的自动 Dreaming 时间冷却门控（`dream.cooldown_ms`），仅保留 `dream.min_changes` 与 revision 幂等控制。
  - 同步更新 `scripts/demo.sh`、TUI 文案、`skills/smarter-memory-ops/SKILL.md` 及核心契约/产品/架构文档。

### Fixed

- **上游 L0 → Stage 1 → L1 沉淀修复与单次多页合并抽取降本**：
  - `src/deposit/stage1.ts`：跳过 Antigravity 工具输出首行 `Created At:` / `Command exited with code` 等元信息；命令与文件截断改为保留失败命令 + 末尾最近记录；助手回复摘录从 300 字放宽至 1000 字；`Key Lines` 支持对齐页面信号配置。
  - `src/deposit/engine.ts`、`src/deposit/stage2.ts`、`src/llm/prompts.ts`、`src/llm/mock-runner.ts`、`src/memory-config.ts`：`transcript_full.jsonl` 自动规范化为同目录 `transcript.jsonl` 防双路径重复沉淀；`mergeFields` 区分显式更新替换与去重合并；移除默认信号里硬编码的 `lark-cli`；未自定义 `page.prompt` 的命中页合并为 1 次 LLM 抽取并补充项目作用域边界、过滤瞬时状态与过期动态收口约束。
- **Daemon 活跃 RPC 防超时与同会话并发串行化**：
  - `src/daemon/server.ts`：新增 `activeRequests` 计数阻止 `bootstrap` / `dream` 长耗时调用期间误触发 `idle_timeout`；新增按 `session_id` 串行锁防止 `bootstrap` 与后台 `Stop` deposit 并发重复沉淀。
- **修复 Antigravity 下 MCP 读写目录分裂与非项目目录污染**：
  - `src/shell/mcp.ts` 新增三层项目目录解析：工具可选 `cwd` 参数（`memory_pages` / `memory_search` / `memory_edit`，保持 `additionalProperties: false`）→ `SMARTER_MEMORY_PROJECT` → 标准 MCP `roots/list`（含 `notifications/roots/list_changed`）→ `process.cwd()`。
  - 当回退目录落在 Antigravity 插件目录（`~/.gemini/config/plugins/smarter-memory`）或全局 `SMARTER_MEMORY_HOME` 时，MCP 拒绝启动 daemon / 创建 `.smemory/` 并返回明确错误提示传入 `cwd`；`Stop` Hook 同步增加同款防污染守卫并支持 `file://` URI 格式的 `workspacePaths`。
  - 同源 `RECALL_INSTRUCTIONS` 与 `skills/smarter-memory/SKILL.md` 补充全局插件 / 多工作区传 `cwd` 指引。
- **修复沉淀失败被静默吞错、误标已沉淀与 Antigravity 默认 LLM 通道错配**：
  - `src/adapters/antigravity.ts`（`mcp_config.json` 传 `--harness antigravity`）、`src/shell/hook.ts`、`src/shell/mcp.ts` 与 `src/daemon/client.ts`（`spawnDaemon` 透传 `SMARTER_MEMORY_LLM`）：Antigravity 宿主下未显式指定 `SMARTER_MEMORY_LLM` 时默认走 `agy` 通道（显式环境变量仍优先）。
  - `src/deposit/engine.ts` 与 `src/daemon/server.ts`：`PageTrace` / `metrics` / `jobs.payload.result` / CLI / TUI 保留每页 `error`（不再折叠成 `extract:skipped`）；当全部有信号页均失败时，不向 `sessions` 写入哈希以保留重试能力，daemon 将该 job 标为 `status='failed'`、记录 `job_error` metric 并在 `daemon.log` 输出具体报错。

### Added

- **零注入 L2/L3 入口暴露、L1 召回增强与多轮 Dreaming 防退化护栏**：
  - `src/daemon/server.ts`、`src/shell/mcp.ts`、`src/recall.ts`、`src/protocol.ts`：`pages` RPC 与 MCP `memory_pages` 附带只读 `memory_md` 与 `wiki` 入口索引（不塞全文、不增工具）；`memory_search` 支持空/省略 `query` 列出页内条目并按 `protection` 权威度加权排序；同步更新 `RECALL_INSTRUCTIONS`、`skills/smarter-memory/SKILL.md` 与 `docs/contracts.md`。
  - `src/dream/{prompts,guard,engine}.ts`：已有 wiki 总摘录预算提升至 16000 字、L1 字段摘要提升至 240 字，并强化防全局偏好/瞬时状态混入规则；`MEMORY.md` 预算裁剪优先保护 `## L2 专题文档` 指针与代码块闭合；新增 `protection=1`（Agent 纠偏）确定性兜底检查及 L2 `cited_item_ids` 真实性过滤。
- **Phase 2 L2/L3 Dreaming（L2 `.smemory/wiki/*.md` + 低频后台自动触发 + 同源浅召回指引）**：
  - `src/config.ts` / `src/types.ts` / `src/memory-config.ts` / `src/protocol.ts`：新增 `wikiDir`、`dreamAuto`（`SMARTER_MEMORY_DREAM_AUTO`，默认 `true`），扩展 `DreamConfig`（`enabled` / `min_changes` / `cooldown_ms` / `max_wiki_pages` / `wiki_max_lines` / `wiki_max_chars`）与 `DreamStatus`（`auto_enabled` / `wiki_pages`），向后兼容现有 `config.json`；保持 `SCHEMA_VERSION = 2` 与零新增 MCP 工具。
  - `src/dream/{prompts,guard,engine}.ts`：严格 JSON Schema 扩展 `wiki_ops[]`（`upsert` / `archive`）并注入现有 wiki 摘录；新增 `isValidWikiSlug` / `applyWikiGuards` 护栏（禁止路径穿越与 1:1 镜像 9 个 L1 页 ID、后操作胜出 deduplication、已作废引用净化、空内容丢弃、`wiki_max_lines`/`wiki_max_chars` 截断与 `max_wiki_pages` 总量上限）；`applyDreamGuards` 兜底追加缺失的 L2 专题向下索引（`## L2 专题文档`）；`engine.ts` 新增 `listWikiPages`、`recordJob` 开关、安全路径校验与 `dream_last_wiki_hash` 状态追踪。
  - `src/store/store.ts`：修复 `enqueueJob` 在 `session_id IS NULL` 时的 SQLite 去重 Bug（改用 `project_key IS ? AND session_id IS NULL`）；`deleteProjectData` 同步清理 `dream_last_wiki_hash`。
  - `src/daemon/server.ts`：worker 支持执行队列中的 `kind='dream'` 任务（不重复写 job 行）；新增 `maybeEnqueueAutoDream()` 在 `bootstrap` 后与满足 `min_changes` + `cooldown_ms` 的 `deposit` 后自动入队去重 `dream` 任务；`clear_project` 同步清理派生 `wiki/*.md` 及空目录（绝不删除 `PINNED.md`）。
  - `src/llm/mock-runner.ts`：`mockDream` 在活跃条目 ≥ 4 且跨 ≥ 2 页（且 `max_wiki_pages > 0`）时确定性输出 `project-architecture` 专题并在 `MEMORY.md` 提及。
  - `src/recall-instructions.ts` / `skills/` / `src/cli.ts`：同源浅召回指引与双 Skill 增加原生读取 `.smemory/MEMORY.md` 与 `.smemory/wiki/*.md` 的提示；CLI `dream` / `status` 输出 L2 wiki 状态与预览。
  - 测试：扩展 `test/unit-dream.test.ts` 与 `test/e2e.test.ts` 覆盖 L2 wiki 护栏、状态哈希、NULL job 去重与自动触发门控（`npm test` 72/72 通过）。

- **Phase 1 L2/L3 Dreaming（手动生成有界 L3 `<project>/.smemory/MEMORY.md`）**：
  - 新增 `src/dream/{prompts,guard,engine}.ts`：从 L1 SQLite 条目（按 `protection DESC, use_count DESC, updated_at DESC, id ASC` 排序）与可选人类只写 `<project>/.smemory/PINNED.md` 单向提炼有界 `MEMORY.md`（默认 `max_lines=120` 夹取 `[30, 300]`、`max_chars=6000` 夹取 `[1000, 20000]`）。
  - 确定性后置护栏（`applyDreamGuards`）：CRLF 归一化、已作废条目反复活检测并移除直接引用已作废 ID 的行、`protection=2` 人工锁定覆盖率兜底追加、行数与字符数硬上限截断（优先保留兜底块）。
  - `config.json` 新增可选 `dream` 预算配置；`StatusResult` 新增可选 `dream` 状态；`Store` 新增 `latestRevisionId` 与 `recordCompletedJob`（复用 `jobs` / `metrics` / `meta`，无 SQLite schema 迁移，保持 `SCHEMA_VERSION = 2`）。
  - Daemon 新增 `dream` RPC；`clear_project` 同步删除 `dream_last_*` meta 与派生 `MEMORY.md`（绝不删除人工维护的 `PINNED.md`）。
  - CLI 新增 `smarter-memory dream [--dry-run] [--force] [--cwd DIR] [--json]`；`status` 展示 L3 `MEMORY.md` 与 `PINNED.md` 状态。
  - `MockRunner` 支持 `purpose: 'dream_l3'` 确定性离线生成；新增 `test/unit-dream.test.ts` 与 `test/e2e.test.ts` E2E 12b 覆盖（`npm test` 68/68 通过）。

- **Windows 原生支持（见 `docs/decisions.md` D24；不含 `eval/`）**：
  - 新增 `src/platform.ts` 零依赖跨平台原语层：Windows 使用 Named Pipe（`\\.\pipe\sm-<hash>`），POSIX 维持 Unix Socket；`normalizePathKey` 统一 Windows 盘符/大小写哈希与比较；`resolveCodexBin` 在未将 `codex` 加入 `PATH` 时自动探测 MSIX `WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`（支持 `Get-AppxPackage` 回退）；`spawnCli` / `execCliSync` 处理 `.cmd`/`.bat` 包装并默认 `windowsHide: true`；`killProcessTree` 使用 `taskkill /PID <pid> /T /F`。
  - `CodexRunner` 改用 `codex exec ... -` 经 stdin 传递 prompt，规避 Windows 命令行长度限制与转义问题。
  - `atomicWriteFileSync` 增加 Windows 瞬时文件锁（`EPERM`/`EBUSY`/`EACCES`）重试；`extractFilePaths`、`normalizeErrorText`、`entryIsOurs`、`removeManagedBlock`、`removeAgentsManagedBlock` 兼容 Windows 反斜杠、盘符与 CRLF。
  - `package.json` `build` 脚本跨平台化（仅非 Windows 执行 `chmodSync`）；新增 `test/unit-platform.test.ts` 与跨平台 `makeFakeCli` 测试辅助；CI 新增 `windows-latest` 测试矩阵。

- **配套 Codex Agent Skill（`skills/smarter-memory/SKILL.md`）**：
  - `install` 幂等写入 `~/.agents/skills/smarter-memory/SKILL.md`（可用 `SMARTER_MEMORY_AGENTS_HOME` 隔离）；manifest 记录 `skillPath/skillExisted/skillBeforeContent/skillInstalledHash`；`uninstall` 对未改动托管版本删除或恢复原用户 skill，用户改过则保留。
  - skill 指导 Codex 读摘要/轻推、按需 `memory_search`、冲突时 `memory_mutate`（`reason` 必填）、真相优先级、不伪造新建条目，以及协助用户跑 `doctor`/`tui` 一次性引导与维护；`doctor` 新增 `skill` 检查（11 项），TUI 引导/维护/toast、`install --dry-run` 同步展示。
  - `package.json.files` 加入 `skills`；`scripts/demo.sh` 与测试 sandbox 隔离 `SMARTER_MEMORY_AGENTS_HOME`；新增 `test/unit-skill.test.ts`（`npm test` 45 项）。
- **TUI 与一次性引导冷启（`smarter-memory tui`）**：
  - 首次启动进入四步引导：产品概述 → 环境检查（`i` 安装 hooks/MCP/skill）→ 选择项目与最近 k 个会话 → 一次性冷启与结果；完成态写入 `meta.onboarding_*`，之后直接进入主界面；维护页「重新运行首次引导」只重置引导标记不清记忆；非 TTY 直接退出 1。
  - 主界面 5 页：概览、记忆（四类/过滤/含已作废；详情 `e` 编辑 → protection=2、`i` 作废、`s` 同步 Markdown）、检索（`memory_search`）、状态（daemon / 本地 Codex provider / doctor / 计量）、维护（安装/同步/重新引导/清空/停用）；`?` 帮助。
  - daemon 新增 `onboarding_status / onboarding_plan / onboarding_complete / onboarding_reset` RPC，`status` 返回 `llm.provider` 与 `onboarding`；Store 新增 `deleteMeta`。
  - `docs/tui.md` 产品与键位文档；新增 `test/unit-tui.test.ts`、`test/unit-onboarding.test.ts`。
- **本地 Codex 配置 provider 统一（产品 + eval）**：
  - `src/codex-config.ts` 解析 `$CODEX_HOME/config.toml`（model/model_provider/自定义 `[model_providers.<id>]`/openai_base_url/env_key/auth）与 `auth.json`；`doctor` 新增 `codex_provider` 检查；`status`/TUI 展示解析结果；`CodexRunner` 子进程显式继承 `CODEX_HOME`。
  - `eval/lib/codex-config.mjs`：`prepareSeqEnv` 的隔离 `CODEX_HOME` 继承本地 `config.toml`（安全合并 `[features].memories`，不产生重复表）与本地 `auth.json`；新增 `provider.type=codex`（mini agent 解析本地配置的 model/base_url/env_key/http_headers）；`eval doctor` 展示本地 Codex 配置/provider 就绪状态；`eval/test/codex-config.test.mjs`。

- **M4 评测基础设施 `eval/`（SWE-Bench-CL 标准，provider-ready）**：
  - 数据层：pin 到 `thomasjoshi/agents-never-forget@74a38a90baace25635f3827ee2f98caff24b3768` 的 `SWE-Bench-CL-Curriculum.json`（8 序列 / 273 题，下载即校验 sha256，缓存 `eval/.cache/datasets`），同时支持 `Task-Stream`（`T_1..T_5`）格式；`FAIL_TO_PASS / PASS_TO_PASS` 兼容 JSON 与 Python repr 字符串；`--sequence / --limit / --task` 选择子集。
  - CLI（`eval/cli.mjs`，零三方依赖）：`doctor`、`list-sequences`、`export-instances`、`run`、`report`（单 run 重算 + `--runs` 多 run 对比）、`grade-swebench`、`smoke`。
  - Provider：OpenAI 兼容 `/chat/completions`（`openai`）、Anthropic `/v1/messages`（`anthropic`）、脚本化 `mock`；全部原生 `fetch`，无 SDK。
  - Agent：`mini`（通用 ReAct 循环，`bash / read_file / write_file`，越界路径拒绝，`max_steps` 上限）与 `codex`（`codex exec --cd --sandbox --json -o -`，不加 `--ephemeral`）。
  - 三种条件（仅 codex agent 支持 `native` / `smarter-memory`）：`none`（`features.memories=false`）、`native`（`memories=true`）、`smarter-memory`（每序列隔离 `CODEX_HOME` + `SMARTER_MEMORY_HOME` + socket，拷入 `auth.json`，`install` 写入 hooks/MCP，`--dangerously-bypass-hook-trust`，原生 memories 默认关闭；每任务后 drain 异步沉淀并差分采集 `status --json` 指标，序列结束停 daemon）。
  - 判分：`command`（apply `test_patch` 后执行命令，退出码 0 即 resolved，限 fixture/自建仓库）、`swebench`（产出 `predictions.jsonl` / `instances.jsonl`，`grade-swebench` 调官方 harness 或 `--report` 回填 `resolved_ids`）。
  - 指标与报告：单遍 `success_rate / duration / steps / tool_calls / tool_use_efficiency / tokens / 记忆差分`；矩阵型 CL 指标 `ACC / F / BWT / FT / AULC / CL-P / CL-S / CL-Fβ / CL-Score`（由 `kind=probe` 行计算，单遍流下诚实返回 `not_available`）；产物 `metrics.json / summary.md / learning_curve.csv / tasks.jsonl / run.json`。
  - 测试与烟测：`eval/test/` 35 项（dataset / metrics / codex-config / providers HTTP stub / graders / mini agent / 隔离环境安装 / resume / e2e）全绿；`eval/cli.mjs smoke` 用临时 git fixture + MockProvider 跑通正例（2/2 resolved）与负例（1/2 resolved），13 项检查通过。
  - 配置样例：`eval/configs/swebench-cl.{openai,anthropic,codex}.json`；运行手册：`eval/README.md`。
- 文档体系：`docs/` 新增 8 篇（1 篇索引 + 7 篇专题）——`docs/README.md`（文档地图）、`product.md`（产品口径权威）、`architecture.md`、`contracts.md`、`quickstart.md`、`evaluation.md`、`decisions.md`、`maintenance.md`。
- `scripts/demo.sh`：离线 5 分钟演示（MockRunner，临时 `SMARTER_MEMORY_HOME` / `CODEX_HOME`，不碰真实环境）。

### Changed

- `README.md` 重写为入口页：定位一句话 → 特征 → 不是什么 → 快速上手（离线 demo / 接入真实 Codex / 日常掌控）→ 四类记忆 → 架构简图 → 文档导航 → FAQ。
- 文档同步 M4：README 状态行（M4 评测基础设施已就绪）、文档导航（`eval/README.md`）、路线图、已验证数字（eval smoke 13 项 / eval 测试 32 项）、开发与测试命令；`docs/evaluation.md` 状态改为「M4 基础设施已落地」并补 SWE-Bench-CL pin 与 §7；`docs/README.md`、`docs/maintenance.md`（文档地图、改代码映射表新增 eval 行、发版清单）、`docs/README.md` 体检记录。
- `package.json` 增加 `eval:smoke` / `eval:test` / `eval:doctor` 脚本（`eval/` 不加入 `files`，随 GitHub 仓库分发）。
- `.gitignore` 增加 `eval/.cache/`、`eval/runs/`、`__pycache__/`、`*.py[cod]`、`.pytest_cache/`。
- `package.json` 的 `files` 增加 `docs`，使 npm 包页面中的文档链接可用（发布仍暂缓）。
- 文档修正（与实现对齐）：
  - npm 包尚未发布：快速上手主路径改为源码构建 / `npm link` / `npm pack`，不再把 `npm install -g smarter-memory` 当现成路径；
  - `SMARTER_MEMORY_LLM=auto` 当前与 `codex` 同路径（无可用性探测）；
  - `SMARTER_MEMORY_DEBUG` 在配置中读取但当前版本无日志消费，标注为预留。

## [0.1.0] - 2026-12-25

首个公开原型版本（V1，M1–M3 落地）。GitHub：<https://github.com/Void615/smarter-memory>；npm 发布暂缓。

### Added

**底座（M1）**

- 单一 TypeScript npm 包，Node ≥ 22.5，存储用内置 `node:sqlite`，零原生依赖；`dist/` 为 CommonJS 构建产物。
- 单实例本地 daemon（Unix Socket），懒启动（`START_WAIT_MS` 2.5 s）、空闲 60 s 退出；Hook / MCP / CLI 均为薄壳，经 daemon 统一读写。
- SQLite 真源（9 表：`meta / projects / items / revisions / sessions / pushes / jobs / metrics / md_files`）+ 每项目 4 个 Markdown 视图；项目解析读 Codex `state_<N>.sqlite`（损坏回退旧版本）+ 会话 JSONL 兜底。
- 四类记忆页：`nav`（代码导航）、`convention`（业务约定）、`pitfall`（踩坑避坑）、`recent`（近期动态），各带收录/排除标准与 triggers（paths / commands / keywords / error_fingerprints）。
- CLI：`install`、`uninstall`、`doctor`、`bootstrap`、`status`、`list`、`show`、`search`、`mutate`、`sync`、`clear`、`disable`、`enable`、`daemon`、`version`、`help`。

**冷启与沉淀 DAG（M2）**

- `bootstrap`：取最近 k（默认 5）个 Codex 会话批量沉淀；`sessions` 表保证幂等。
- Stage1 确定性压缩（纯函数，0-LLM）：保留近期消息、命令成败、涉及文件、关键行；fixture 实测压缩率 ≥70%。
- 四类局部 DAG：信号门控 → `extract` → 条件 `reconcile` → `applyOps` 守卫落库；无信号类别不调用 LLM。
- 防回滚守卫：`blocked_protected`、`blocked_resurrect`、`missing_item`；无保护同名 create 自动 merge。
- LLM 双 Runner：`CodexRunner`（`codex exec`，自动探测 `--no-read-memories` 并回退 `-c features.memories=false`，`--ephemeral --disable hooks --sandbox read-only --output-schema --json`，`SMARTER_MEMORY_INTERNAL=1` 递归守卫，超时 180 s）与 `MockRunner`（确定性、离线）。

**在线消费与自愈（M3）**

- 5 个 0-LLM Fail-open Hook（`SessionStart` 摘要 ≤400 字、`UserPromptSubmit` / `PreToolUse` 最多 2 条、`PostToolUse` 最多 1 条、`Stop` 仅入队），默认预算 25/20/15/10/10 ms；会话级去重（`pushes`）；Stop 去抖 1.5 s + `spool/` 兜底。
- MCP（stdio）：`memory_search` 三段深查（分类路由 → 词法打分 → 短路阀 / 仅歧义时 Judge 精排，阈值 0.35，失败 `judge_fallback`）；`memory_mutate`（agent 纠偏 → `protection=1`，带 reason 与 revision）。
- 手改回填：Markdown `sm:item` 锚点 + `md_files.last_hash` 检测；手改 → `protection=2` 并留 revision。
- 全链路计量：`llm_calls / tokens / hooks / searches / deposits / deposit_skipped / job_errors / markdown_human_edits / mutations / by_kind`。
- 安装器：`install` 幂等增量（5 个 Hook 事件 + `config.toml` 托管块 + 首次快照 manifest）；`uninstall` 精确还原。
- 测试：`npm test` 36 项全绿（21 单测 + 15 步 E2E）。测试期间修复 6 个真实缺陷：
  1. 二次 `install` 覆盖首次快照导致 `uninstall` 残留空 event 数组；
  2. `state_<N>.sqlite` 损坏未回退旧版本；
  3. state DB 可用时 JSONL 兜底把其他项目会话混入 `default`；
  4. 命令子串匹配误判（`pnpm test` 命中 `npm test`）改为命令词边界匹配；
  5. 中文全角冒号/顿号后的路径漏识别；
  6. `metrics` 缺 `job_errors` 字段。

**文档**

- `README.md`（中文）：快速开始、问题定义、架构图与代码结构、四类记忆模型、读写路径、防回滚锁、Markdown 回填、CLI 参考、Hook/MCP 契约、双 Runner、成本杠杆、环境变量、数据目录、3×3 评测口径、测试说明、已知限制、路线图、MIT。

### Known limitations

- 仅支持 macOS / Linux（Unix Socket）；Windows 未支持。
- 仅对接 Codex（hooks + MCP）；单机、单用户、项目级，不支持跨项目/团队共享。
- M4 评测：基础设施已落地在 `eval/`（SWE-Bench-CL，provider-ready，离线 smoke 通过）；真实 LLM 实跑、官方 Docker harness 判分与 replay 探针调度（F/FT/BWT）待外部条件或后续补齐，见 `eval/README.md §10`。
- `SMARTER_MEMORY_LLM=auto` 当前等同 `codex`；`SMARTER_MEMORY_DEBUG` 为预留。
- npm 包未发布（`package.json` 已补发布元数据，`npm pack` 已验证）；`gh` 临时凭证已清理。

[Unreleased]: https://github.com/Void615/smarter-memory/compare/v0.1.0-alpha.3...main
[0.1.0-alpha.3]: https://www.npmjs.com/package/smarter-memory/v/0.1.0-alpha.3
[0.1.0]: https://github.com/Void615/smarter-memory/releases/tag/v0.1.0
