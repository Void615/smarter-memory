# 接口契约（CLI / Hook / MCP / Daemon RPC / 配置 / 存储 / 环境变量）

> 面向：调用方与维护者。字段名与默认值以 `src/` 为准；改实现必须同步改本文（见 [maintenance.md](./maintenance.md)）。
> 版本：`0.1.0-alpha.3`。

## 1. 文件布局

| 位置 | 内容 |
| --- | --- |
| `<projectRoot>/.smemory/config.yaml` | 项目级生成配置（页 / 字段 / 规则 / L2-L3 结构 / limits）；不存在时使用内置 9 页预设，首次 `init` 或生成时物化。旧 `config.json` 已不再读取 |
| `<projectRoot>/.smemory/memory.db` | SQLite（WAL）v3 schema：items / revisions / sessions / jobs / projects / metrics / meta |
| `<projectRoot>/.smemory/MEMORY.md` | L3 顶层工作雷达（由 `smarter-memory dream` 或后台自动触发单向派生，严格受行数/字符数硬上限约束） |
| `<projectRoot>/.smemory/wiki/*.md` | L2 主题知识表征（按真实模块/问题域自然涌现，禁止镜像 L1 页 ID，单向派生） |
| `<projectRoot>/.smemory/PINNED.md` | 可选：人类只写、机器只读的永久置顶背景/红线（作为 Dreaming 最高权威输入，`clear` 绝不删除） |
| `<projectRoot>/.gitignore` | 仅当 `planInstall` / `applyInstall` 按用户设置 `ignoreGit` 启用且项目为 Git 项目时追加一次 `.smemory/` 规则；保留原内容，不重复追加；非 Git 项目或关闭时不写 |
| `<projectRoot>/.smemory/runtime/` | `daemon.pid`、`daemon.log` |
| `<projectRoot>/.smemory/spool/` | daemon 不可达时 SessionStart 落盘 `<ts>-<pid>.json` |
| `$SMARTER_MEMORY_HOME/`（默认 `~/.smarter-memory`） | `install-manifest.json`、`config.yaml`（用户级接入设置：sources / modules / provider / autoEnable / windowDays / coldStart / ignoreGit / overrides；api provider 只记录 `keyEnv` 变量名，不保存密钥值）、`disabled` 标志、skill 备份（**不放数据库**） |
| `$SMARTER_MEMORY_CODEX_HOME/`（默认 `~/.codex`） | `hooks.json`（仅 `SessionStart` 托管条目）、`config.toml`（MCP 托管块）、`AGENTS.md`（浅召回托管块）、`sessions/*.jsonl`（bootstrap 扫描） |
| `$SMARTER_MEMORY_AGENTS_HOME/skills/smarter-memory/{SKILL.md,references/*.md}`（默认 `~/.agents`） | 随 `install` 安装的单一 Codex Agent Skill（单入口 `SKILL.md` + 按需读取的 `onboarding` / `configuration` / `memory` / `troubleshooting` 分册） |
| POSIX: `<tmp>/sm-<sha1(key).slice(0,12)>.sock` / Windows: `\\.\pipe\sm-<sha1(key).slice(0,12)>` | daemon IPC 端点（`key = normalizePathKey(projectDir)`；`SMARTER_MEMORY_SOCKET` 可覆盖） |

**项目根解析**：从 cwd 向上找已存在的 `.smemory/`；找不到则 cwd 本身。`project_key = p_ + sha1(realRoot).slice(0,10)`；`project.name = basename(root)`。

## 2. `config.yaml`

```yaml
version: 1                                  # 必须为 1（省略时默认 1）
limits:                                     # 可选；越界夹取并产生 warning
  title_max: 60                             # 8..200
  field_max: 400                            # 20..4000
pages:                                      # 必填；以页 id 为 key 的 map（不接受 list 形态）
  convention:                               # key 即页 id，^[a-zA-Z][a-zA-Z0-9_-]*$
    title: 约定                              # 可选，缺省=id
    description: 页面用途，给 agent 看
    fields:                                 # 必填；以字段名为 key 的 map（value 为说明字符串）
      rule: 规则本身                         # 字段名 ^[a-zA-Z][a-zA-Z0-9_]*$
      scope: 适用范围
    include: 收录边界                        # 可选
    exclude: 排除边界                        # 可选
    signals:                                # 可选，regex source（i 标志）；缺省或全非法=恒运行
      - '必须|禁止|…'
dream:                                      # 可选，所有字段均有默认值；越界夹取并产生 warning
  enabled: true                             # 后台低频自动触发开关（引导默认选择关闭，SMARTER_MEMORY_DREAM_AUTO=0 可全局关闭）
  min_changes: 5                            # deposit 后触发最小修订增量，1..100
  max_lines: 120                            # L3 MEMORY.md 最大行数，30..300
  max_chars: 6000                           # L3 MEMORY.md 最大字符数，1000..20000
  max_wiki_pages: 6                         # L2 wiki/*.md 最大活跃篇数，0..20
  wiki_max_lines: 160                       # 单篇 wiki 最大行数，30..400
  wiki_max_chars: 8000                      # 单篇 wiki 最大字符数，1000..30000
  l3:
    sections:                               # L3 MEMORY.md 章节结构与引导语（省略时用默认 6 节）
      - heading: 项目脉络                    # 纯标题，不带 "## "
        guidance: 一句话概括项目定位与入口
      - heading: L2 专题文档
        kind: wiki_index                    # 声明 sections 时必须且仅有一个 wiki_index
        guidance: 列出活跃 .smemory/wiki 向下指针
  l2:
    guidance:                               # L2 wiki_ops 规则列表；支持 {{max_wiki_pages}} 等占位符
      - 仅当某个真实模块/领域具备稠密知识时才创建 wiki
```

- **加载与校验**（`loadMemoryConfig` → `{ ok, config, source, issues }`）：
  - 不存在 `config.yaml` 且不存在旧 `config.json` → 内置 9 页预设（`source=default`）。
  - 存在且合法 → `source=project`；未知 key、越界夹取、非法 signal 正则产生 `warning`（`issues`），不阻止生成。
  - YAML 语法错误、重复 key、类型错误、非法 page/field、空 `pages`、元素 sections 数量不是恰好一个 `wiki_index` 等 `error` → `ok=false` **阻止生成**，`doctor` 报 FAIL；不再静默丢弃非法页或回退默认。
  - 仅存在旧 `config.json` → 拒绝加载与 `ensureProjectConfig` 创建，提示迁移；两者同时存在时以 `config.yaml` 为准并告警忽略 json。**不兼容旧 JSON 格式**。
- **默认 9 页预设**：`src/memory-config.ts` 的 `DEFAULT_PAGES`（`nav / convention / pitfall / recent / experience / preference / environment / pointer / term`），字段见 [product.md §4](./product.md#4-默认-9-页结构)。
- **L3 章节**：`dream.l3.sections` 同时驱动 Dream prompt 与 guard；`kind: wiki_index` 章节的标题用于识别与补写 wiki 指针。受保护条目兜底标题、作废黑名单、预算截断、slug 限制与禁止镜像 L1 页等安全不变量由代码维护，不受配置影响。
- **提示词**：默认模板是随包分发的源码文本文件，不是用户配置项——L1 位于 `src/llm/prompts/{system,extract,batch,reconcile}.md`，L2/L3 位于 `src/dream/prompts/{system,user}.md`（构建时复制到 `dist/**/prompts/`）。模板用 `{{placeholder}}` 渲染：L1 变量有 `page/title/description/include/exclude/fields/existing/fact_pack/title_max/field_max/pages_block/ops`；Dream 变量有 `project/project_key/sections/l2_guidance/max_*/wiki_max_*/pinned_block/pages_block/l1_items_block/invalidated_block/existing_wiki_block/previous_memory_block` 等。实际发送的 extract prompt 首行固定加 `PAGE: <page.id>`，batch 加 `PAGES: <ids>`。
- **信号门控**：每条 regex 对整个 Stage1 fact pack 求值（支持 `## Files\n- ` 这类多行锚点）；命中的单行作为 evidence（最多 6 条）。

### 用户级配置（`$SMARTER_MEMORY_HOME/config.yaml`）

用户规则与项目记忆结构分开：本文件随 `AppConfig.home` 存放（`AppConfig.settingsPath`），由 `src/settings.ts` 读写；写回只改本文件，不改项目 `.smemory/config.yaml`。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `sources` | `[]` | 选中的来源宿主（`codex` / `antigravity` / `claude`）；未选中的宿主永不自动启用 |
| `modules` | 三个宿主全部 `true` | 按宿主保存的宿主模块开关：`guidance` / `mcp` / `hook` / `skill`，与 `sources` 分开。兼容旧 `dreaming` 字段，实际开关由项目配置决定 |
| `provider` | 正式设置必填 | `{ kind: HarnessId }` 复用本机模型配置，或 `{ kind: api, baseUrl, model, keyEnv }`；`keyEnv` 为本机环境变量名，不存密钥值；草稿（`SetupDraft`）允许缺失 |
| `autoEnable` | `true` | 选中宿主下新发现的来源是否自动启用 |
| `windowDays` | `7` | 发现窗口（滚动天数） |
| `coldStart` | `{ mode: "recent", limit: 5 }` | 冷启规则（`mode`：`recent` 最近 N 个 / `window` 窗口内全部 / `skip` 跳过历史；可选 `windowDays` 覆盖窗口）；不保存一次性会话选择 |
| `ignoreGit` | `true` | 是否将 `.smemory/` 加入项目 `.gitignore`（单一开关；仅 `planInstall` / `applyInstall` 对 `roots` 中 Git 项目生效，重复落点只处理一次） |
| `overrides` | `{}` | 按来源键 `JSON.stringify([harness, projectId])` 保存项目例外：`"off"` / `"on"`；缺省为未设置 |

启用优先级（`isEnabled(settings, sourceKey)`）：未在 `sources` 中的宿主恒为 `false` → 明确 `off` 覆盖自动启用 → 明确 `on` 在手动模式下启用 → 其余按 `autoEnable`。全局停用仍使用既有 `<home>/disabled` 标志。诊断序列化（`diagnosticSettings`）只输出 `keyEnv` 及是否已配置，不包含密钥值。

**模型选择与生效顺序**（`src/llm/index.ts`）：daemon 每个正式生成/Dreaming 任务开始时重新解析 runner，因此修改本文件后下一任务即生效、无需重启，且触发任务的宿主（Codex / Antigravity / Claude Code）不决定模型通道。

- `SMARTER_MEMORY_LLM=mock`（或测试注入的 mock runner）始终优先作为离线通道。
- 否则存在本文件时使用其中的 `provider`：`{ kind: HarnessId }` 复用对应本机 Runner（`codex` → `CodexRunner`，`antigravity` → `AgyRunner`，`claude` → `ClaudeRunner`）；`{ kind: api }` 使用 `ApiRunner` 直连 OpenAI Compatible 接口。配置无效时任务失败并提示修复，不自动切换其他通道。
- 仅当本文件不存在时回退旧的 `SMARTER_MEMORY_LLM` / `AppConfig.llmMode`（默认 `codex`）。
- `runnerFor(provider)` 返回对应 Runner；`checkProvider(provider)` 只检查本机配置（api 校验 URL、model 与 `keyEnv` 环境变量是否已设置；本机通道检查 CLI/本地配置就绪），**不发模型请求**；`probeProvider(provider)` 在本地检查通过后实际发一次最小结构化请求，结果区分本地配置通过与已实际调用。
- **API Runner 口径**：向 `<baseUrl>/chat/completions` 发送 `POST`（`Authorization: Bearer <process.env[keyEnv]>`），body 含 `model`、`messages`（现有 `system` 与 `prompt`）及 `response_format: { type: "json_schema", json_schema: { name, strict: true, schema: <outputSchema> } }`；将 `choices[0].message.content` 解析为 JSON 作为 `json`/`raw`，`model` 取响应值否则取配置 model，`duration_ms` 为耗时，`channel="api"`。用量映射 `prompt_tokens`/`completion_tokens`（兼容 `input_tokens`/`output_tokens` 与缓存/推理计数明细）。响应缺少 `usage` 时 `LLMUsage.input_tokens/output_tokens` 为 `null`（未知，不记为 0）；写入 `llm_call` metric 时 token 列以 0 占位并在 `detail.usage_unknown=true` 标记。请求失败、401、非 JSON 或非结构化响应均返回明确错误且不回显密钥、不自动重试或切换通道。

## 3. 条目对象（`ItemRecord`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | `itm_<8hex>` |
| `project_key` | string | `p_<10hex>` |
| `page` | string | 页 id |
| `title` | string | 标题（≤ `limits.title_max`） |
| `fields` | `Record<string,string>` | 业务字段，key 必须是页声明字段；单值 ≤ `limits.field_max` |
| `status` | `'active' \| 'invalidated'` | 召回只看 active |
| `protection` | `0 \| 1 \| 2` | 0 自动；1 agent 编辑或主动新增（`memory_add`）；2 人工编辑；只升不降 |
| `version` | number | 每次更新 +1（创建=1） |
| `use_count` / `last_used_at` | number / number\|null | `memory_search` 命中时累加 |
| `created_at` / `updated_at` / `invalidated_at` / `invalidated_reason` | number(ms) / string | 时间与作废原因 |

`RevisionRecord`：`id, item_id, project_key, action, before_json, after_json, reason, session_id, session_keys, source, created_at`。`action ∈ {create, merge, update, invalidate, agent_edit, human_edit}`；`source ∈ {bootstrap, deposit, agent, human, …}`。`session_id` 是单条精确引用：仅当该修订只来自一个会话时写宿主原始 session ID，多会话批次为 `null`；`session_keys` 是该批次的全部候选来源键（来源限定 `sessionKey` 数组，顺序同批次输入），`Store.revisionSources(revisionId)` 返回该数组。旧 schema 迁入的修订保留原始 `session_id`，`session_keys` 为空数组，不归因到任何宿主。

## 4. CLI（`smarter-memory <command>`）

通用选项：`--json`、`--cwd DIR`（缺省=进程 cwd；也可用 `SMARTER_MEMORY_PROJECT`）、`--codex-home DIR`。

| 命令 | 说明 | `--json` 输出要点 |
| --- | --- | --- |
| `init` | 写默认 9 页配置（已存在不覆盖） | `{project_root, config_path, created, source, pages:[id]}` |
| `bootstrap [--k N] [--session ID]` | 冷启：复用统一会话选择器（用户设置的来源门控/窗口/冷启规则；未配置时保持三宿主兼容默认），取最近 N 个会话（默认 `SMARTER_MEMORY_K=5`）逐页生成；deposit 仍按来源限定哈希去重 | `BootstrapResult`（见 §7） |
| `dream [--dry-run] [--force]` | L2/L3 离线整合：从 L1 条目与可选 `PINNED.md` 单向生成有界 L3 `.smemory/MEMORY.md` 与 L2 `.smemory/wiki/*.md`（`--dry-run` 仅预览不落盘；`--force` 忽略 `up_to_date` 跳过） | `DreamResult`（见 §7） |
| `status` | daemon + 项目 + 页目录 + 计量 | `StatusResult` |
| `pages` | 页目录 | `{project_key, config_source, pages:[{page,title,description,fields,count}]}` |
| `list [--page ID] [--all]` | 列条目（默认 active；`--all` 含 invalidated；未知页退出≠0） | `{project, count, items:[ItemRecord]}` |
| `show <item_id>` | 条目 + 所在页字段定义 + 修订 | `{item, page:{id,fields}, latest_source, revisions}` |
| `search <page> <query...> [--limit N]` | 页内检索（= MCP `memory_search`） | `SearchResult` |
| `edit <item_id> [--title T] [--fields JSON] [--reason R]` | 人工编辑（`actor=human` → protection 2） | `{item, protection}` |
| `clear --yes` | 清空当前项目 items/revisions/sessions/jobs | `{project_key, cleared_items}` |
| `disable` / `enable` | 写/删全局 `disabled` 标志并停 daemon；禁用时 SessionStart Hook 与 MCP 工具静默/报错 | `{disabled}` |
| `install [--target codex\|antigravity\|claude\|all\|auto] [--codex-home DIR] [--gemini-home DIR] [--claude-home DIR] [--no-agents-md] [--dry-run]` | 幂等写宿主 SessionStart hook + MCP + 浅召回规则 + 单一 Skill（`SKILL.md` + `references/*.md`；Antigravity 为原生 Plugin；Claude Code 为 skills-directory plugin）；manifest 记录首次快照与逐文件归属 | `InstallResult`（含 `skills[]` / `antigravity` / `claude`） |
| `uninstall [--target codex\|antigravity\|claude\|all\|auto] [--codex-home DIR] [--gemini-home DIR] [--claude-home DIR]` | 移除受管配置/Plugin 与单一 Skill（按 manifest 逐文件还原），保留用户修改与独立安装的 Skill；保留项目记忆 | `UninstallResult`（`hooksRemoved`、`skills[]`） |
| `doctor [--target codex\|antigravity\|claude\|all\|auto] [--gemini-home DIR] [--claude-home DIR]` | 环境与安装体检（含 `memory_config`、`memory_dir`、`hooks`、`mcp`、`skill`、`codex_provider`、`daemon`、`llm_provider` 等；`llm_provider` 按用户级 `provider` 调用 `checkProvider` 仅做本机配置检查，不发模型请求；自定义 provider 就绪时 `codex_login` 报 PASS；用户设置中主动关闭或未选中的模块报 `SKIP`，应启用但缺失报 `WARN`） | `{checks:[{name,status:PASS\|WARN\|FAIL\|SKIP,detail,group}]}` |
| `setup options\|inspect\|check\|plan\|trial\|apply` | 非交互统一接入机器接口（T11）：选项/本地状态/可用性/预览/显式试用/确认执行；`--help` 与 `setup <sub> --help` 在任何写操作前返回 | 见 §4.1 |
| `setup`（无子命令，T12） | TTY 内明确进入交互式重新配置（`src/setup-terminal.ts`）；已启用来源沿增量，不重复冷启；非 TTY 打印 setup 帮助且不读输入 | 无（人类界面；机器接口用上面子命令） |
| （无子命令，T12 裸命令） | TTY：首次（无设置且无旧安装）进入七阶段行式问答，完成后退出；之后一屏项目状态且不提问。非 TTY：不读取 stdin、不写入、不阻塞，未接入输出引导说明，已接入输出状态；`--json` 输出机器可读状态/引导 | 无（`--json` 输出 `SetupInspect` 或引导说明对象） |
| `daemon start\|stop\|status` | 手动管理当前项目 daemon | — |
| `version` / `help` | 版本 / 帮助 | — |

`edit --fields` 必须是 JSON 对象且 key 属于该页字段，否则退出码非 0；`edit` 失败信息来自 daemon 错误（`not_found / invalidated / unknown_field / empty_edit`）。

### 4.1 `setup` 统一引导与非交互机器接口（T11）

`src/setup.ts`（产品接口，供 CLI / T12 终端 / T13 Skill 共用）与 `src/setup-cli.ts`（stdin/stdout 适配）实现同一套选项、预览、执行与验证；`src/cli.ts` 只做 `setup <subcommand>` 路由。`setup` 的全局选项为 `--json`、`--cwd DIR`。

| 子命令 | stdin（JSON） | 副作用 | 输出要点 |
| --- | --- | --- | --- |
| `options` | 无 | 无写入、无模型调用 | `SetupOptions`：七阶段 `stages`（understand / sources / provider / authorization / strategy / confirm / execute）、宿主、四项授权模块（guidance / mcp / hook / skill）的 impact 与关闭后果及宿主落盘路径、项目 Dreaming 选项 `dreaming`（`default: false`）、冷启模式、新项目策略、`git_ignore` 规则、Provider 类型、用量参考样例与默认草稿 |
| `inspect` | 可选草稿对象（限定所选来源） | **仅读本地**：不创建 `.smemory/`、数据库、spool 或 daemon；SQLite 用只读连接（无 WAL 时 `immutable=1`，不产生 `-wal/-shm`） | `SetupInspect`：`setup_state`（`new` / `configured` / `legacy_install` / `invalid_settings`）、`existing_install`、`draft`、`settings` 诊断（不含密钥）、`provider` 摘要、`agents[]`（宿主 → 项目 → 会话，含 `processed`/`pending` 计数、每项目 `enabled`/`activation`/`enabled_at`/`history_applied`、`readiness` 与 `manual_steps`）、`status`（配置/存储/条目/页/指标/Dream/最近生成）、`history[]`（按 `recent_jobs` 语义从 SQLite 只读解析的最近任务） |
| `check` | 可选草稿对象 | 无写入、无模型调用（仅 `checkProvider` 本机配置检查） | `SetupCheck`：`ok`、`authorization_ready`、`execution_ready`、`trial_ready`、`provider`（`local:{ok,detail}`、`needs_trial_request`：本机配置通过但真实连通性未验证，需显式试请求；`trial_requires_consent` 恒 `true`）、`sources[]` 计数、`hosts[]`（`trust: pending\|not_required`、缺失模块/文件、`tool_available`）、`blockers[]`、`warnings[]`、`confirmation.planned_writes`、`manual_steps[]` |
| `plan` | 可选草稿对象；可带一次性 `explicitSessions` / `currentSession`（不持久化） | **不调用模型、不写文件**；只读发现/选择与 `planInstall` 纯计划 | `SetupPlan`：`ready`、`blockers[]`、`warnings[]`、`draft`（规范化后的 `SetupDraft`，当前项目选择以 `overrides[sourceKey]="on"\|"off"` 显式表达，`autoEnable` 只作用于未设置/以后新发现项目）、`selection`（`mode: cold\|incremental`、`selected[]` / `skipped[]`、`source_modes`、`active_source_keys` / `cold_source_keys` / `incremental_source_keys`、`by_source`；按宿主项目驱动，不按启动目录筛选；每个落点独立读取进度与 `source_activation` 边界，**重配不重复冷启**）、`targets[]`（每个落点的 `root` / `project_key` / `memory_dir` / `new_project` / `dreaming_enabled` / `sources` / `projects[]`（含 `sourceKey`、会话数与模式）/ `selected` / `skipped` / `changes[]` / `writes[]`；同目录多宿主合并为一个落点；仅在未发现任何来源项目时以启动目录作为 `new_project=true` 新项目落点，未启用/未授权项目不产生落点）、`provider`（同 check 口径）、`install`（完整 `InstallPlan`，`roots` 为各已选落点）、`manualSteps`、`project_changes`（settings / 各落点 project-config / git-ignore，带 `root`）、`usage`（`sessions`、按落点隔离的 `expected_batches`、T10 `estimateUsage` 结果与参考样例、Dreaming 说明）、`summary`（逐来源/项目确认信息与去重后的文件列表）、`confirmation`（`writes[]`、`model_calls: 0`）。缺 Provider、未选来源或任一目标落点项目配置无效时 `ready=false` 并给出 blocker，预览仍零写入零调用 |
| `trial` | 必填 `{plan\|draft, session:{sourceKey, sessionId, path?}, confirm:true}` | 单次显式试用：`runTrial` 只做一次提取；不运行 reconcile / Dreaming，不写宿主/项目配置，不写正式进度 | `SetupTrialResult`（扩展 T10 `TrialResult`）：`confirmed`、`provider`、`writes:[]`、`dreaming_calls:0`、`call_count`、`calls`、样例 `items`、耗时与 usage（缺失为 unknown）。缺 Provider 或本地检查失败/会话缺失/多义时不调用模型也不替换其他会话，返回 `ok:false` 与错误码（`provider_missing` / `provider_invalid` / `provider_unavailable` / `session_required` / `session_not_found` / `session_ambiguous`） |
| `apply` | 必填 `{plan:<SetupPlan>, confirm:true}` | 仅在明确确认且计划 ready 时执行，且只执行确认计划的 `targets` 与 `selection`（不重新发现或扩大纳入未授权项目）：写入用户设置（未变化则跳过）、`applyInstall` 按落点生成 Git 忽略与宿主受管变更、逐个落点创建缺失的项目 `config.yaml` 或按确认选择更新 `dream.enabled`、按落点把确认的 `selection.selected` 发往对应 daemon `generate`（`cwd`/`root` 为该落点，互不混杂）、逐个落点记录 `source_activation` 边界；无选中会话时跳过生成且不创建空数据库 | `SetupApplyResult`：`ok`、`confirmed`、`steps[]`（`settings` / `install` / `project` / `generate` / `activation`，状态 `applied\|unchanged\|skipped\|partial\|failed`）、`verification`（`state` 与 `states`：`ready\|pending_trust\|no_history\|no_content\|partial_failure\|failed`；`config_writes`、`host_trust` 含信任/重载 `manual_steps`、`tools` 宿主就绪、聚合 `generation` 计数/耗时/用量、聚合 `retrieval` 真实条目样例与可验证问题、`targets[]` 逐落点验证（`root` / `project_key` / `name` / `new_project` / `selected` / `config_writes` / `generation` / `retrieval` / `error?`）、`next_steps`）；部分失败按落点隔离并返回 `ok:false` 与 `partial_failure`，未完成落点不标记 `historyApplied` 以便只重试该落点；关闭来源（override `off`）不生成且保留既有共享知识 |

**输入与错误语义**：
- stdin 为空时 `inspect`/`check`/`plan` 使用现有合法用户设置（无设置则默认草稿）；草稿只需给出要修改的字段，其余继承现有设置/默认值；`provider: null` 显式清空 Provider。
- `trial` 必须带显式 `confirm: true`（或 `confirmed: true` / `consent: true`）表示同意一次试用模型请求；`apply` 接收已确认计划：可直接把 `setup plan` 输出的版本 1 `SetupPlan` 作为 stdin（隐式确认），或用 `{plan:<SetupPlan>, confirm:true}` 显式包装；`confirm:false` 视为取消且不写任何文件。显式包装 `{plan}` 缺少确认字段时返回 `CONFIRMATION_REQUIRED`。`apply` 会重新校验 Provider 本机配置、各目标落点项目配置、确认选择与目标项目的授权/当前发现落点、以及按确认 `targets` 重算的安装路径（`plan_invalid` / `plan_stale`），不匹配返回错误且不写任何文件；确认计划之外的落点（包括预览后新发现的项目或未启用的启动目录）不会被执行或创建。
- 草稿 `dreaming` 是本次已选项目的统一布尔选项。终端在选完来源后询问一次，回车默认关闭。确认后仅更新已选落点的 `dream.enabled`，同目录的多宿主共用一份配置。脚本省略此字段时沿用项目配置或内置预设。
- 当前项目选择与以后新项目策略相互独立：`overrides[sourceKey]="on"` 保留当前项目，`"off"` 明确关闭，未设置项由 `autoEnable` 决定；所有来源（终端、Skill、脚本）用同一方式传递，`sourceKey` 取自 `inspect`。`autoEnable:false` 时未写 `"on"` 的当前项目会变为未启用。
- 缺 Provider 时：`plan.ready=false`（blocker `provider_missing`）、`check.trial_ready=false`、`trial`/`apply` 拒绝执行；取消、仅预览、`options`/`inspect`/`check` 均零文件写入、零模型调用。
- `--json` 下成功输出 JSON；参数/确认/草稿错误输出 `{ok:false, error:{code, message, stage?}}` 到 stdout，退出码：`INVALID_JSON` / `INVALID_INPUT` / `INVALID_DRAFT` / `CONFIRMATION_REQUIRED` / `PLAN_REQUIRED` / `UNKNOWN_SUBCOMMAND` 为 2；`apply` 未就绪/过期/步骤失败或 `trial.status==='failed'` 为 1；`options`/`inspect`/`check`/`plan` 即使含 blocker 也返回 0；`apply` 成功（含待信任/无历史/无有效内容）为 0。非 `--json` 错误写 stderr。
- 子命令帮助（`setup --help`、`setup <sub> --help`、`install --help` 等）在任何写操作、daemon 启动或 stdin 读取之前返回。所有输出与诊断只显示 `keyEnv` 变量名及是否配置，不包含密钥值。

**T12 终端问答（`src/setup-terminal.ts`）**：`runSetupTerminal(io)` 只消费 T11 的 `buildSetupOptions` / `inspectSetup` / `checkSetup` / `planSetup` / `trialSetup` / `applySetup` 与用户草稿，不维护第二套选项或影响说明；视觉辅助集中在 `src/terminal-style.ts`（16 色 SGR、CJK 显示宽度、列对齐、路径缩短）。七阶段为 了解 → 来源 → 模型 → 授权 → 策略 → 确认 → 执行验证。来源阶段以单屏表格列出全部宿主、项目、落点、待整理数与最近活动；首次默认勾选所有已检测到的宿主（无检测结果时全选），Enter 继续，输入编号切换宿主启用，`p` 打开按项目启停的单个可选入口（不逐项目强制问答），`v` 展开所选来源会话（状态显示为待整理/已整理/有更新/文件缺失）；无会话也可配置新项目。选完项目后统一询问自动 Dreaming（回车默认关闭）。授权阶段合并为单屏模块表（Git 忽略为第 5 项），Enter 接受全部，输入编号对全部已选宿主切换该模块（有开有关时置全开，全开时置全关），`e` 进入按宿主分别设置（输入要开启的宿主编号、`a` 全部开启、`n` 全部关闭、Enter 保持），`?`（或 `?N`）查看模块开启/关闭影响与落盘位置；重配 Enter 不覆盖宿主差异。策略阶段切到手动新项目策略时自动把当前已选项目写入 `overrides[sourceKey]="on"`，保留已有显式关闭/开启。确认页按落点展示项目、候选/选中/跳过会话数、自动 Dreaming 状态、写入位置与落点变更，并给出模型去向与将发送的数据、授权范围、历史与新项目策略、用量规模/估算/参考样例与说明，以及非空忽略项（未选宿主、关闭模块的 `disabled_behavior`、明确关闭的项目来源、被跳过会话原因、Git 忽略/非 Git 跳过）；完整文件清单默认折叠，按 `v` 展开（多落点分别列出、每个路径只列一次、不把不同落点写成同一目录）；确认前零写入零模型调用，`b` 返回修改可回到来源/模型/授权/策略，取消或 EOF 立即退出且不执行。模型本机检查失败留在模型步骤（可重试/更换/退出），API Key 只显示环境变量名与 `export` 指引，不接收或回显密钥值；「先试试」需显式确认一次提取（无 Dreaming/写入，无有效会话返回选择来源页）。执行阶段在真实 TTY 显示单行旋转进度，按配置写入、会话整理、工具可用、等待宿主操作、检索验证分组报告，失败时列出步骤错误与逐落点验证；信任/重载步骤用中文指令且只在确认页与结果页各出现一次；完成后展示真实记忆样例与核验建议。日常状态区分空闲正常、需要修复、待宿主信任/重载与未验证（尚未有真实整理/模型调用，hooks 计数不作为已验证依据）并给出修复入口。用户界面不展示内部枚举、字段名与实现术语（如 `pending_trust`、`applied`、`first`、`overrides[sourceKey]`、`trigger=`、`not-git`）。颜色仅在真实 TTY 且未设置 `NO_COLOR`、`TERM != dumb` 时启用；脚本化输入、非 TTY 与 JSON 输出无色且不依赖颜色表达状态（`SetupIO.color` 仅供测试强制开关）。裸命令仅在首次（`setup_state=new` 且无旧安装）进入问答；已配置后再次运行只渲染一屏状态，零提问零写入；显式 `setup` 可重新配置而沿 `source_activation` 增量处理；无 TTY 时不读取输入、不阻塞。

## 5. SessionStart Hook（`dist/shell/hook.js SessionStart`）

- stdin：Codex / Antigravity / Claude Code 事件 JSON，读取 `session_id`（或 `conversationId`）、`cwd`（或 `workspacePaths[0]`）。
- 只触发 `SessionStart`（大小写/分隔符归一化）；旧版 `Stop` 与其它事件不再入队（Codex 静默退出 0；Antigravity 仍严格输出 `{}` 以保兼容）。
- 行为：`disabled` 存在 → 退出；若解析出的项目根落在插件目录或全局 home 内则跳过入队（防止污染非项目目录）；**在写 spool / 唤起 daemon 前**由 hook 用 `JSON.stringify([harness, canonicalPath(cwd)])` 生成来源键、把 `harness` 与 `sourceKey` 写入 `HookPayload`（RPC 与 spool 同结构），并按用户级 `config.yaml` 判定 `resolveActivation(settings, sourceKey)`：手动模式未见来源、未选中宿主、显式 `off` 或无效配置均静默返回（不创建 `.smemory/`、spool 或 daemon，不发出任何生成请求）；其余在 `hookBudgetStopMs`（默认 200ms）内调 daemon RPC `hook`；超时/连接失败 → 写 spool + `spawnDaemon(cwd=projectRoot)`。未配置用户级 `config.yaml` 时保留旧版 hook 行为（不做来源门控）；daemon 侧未配置路径仍以三宿主兼容默认和来源限定键/统一选择器算 catch-up，避免与 `bootstrap`/`setup` 重复沉淀。触发宿主不再决定模型通道：daemon 按用户级 `config.yaml` 的 `provider` 或旧回退模式执行后续任务。
- **输出**：Codex 与 Claude Code（`--harness claude`）静默无 stdout（Claude Code SessionStart 的 stdout 会被注入上下文）；Antigravity（`--harness antigravity` 或自动识别）严格输出 `{}`；退出码恒 0（fail-open、零注入）。
- **Windows Hook 语法**：安装器通过 `formatHookCommand()` 在 Windows 生成 PowerShell 调用操作符语法 `& '<nodeBin>' '<hookJs>' <args...>`，POSIX 保持 `"<nodeBin>" "<hookJs>" <args...>`。
- daemon 侧 `handleHook`：只认 `SessionStart`，按当前用户设置重新计算 `resolveActivation(settings, sourceKey)`（payload 可带 `source_key`/`sourceKey`，缺省按 `harness` + `cwd` 换算；来源 `off`/配置无效/无法识别来源时记 `ignored`，不入队也不读会话）→ 对可用来源写入启用边界 `meta['source_activation:<sourceKey>'] = {enabledAt, historyApplied}`（首次符合条件启动以事件 `received_at` 为边界，重复触发不改写）→ `enqueueJob('catchup', project_key, null, {exclude_session_key, exclude_session_id, source_key, harness, cwd, received_at})`（同项目已有 queued/running catchup 则去重）→ `kickWorker()`。worker 按当前配置重新计算来源范围：只取 `settings.sources` 中、与当前 daemon 落点相同且 `resolveActivation !== 'off'` 的来源（显式关闭/未选中来源永不读取），按来源限定 `sessionKey` 排除当前触发会话；`historyApplied=false` 的来源走一次 `settings.coldStart` 冷启策略（`skip` 只置空历史），其余来源走 `incremental` 并以各自 `enabledAt` 作为 `incrementalFromMs`（边界前旧会话记 `before_enable`，不补录）；已处理未变会话按 `sessionKey` 跳过。选定会话经 `depositSessions` 按事实包分批（批次失败隔离且可重试，低信号 0-LLM 跳过），冷启策略仅在批次非全失败/非部分失败后标记已应用；全部批次结束后按落点汇总变化只安排一次 Dreaming。该 job 以 `trigger='auto'`、`mode='catchup'` 写入 `jobs`，result 含 `selection_skipped` 及逐会话 `incremental_from_ms`，`recent_jobs` 可查来源、结果、耗时、用量、跳过与错误；记 `hook` metric（detail: event/hit=false/note=enqueued|deduped|ignored/session_id/activation?）；返回 `{event, project_key, hit:false, note, server_ms}`。未配置用户级 `config.yaml` 或旧式无来源键 payload 沿用 `listRecentSessions(defaultK)` 旧路径。
- spool 重放（daemon `startBackgroundWork` → `drainSpool`）：启动时逐条按**当前**用户设置重新判定来源激活与范围；关闭/未选中/无效配置的 spool 直接丢弃不入队；可用来源按事件 `received_at` 建立边界后入队，worker 处理时再次按当前设置计算来源范围。

## 6. MCP（stdio，`dist/shell/mcp.js`）

协议：JSON-RPC 2.0 行协议；方法 `initialize`（返回 `serverInfo {name:"smarter-memory", version}`、`capabilities.tools` 与同源 `instructions: RECALL_INSTRUCTIONS`）、`ping`、`tools/list`、`tools/call`；未知工具 → `-32602`，未知方法 → `-32601`。工具错误以 `{content:[{type:"text",text}], isError:true}` 返回。四个工具均声明标准 MCP `annotations`（`memory_pages` / `memory_search` 为 `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`；`memory_edit` 为 `readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false`；`memory_add` 为 `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false`）。

| 工具 | 入参（`additionalProperties:false`） | 返回 |
| --- | --- | --- |
| `memory_pages` | `cwd?`（当前工作区绝对路径） | `{project_key, config_source, pages:[{page,title,description,fields:[name],count}], memory_md:{exists,path,last_run_at}, wiki:[{slug,title,path}]}`（文本形式为 JSON 字符串；L2/L3 仅返回只读入口索引，不注入全文） |
| `memory_search` | `page`（必填）, `query?`（可选；空/省略时按 `protection DESC` → `updated_at DESC` → `id ASC` 列出 top `limit` active 条目）, `limit?`（1..50）, `cwd?` | `SearchResult`：`{project_key, page, query, candidate_count, result_count, latency_ms, items:[{id, page, title, fields, score, updated_at}]}`；非空检索对 `protection>=2` 加 `+1.0`、`protection=1` 加 `+0.5`；空结果 `result_count=0`；未知页 `isError:true`（列出可用页） |
| `memory_add` | `page`（必填）, `title`（必填）, `fields`（必填，对象，值为字符串，key 必须属于该页声明字段）, `reason?`, `cwd?` | `{item, protection}`：固定 `protection=1`、`source=agent`、记录 `create` 修订，立即对同项目其他宿主可查，后续自动沉淀不可同名合并、更新或作废；同页同名（归一化后，含已作废）返回 `conflict` 错误并附已有条目 ID；错误：`unknown_page / empty_title / empty_fields / bad_field / unknown_field / conflict` |
| `memory_edit` | `id`（必填）, `title?`, `fields?`(对象，值为字符串), `reason?`, `cwd?`；`title`/`fields` 至少一项 | `{item, protection}`；错误：`not_found / invalidated / unknown_field / bad_field / empty_edit` |

- **项目根解析优先级**：① 工具显式参数 `cwd`（校验目录存在）→ ② 环境变量 `SMARTER_MEMORY_PROJECT` → ③ 标准 MCP `roots/list`（客户端在 `initialize` 声明 `capabilities.roots` 时查询首个 `file://` 根目录，并响应 `notifications/roots/list_changed`）→ ④ `process.cwd()`。若最终落入 Antigravity / Claude Code 插件目录或 `SMARTER_MEMORY_HOME`，拒绝启动 daemon / 创建 `.smemory/`，直接返回 `isError:true` 提示传入 `cwd`。项目尚未初始化（不存在 `.smemory/memory.db`）时，`memory_pages` 从只读配置返回全 0 页目录与空的 `memory_md`/`wiki` 索引，`memory_search` 返回空结果（未知页仍报错），`memory_edit` 返回条目不存在；均不启动 daemon、不创建 `.smemory/` 或数据库。来源停用/关闭只影响自动触发与增量采集，MCP 仍可按落点检索已有共享知识。
- Antigravity 插件 `mcp_config.json` 以 `--harness antigravity` 启动 MCP，Claude Code plugin `.mcp.json` 以 `--harness claude` 启动；`--harness` 只用于宿主协议适配，不再据此切换生成模型通道（统一读取用户级 `provider`）。`disabled` 标志存在时所有工具返回 `isError:true` 提示 enable。
- 无删除/作废/复活参数（schema 拒绝额外参数）；`memory_add` 只新增受保护条目，服务端固定 `source=agent`、`protection=1`，不接受 `actor` / `source` 入参。

## 7. Daemon RPC（Unix Socket / Windows Named Pipe，行分隔 JSON）

请求 `{id, method, params}` → 响应 `{id, ok, result}` 或 `{id, ok:false, error:{code,message}}`。

| method | params | 返回 |
| --- | --- | --- |
| `ping` | — | `{pong:true, pid, uptime_ms}` |
| `hook` | SessionStart payload（含 `harness` / `sourceKey` 或 `source_key`；旧 payload 兼容） | `{event, project_key, hit:false, note, server_ms}`（`note`: `enqueued\|deduped\|ignored`；来源未启用或配置无效为 `ignored`） |
| `status` | — | `StatusResult`：`{daemon:{pid,uptime_ms,idle_timeout_ms,queued_jobs,running}, project:{project_key,name,roots,counts:{page:{active,invalidated}},active,invalidated}, projects:[同 project 形态], catalog:[PageCatalogEntry], config_source, totals:{active,invalidated,revisions}, metrics:MetricsSummary, llm:{mode,codex_home,codex_bin,agy_bin,provider,configured_provider?}, dream?:DreamStatus, onboarding}`；`llm.configured_provider` 为生效选择（`source: settings|mock|legacy|invalid`, `kind`, api 时含 `model/baseUrl/keyEnv/keyConfigured`，无效时含 `error`；不含密钥值） |
| `dream` | `{dry_run?, force?, cwd?}` | `DreamResult`：`{project_key, project_name, dry_run, skipped, skip_reason?, memory_md_path, wiki_dir, written, memory_md, wiki_ops, active_wiki_pages, summary, cited_item_ids, input_counts, guard, last_revision_id, tokens_in, tokens_out, duration_ms}` |
| `pages` | — | `PagesResult`：`{project_key, config_source, pages:[PageCatalogEntry], memory_md:{exists,path,last_run_at}, wiki:[WikiPageSummary]}` |
| `memory_search` | `{page, query?, limit?}` | `SearchResult`（`page` 缺失/未知 → 错误；`query` 为空或省略时列出页内 active 条目，按权威度与更新时间排序） |
| `memory_add` | `{page, title, fields, reason?, cwd?}`（忽略任何 `actor` / `source`） | `{item, protection}`（固定 `protection=1`、`source=agent`、`action=create`；同页同名冲突返回 `conflict` 错误并附已有条目 ID） |
| `memory_edit` | `{id, title?, fields?, reason?, actor?}`（`actor='human'` 为 CLI；否则 agent） | `{item, protection}` |
| `list_items` | `{page?, all?}` | `{project, count, items}` |
| `show_item` | `{item_id}` | `{item, page: PageDef\|null, latest_source, revisions}` |
| `recent_jobs` | `{limit?, cwd?}`（默认 20，上限 100） | `{project, jobs:[{id,kind,session_id,status,created_at,finished_at,error,result,trigger,source_keys,duration_ms,usage:{tokens_in,tokens_out,llm_calls},skipped,errors}]}`；按 id 倒序；`result` 为 `jobs.payload.result`（完成时才有，否则 null）；`trigger` 为 `manual\|auto\|null`，`source_keys` 为来源键数组，`duration_ms` 优先取结果耗时，`usage` 为提取/整理 token 与调用数（未知调用数用 `null`），`skipped` 为跳过会话列表，`errors` 为批次/页/会话级错误列表 |
| `clear_project` | — | `{project_key, cleared_items}`（同时清理 `dream_last_*` meta 并删除派生 `MEMORY.md` 与 `wiki/*.md` 及空 `wiki/` 目录，绝不删除 `PINNED.md`） |
| `bootstrap` | `{k?, session_id?, cwd?}` | `BootstrapResult`（`DepositSummary` + `project:{project_key,name}`）：`{project_key, kind, sessions_selected, sessions_processed, sessions_failed?, sessions_skipped:[{session_id,reason}], sessions?:[SessionOutcome], batches?:[GenerationBatch], duration_ms?, stage1:[{session_id,original_chars,kept_chars,reduction_ratio}], pages:[PageTrace], totals:{created,updated,invalidated,skipped,guards,llm_calls,tokens_in,tokens_out}, note?}`；bootstrap 同样按批执行并附带 `sessions`、`batches`、`duration_ms`；选会话复用统一选择器（来源门控/覆盖/窗口/冷启上限；无用户设置时三宿主兼容默认） |
| `generate` | `{cwd?, root?, mode?: cold\|incremental\|manual\|bootstrap, trigger?: manual\|auto, selected:[{sourceKey, sessionId, path, lastActiveMs?, incrementalFromMs?, cwd?}], selection_skipped?}`；也接受 `sessions` 或 `selection:{selected,skipped}`；`root`/条目 `root` 必须属于当前 daemon 落点，否则 `INVALID_ARGUMENT`；`setup apply` 以确认计划的 `selection.selected`、`mode=cold\|incremental`、`trigger=manual` 调用本 RPC | `GenerationReport`：`{project, mode, trigger, job_id, status: done\|partial\|failed\|empty, extraction:{status, sessions_selected, sessions_processed, sessions_failed, sessions_skipped, sessions:[SessionOutcome], batches:[GenerationBatch], pages:[PageTrace], totals, duration_ms, note?}, dream:{auto, scheduled, job_id, reason, changed, trigger}, duration_ms, tokens_in, tokens_out, usage:{tokens_in,tokens_out,llm_calls}, source_keys, errors, error?, selection_skipped}` |
| `metrics` | — | `MetricsSummary` |
| `drain` | — | 等待当前 queued/running job 完成 → `{drained:true}` |
| `shutdown` | — | `{ok:true}`（随即退出） |

旧引导 RPC（`onboarding_status` / `onboarding_plan` / `onboarding_complete` / `onboarding_reset`）已移除并返回 `UNKNOWN_METHOD`；旧 `meta.onboarding_*` 完成标记在打开数据库时清理。

`PageTrace`：`{page, signal_active, evidence_count, nodes:[{name, skipped?, skip_reason?, tokens_in?, tokens_out?, latency_ms?, op_count?}], applied:{created,updated,invalidated,skipped}, guards:[string], tokens_in, tokens_out, error?}`。守卫字符串：`blocked_protected:<item_id>` / `blocked_resurrect:<item_id>` / `missing_item:<item_id|none>`。

`MetricsSummary`：`{llm_calls, llm_tokens_in, llm_tokens_out, hooks, hook_hits, searches, deposits, deposit_skipped, job_errors, markdown_human_edits(恒 0), mutations, by_kind}`。`llm_call` metric detail 记录 `purpose/channel/model` 与可选缓存/推理 token；API 响应缺少 `usage` 时 runner 返回 `input_tokens/output_tokens: null`，metric 汇总列按 0 占位并以 `detail.usage_unknown=true` 保留未知状态（不视作实测 0）。

`jobs.payload.result`（job 完成或全页失败时写入）：`{mode, trigger, source_keys, status, sessions_selected, sessions_processed, sessions_failed, sessions_skipped, sessions:[SessionOutcome], batches:[GenerationBatch], totals, pages:[PageTrace & {signal}], extraction, dream?, duration_ms, tokens_in, tokens_out, usage, errors, error?, note?, selection_skipped?}`。旧字段 `sessions_processed/sessions_skipped/totals/pages` 保持兼容（`pages[]` 含 `signal/applied/guards/error?`）。批次与失败语义：
- `partitionPacks(packs, maxChars)` 按事实包文本与分隔符 `\n\n---\n\n` 长度贪心分批（默认 `16,000` 字符），保持输入顺序与完整性；单条超长包独占一批并按 `combineFactPacks` 既有压缩规则截断头部，绝不丢弃整个会话。
- 每个批次独立执行等价的 `detectPageSignals` + 页 DAG + `applyOps`；仅当该批全部有信号页均抛错时批次失败，不向 `sessions` 写入该批会话哈希（`store.hasSessionHash(key, hash) === false`），其余批次照常落库。部分批次/页面失败时 `status='partial'` 且错误进入 `errors`；全部批次失败时 job `status='failed'`，记 `job_error` metric 与 `daemon.log`，重试只处理失败会话、不会重复成功批次。
- `SessionOutcome`：`{session_id, source_key, session_key, status: processed|skipped|failed, reason?, error?, batch_index?, transcript_path?, transcript_hash?, incremental_from_ms?}`；`sessions` 覆盖全部选中项（含低信号、已沉淀、缺失、空切片与截断跳过），`incrementalFromMs` 传入 `readTranscript({afterMs})`，无新增内容的空切片标记 `empty_transcript` 且不写哈希；被完全截断的包标记 `truncated` 且不写哈希。
- 每批 `GenerationBatch`：`{index, session_keys, session_ids, source_keys, chars, status: done|partial|failed, error?, duration_ms, tokens_in, tokens_out, llm_calls, pages}`；批次修订只记录本批 `session_keys`，单会话批次写精确 `session_id`。
- 全部批次结束后 daemon 汇总本落点变化量，按 `dream.enabled`、`SMARTER_MEMORY_DREAM_AUTO` 与既有阈值只调用一次 `maybeEnqueueAutoDream`（`cold/bootstrap` 触发立即入队，其余需满足 `min_changes`；已排队/运行中的 dream 去重），调度结果写入 `dream:{auto,scheduled,job_id,reason,changed,trigger}`。手动 `generate`/`bootstrap` 与自动 `catchup` job 在 payload/result 中记录 `trigger`（`manual|auto`），`dream` job 独立记录整理结果（payload `trigger`）。
- `recent_jobs` 解析其中 `result` 并附加 `trigger/source_keys/duration_ms/usage/skipped/errors`（终端状态、CLI 与评测据此展示逐页 trace、用量与失败原因）。

## 8. SQLite schema v3

来源限定会话键：`sessionKey(ref) = JSON.stringify([sourceKey, sessionId])`，其中 `sourceKey = JSON.stringify([harness, projectId])`。`sessions.session_key` 主键、并发锁、spool/任务重放中的当前会话排除均使用同一个键；没有来源元数据的旧调用方使用空来源键 `""`，不与任何宿主键相等。`items` 与页查询仍按 `project_key` 隔离，跨宿主共享同一落点知识库。

```sql
meta(key PK, value)
projects(project_key PK, name, roots JSON, created_at, updated_at)
items(id PK, project_key, page, title, fields JSON, status, protection, version, use_count,
      last_used_at, created_at, updated_at, invalidated_at, invalidated_reason)
  INDEX idx_items_project_page(project_key, page, status)
revisions(id PK AUTOINCREMENT, item_id, project_key, action, before_json, after_json,
          reason, session_id, session_keys JSON, source, created_at)
  INDEX idx_revisions_item(item_id, id)
sessions(session_key PK, session_id, source_key, project_key, cwd, transcript_path,
         transcript_hash, deposit_count, first_deposited_at, last_deposited_at)
  INDEX idx_sessions_project(project_key)
jobs(id PK AUTOINCREMENT, kind, project_key, session_id, payload JSON, status,
     attempts, error, created_at, started_at, finished_at)  INDEX idx_jobs_status(status, id)
metrics(id PK AUTOINCREMENT, kind, project_key, tokens_in, tokens_out, latency_ms, detail JSON, created_at)
```

`meta` 额外记录按来源限定的激活状态：`source_activation:<sourceKey>` = JSON `{enabledAt, historyApplied}`（首次符合条件启动建立启用边界；`historyApplied` 表示一次性冷启历史策略已应用；`clear_project` 一并清除）。已下线的旧引导标记 `onboarding_*` 在打开数据库时删除，不参与新状态。

迁移：`meta.schema_version` 存在且 ≠ `3` 时按版本处理：
- `2 → 3`：旧 `sessions` 按原始 session ID 建键，无法可靠映射到来源键，改名为 `legacy_v2_sessions` 并从空进度重建；`revisions` 增加 `session_keys` 列（旧行默认 `[]`，保留原 `session_id`，`revisionSources` 返回 `[]`，不归因到宿主）；items / projects / metrics / jobs 保留。
- 更早版本（如 v1）：把 `items/revisions/pushes/md_files/sessions/jobs` 依次改名为 `legacy_v<N>_*`，再建 v3 表；v1 数据不转换。

升级影响：旧会话进度被重建，已沉淀的旧会话会按既有守卫重新评估一次（同标题未保护条目走 merge，受保护/已作废条目仍被拦截）；无法从会话恢复人工修改和历史修订。

## 9. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SMARTER_MEMORY_HOME` | `~/.smarter-memory` | 全局 home（manifest / disabled / skill 备份） |
| `SMARTER_MEMORY_PROJECT` | — | 覆盖 cwd 作为项目起点（`--cwd`/env 优先于 cwd） |
| `SMARTER_MEMORY_CODEX_HOME` | `$CODEX_HOME` 或 `~/.codex` | Codex hooks/config/AGENTS.md/sessions 所在 |
| `SMARTER_MEMORY_GEMINI_HOME` | `~/.gemini` | Antigravity plugin 与会话目录所在 |
| `SMARTER_MEMORY_CLAUDE_HOME` | `$CLAUDE_CONFIG_DIR` 或 `~/.claude` | Claude Code plugin / `CLAUDE.md` / `projects/*.jsonl` 会话目录所在 |
| `SMARTER_MEMORY_AGENTS_HOME` | `~/.agents` | Codex skill 安装根（`<home>/skills/smarter-memory/{SKILL.md,references/*.md}`） |
| `SMARTER_MEMORY_SOCKET` | 派生 | daemon IPC 端点（Unix Socket / Named Pipe）路径覆盖 |
| `SMARTER_MEMORY_LLM` | `codex` | `codex` / `agy` / `claude` / `auto`（探测 codex → agy → claude）/ `mock`；仅当用户级 `$SMARTER_MEMORY_HOME/config.yaml` 不存在时作为回退通道，`mock` 始终强制离线/测试通道 |
| `SMARTER_MEMORY_CODEX_BIN` | `codex` | codex 可执行文件 |
| `SMARTER_MEMORY_CODEX_MODEL` | — | 覆盖 `codex exec -m` 使用的模型 |
| `SMARTER_MEMORY_CODEX_EFFORT` | `low` / `medium` | 覆盖 `codex exec` 推理强度（`deposit` 默认 `low`，`dream` 默认 `medium`，`off`/`default` 不传） |
| `SMARTER_MEMORY_CODEX_TIMEOUT_MS` | `180000` | 单次 `codex exec` 超时 |
| `SMARTER_MEMORY_AGY_BIN` | `agy` | Antigravity CLI 可执行文件 |
| `SMARTER_MEMORY_AGY_MODEL` | — | 覆盖 `agy -p --model` 使用的模型 |
| `SMARTER_MEMORY_AGY_EFFORT` | `low` / `medium` | 覆盖 `agy -p --effort` 推理强度（`deposit` 默认 `low`，`dream` 默认 `medium`，`off`/`default` 不传） |
| `SMARTER_MEMORY_AGY_TIMEOUT_MS` | `180000` | 单次 `agy -p` 超时 |
| `SMARTER_MEMORY_CLAUDE_BIN` | `claude` | Claude Code CLI 可执行文件 |
| `SMARTER_MEMORY_CLAUDE_MODEL` | — | 覆盖 `claude -p --model` 使用的模型 |
| `SMARTER_MEMORY_CLAUDE_TIMEOUT_MS` | `180000` | 单次 `claude -p` 超时 |
| `SMARTER_MEMORY_API_TIMEOUT_MS` | `180000` | 单次 OpenAI Compatible `/chat/completions` 请求超时 |
| `SMARTER_MEMORY_IDLE_TIMEOUT_MS` | `60000` | daemon 空闲退出 |
| `SMARTER_MEMORY_DEBOUNCE_MS` | `1500` | 入队后 worker 去抖 |
| `SMARTER_MEMORY_HOOK_BUDGET_STOP_MS` | `200` | Hook 等 daemon RPC 的预算 |
| `SMARTER_MEMORY_START_WAIT_MS` | `2500` | 懒启动 daemon 等待上限 |
| `SMARTER_MEMORY_K` | `5` | bootstrap 默认会话数 |
| `SMARTER_MEMORY_SEARCH_LIMIT` | `5` | memory_search 默认 limit |
| `SMARTER_MEMORY_DREAM_AUTO` | `1` | 后台低频自动 Dreaming 开关（`0` / `false` 关闭） |
| `SMARTER_MEMORY_INTERNAL` | — | 内部子进程防递归标记（`codex exec` 子进程内设为 1） |
| `SMARTER_MEMORY_DEBUG` | — | 仅透传（未接线） |

API provider 的密钥只从用户级配置 `provider.keyEnv` 指定的本机环境变量读取，不写入 `config.yaml`、诊断或错误输出；缺失时 `checkProvider` 报缺少该变量名，生成任务失败且不会切换到其他通道。

## 10. 安装契约与多宿主适配器

- CLI 安装参数：`--target codex|antigravity|claude|all|auto`（默认 `codex`；仅传 `--gemini-home` 时推断 `antigravity`，仅传 `--claude-home` 时推断 `claude`）、`--codex-home DIR`、`--gemini-home DIR`、`--claude-home DIR`、`--no-agents-md`、`--dry-run`。
- **Codex**：
  - `hooks.json`：只管理 `SessionStart` 事件下 `statusMessage === "smarter-memory"` 或命令含 `hook.js` 的条目（幂等：最多 1 条），重装时自动清理旧版 `Stop` 托管条目；其它事件/条目原样保留；文件原本不存在时 uninstall 删除空壳（`hooksFileDeleted`）。
  - `config.toml`：只增删 `# >>> smarter-memory (managed) >>> … # <<< smarter-memory (managed) <<<` 块（`[mcp_servers.smarter-memory]`，`command = node`，`args = [<abs>/dist/shell/mcp.js]`）。
  - `AGENTS.md`（除非 `--no-agents-md`）：在 `~/.codex/AGENTS.md` 写入 `<!-- >>> smarter-memory (managed) >>> … <!-- <<< smarter-memory (managed) <<< -->` 浅召回指令块；uninstall 精确剥离，原本不存在且无剩余内容时删除。
  - skill（1 份）：`<agentsHome>/skills/smarter-memory/` 含单入口 `SKILL.md`（带 marker 注释识别托管）与 `references/{onboarding,configuration,memory,troubleshooting}.md`。manifest 的 `skills[]` 逐 skill 记录 `files[]`（`relPath/path/existed/beforeContent/installedHash`）；uninstall 逐文件删除/恢复/保留用户修改。预先独立安装的 Skill 逐文件备份并在关闭模块或卸载时还原；旧双 skill manifest 中的 `smarter-memory-ops` 在升级时按清单移除（未修改的受管文件删除/还原，用户修改或独立文件保留）。
- **Antigravity**：
  - 安装为原生 Plugin 目录 `<geminiHome>/config/plugins/smarter-memory/`，包含 `plugin.json`、`hooks.json`（扁平 `SessionStart` 数组，无 `matcher` 包装，命令带 `--harness antigravity`）、`mcp_config.json`、`rules/AGENTS.md`（共享 `RECALL_INSTRUCTIONS`）及带 `references/` 的单一 `smarter-memory` Skill 副本（全部文件记入 `antigravity.files[]` 哈希）。
  - manifest 在 `antigravity.files[]` 中记录每个文件的 SHA-256；uninstall 只删除未修改文件、保留用户修改、清理空目录；Codex 仍在装时保留共享 manifest。
- **Claude Code**：
  - 安装为 skills-directory plugin 目录 `<claudeHome>/skills/smarter-memory/`，包含 `.claude-plugin/plugin.json`、`hooks/hooks.json`（`SessionStart` 命令带 `--harness claude`，静默输出）、`.mcp.json`（`--harness claude`）及带 `references/` 的单一 `smarter-memory` Skill 副本（全部文件记入 `claude.files[]` 哈希）；同时向 `<claudeHome>/CLAUDE.md` 写入浅召回托管块（`--no-agents-md` 跳过），uninstall 精确剥离。
  - 会话发现扫描 `<claudeHome>/projects/*/*.jsonl`（跳过 `subagents/` 与 `isSidechain`），按记录内 `cwd` 归项目；transcript 解析 `message.content` 的 Anthropic `text`/`tool_use`/`tool_result` 块。
  - manifest 在 `claude.files[]` 中记录每个文件的 SHA-256；uninstall 只删除未修改文件、保留用户修改、清理空目录；其它宿主仍在装时保留共享 manifest。
- **模块化安装计划（`src/installer.ts` / `src/git-ignore.ts`）**：
  - `planInstall(cfg, settings, roots): InstallPlan` 不写盘；目标是用户设置 `sources` 中选中的宿主，逐宿主按 `settings.modules[harness]`（`guidance` / `mcp` / `hook` / `dreaming` / `skill`）生成计划。`InstallPlan` 含 `targets`、`modules`、`paths`、`changes`（`create` / `update` / `delete`，带目标路径、所属宿主/模块与完整内容）、`ignore`、`manualSteps`（Codex 信任 Hook、Claude Code / Antigravity 重载）、最终 `result` 以及内部 `manifestChange`（不计入用户可见 `paths`）。
  - `applyInstall(plan): InstallResult` 只写入 `plan.changes` 列出的路径并更新内部 manifest，因此宿主/项目实际变更文件与 `plan.paths` / 预览一致，重复配置同一设置不再产生差异。未选中 / 关闭的模块不落盘；重配只移除受管的差异（托管块按标记剥离、托管文件按 manifest 哈希删除），保留用户原文件、用户自行添加的文件、被用户修改的受管文件及独立安装的 Skill（若本次安装覆盖了预先存在的 Skill，manifest 保存备份并在关闭模块或卸载时还原）。
  - 模块与宿主产物：Codex `hook` → `hooks.json`，`mcp` → `config.toml` 托管块，`guidance` → `AGENTS.md` 托管块，`skill` → `<skillsDir>/smarter-memory/{SKILL.md,references/*.md}`；Antigravity `hook` / `mcp` / `guidance` / `skill` → Plugin 内 `hooks.json` / `mcp_config.json` / `rules/AGENTS.md` / `skills/smarter-memory/{SKILL.md,references/*.md}`（任一启用时写 `plugin.json`）；Claude Code `hook` / `mcp` / `skill` → Plugin 内 `hooks/hooks.json` / `.mcp.json` / `skills/smarter-memory/{SKILL.md,references/*.md}`（任一启用时写 `.claude-plugin/plugin.json` 与 `README.md`），`guidance` → `CLAUDE.md` 托管块；`dreaming` 无宿主文件。仅选择宿主作为会话来源（对应模块全部关闭）时该宿主配置零写入。manifest 增加 `modules` 记录各宿主已应用的模块选择。
  - Git 忽略：`settings.ignoreGit` 为单一布尔选项；`planInstall` 对 `roots` 按真实路径去重后，仅对 Git 项目（存在 `.git` 目录或文件，含上级仓库）在 `<root>/.gitignore` 追加一次 `.smemory/` 规则，保留原内容与换行风格，已有匹配规则（`.smemory` / `.smemory/` / `/.smemory/` 等）不重复追加；非 Git 项目或关闭时不写。卸载保留项目 `.smemory/` 与该规则。
  - 现有 CLI `smarter-memory install` 保持全模块默认安装（`--no-agents-md` 仅关闭 Codex / Claude Code 的 `guidance`），不写项目 `.gitignore`；模块化计划由统一引导 / setup 接口调用（见 [T11](superpowers/plans/onboarding/T11-setup.md)）：`setup plan` 只预览 `planInstall`（0 写入），`setup apply` 仅在明确确认后写用户设置、受管宿主变更、Git 忽略与项目配置，并返回逐步结果与验证状态（配置写入/宿主信任待办/工具可用/生成/检索）。
- **MCP 召回引导**：`initialize` 响应包含 `instructions` 字段，与 `~/.codex/AGENTS.md`、Antigravity `rules/AGENTS.md` 和 Claude Code `~/.claude/CLAUDE.md` 同源（`src/recall-instructions.ts`）。
- **Hook 协议差异**：Codex `SessionStart` 静默无 stdout；Claude Code `SessionStart` 亦静默（stdout 会注入上下文）；Antigravity `SessionStart`（及旧版 `Stop`）无论是否入队（含 `SMARTER_MEMORY_INTERNAL=1` / `disabled` / `USER_CANCELED`）都输出 `{}` 以通过严格 protojson 解析。
- manifest：`$SMARTER_MEMORY_HOME/install-manifest.json`，仅首次安装记录快照（`hookEventsBefore/hooksExisted/configBeforeHash/agentsMdExisted/skills[]（含逐文件 files[]）/antigravity/...`）；旧版单 skill 与双 skill manifest 在下次 install/uninstall 时兼容迁移与清理。