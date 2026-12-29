# Smarter Memory

**面向 Codex / Antigravity / Claude Code 的跨平台、项目级分层记忆系统：跨宿主共享 · 可配结构化事实账本 · 零注入 0-LLM 精准召回 · 全溯源防回滚 · 迈向 Dreaming 分层表征。**

在当前开发分支中，新会话启动时，插件会在后台整理近期历史，把值得保留的事实按页写入项目的 `.smemory/memory.db`。不同 Agent 在同一项目中可以检索和纠正这些记忆。自动整理会保留人工或 Agent 已经改过的条目。记忆存储在本地，生成时使用配置的模型服务。

`TypeScript` · `Node ≥ 22.5` · `node:sqlite` · 零原生依赖 · macOS / Linux / Windows · 单 npm 包 · 本地存储

> **当前版本**：`0.1.0-alpha.2`（npm `@alpha` 预发版）——已完成 **L1 结构化事实层**、**Codex + Antigravity 双宿主适配**、**Windows 原生支持**、**同源浅召回引导 + 单一 Skill（含按需参考资料）**；未发版分支（`[Unreleased]`）已落地 **Phase 1–2 L2/L3 Dreaming**（`.smemory/MEMORY.md` + `.smemory/wiki/*.md` + 低频后台自动触发 + 同源浅召回指引）、**Claude Code 适配器**（skills-directory plugin + `ClaudeRunner`）与 **统一接入**（裸命令行式引导、`setup` 机器接口、直接 API、`memory_add`；旧全屏入口已移除）。
> **安装**：`npm install -g smarter-memory@alpha`（或从源码 `npm install && npm run build && npm link`）。

---

## 核心主打

| 主打能力 | 对你意味着什么 |
| --- | --- |
| **跨宿主共享项目记忆（Codex + Antigravity + Claude Code）** | 一份 `<project>/.smemory/` 由 Codex、Antigravity 和 Claude Code 共用：在 Codex 里沉淀的约定和避坑，切到 Antigravity / Claude Code 里直接可查可改；Codex 增量安装（可逆），Antigravity 走原生 Plugin（`~/.gemini/config/plugins/smarter-memory/`），Claude Code 走 skills-directory plugin（`~/.claude/skills/smarter-memory/`），不改项目源码与项目级 `AGENTS.md`；Git 忽略仅在用户确认的接入流程中向 `.gitignore` 追加一次 `.smemory/` 规则（可关闭） |
| **分层记忆架构（L1 账本 + L2/L3 Dreaming 已落地）** | 不同层级角色、形态、粒度各司其职：L1 SQLite 负责高保真、长尾检索、热度统计与防回滚锁；L2 专题 Markdown（`.smemory/wiki/*.md`）与 L3 有界 `MEMORY.md` 由低频后台 Dreaming 单向整合，以 L1 锁与作废黑名单作护栏，兼顾“全局心智”与“长尾不丢” |
| **配置驱动的 9 页结构化事实层** | 9 页预设（导航 / 约定 / 避坑 / 动态 / 经验 / 偏好 / 环境 / 指针 / 术语）与每页业务字段全写在 `.smemory/config.yaml`，生成用的页定义/字段、JSON Schema、字段校验、0-LLM 信号门控与 L2/L3 章节结构全部单一来源派生（默认提示词为随包分发的源码文本模板）；改配置即时生效，无需重启 daemon |
| **零注入、0-LLM 召回 + 同源浅引导** | 只有 1 个异步 `SessionStart` 钩子，不做重型上下文注入、不破坏 Prompt Cache；通过同源浅召回引导（MCP `initialize.instructions` + Codex `~/.codex/AGENTS.md` 可逆托管块 + Antigravity `rules/AGENTS.md` + 单一 Skill），引导 Agent 先 `memory_pages` 看目录、再 `memory_search` 页内毫秒级检索（附标准只读 MCP annotations 降低审批打扰） |
| **全溯源 + 确定性防回滚（看得见、改得动、不偷偷改回去）** | `memory_edit` 只编辑已有 active 条目（`protection=1`）、`memory_add` 按用户明确要求新增受保护条目（`protection=1`），CLI 人工编辑锁定（`protection=2`）；代码级 `applyOps` 守卫禁止自动沉淀覆写受保护条目或复活已作废条目，每次变更完整记录在 `revisions` |
| **本地存储、复用已有模型配置** | 复用本机 `codex exec`（兼容 OpenAI 登录与自定义本地网关/provider）、`agy -p`、`claude -p`，或配置 OpenAI Compatible 直接 API；离线可切 `mock`；原生支持 macOS / Linux（Unix Socket）与 Windows（Named Pipe、PowerShell Hook、stdin 传 prompt、MSIX Codex Desktop 自动发现）；配套裸命令行式引导、`setup` 机器接口与单一 `smarter-memory` Skill（含接入、配置、记忆与排障参考资料） |

---

## L0–L3 分层记忆模型

Smarter Memory 的核心观点是：**不同层级的记忆不是谁替代谁，而是角色、形态、粒度与服务对象天然不同**（详见 [PRD.md](PRD.md)）：

| 层级 | 角色 | 形态 | 粒度与服务对象 | 状态 |
| --- | --- | --- | --- | --- |
| **L0 · 原始轨迹** | 客观证据底材 | 宿主日志（Codex `sessions/*.jsonl` / Antigravity `transcript.jsonl`） | 完整会话事件流；只读冷启与溯源 | ✅ 已接入 |
| **L1 · 结构化事实账本** | 高精度、可锁定的原子事实库 | `<project>/.smemory/memory.db`（可配页 × 业务字段 + `revisions` + `protection` + `use_count`） | 单条原子事实；供 Agent 精准召回与单条纠偏，同时作为上层 Dreaming 的**防回滚护栏与热度真源** | ✅ **已落地** |
| **L2 · 主题知识表征** | 跨会话、跨页的连贯心智模型 | `<project>/.smemory/wiki/*.md`（按真实模块/问题域涌现，禁止 1:1 镜像 9 页） | 主题/模块级抽象；供人类直接阅读与 Agent 复杂任务深度参考 | 🧪 **Phase 2 已实现（[Unreleased]）** |
| **L3 · 顶层工作雷达** | 极薄的开场全局地图与向下指针 | `<project>/.smemory/MEMORY.md`（严格有界，默认 ≤120 行 / 6000 字） | 项目骨架 + 硬红线 + 当前主线 + 指向 L2/L1 的索引；供新会话开场快速建立视野 | 🧪 **Phase 1–2 已实现（[Unreleased]）** |

> 相比纯文本型 Native Memory，**L1 确定性账本**保证了两件关键事：**① 长尾细节永不因文档压缩而丢失**（淡出上层摘要的条目仍可由 `memory_search` 精准捞回）；**② 离线 Dreaming 有硬护栏**（L1 的 `protection=1/2` 锁与 `invalidated` 黑名单约束整合过程，不回滚人工意图、不复活过期结论）。

## 它不是什么

- **项目记忆保存在本地**。插件不提供云端同步或遥测。生成时，所用模型服务可能通过网络处理会话片段。
- **不是直接篡改你项目仓库的工具**：不修改项目源码、Git 历史或项目内 `AGENTS.md` / `CLAUDE.md`；受管宿主配置写入用户级目录并可逆还原。唯一可写的项目文件是 `.smemory/` 与在接入确认时可选追加一次 `.smemory/` 到 `.gitignore`。
- **不是脆弱的 Markdown 双向同步器**：不会把 SQLite 条目 1:1 投影成带锚点的 Markdown 再解析回填；未来 L2/L3 Markdown 均为 Dreaming 单向派生。
- **不是让模型自由写库的黑盒**：LLM 只产出候选 op，落库前必须通过 Schema 校验 + 确定性防回滚守卫。

---

## 快速上手

### 让 Agent 安装 Skill 并带你接入

可独立分发的 Agent Skill 在 [`skills/smarter-memory/`](skills/smarter-memory/)（单入口 `SKILL.md` + 按需读取的 `references/onboarding.md`、`configuration.md`、`memory.md`、`troubleshooting.md`）。把下面的委托语发给已有 Agent，未接入时即可开始：

> 请安装这个仓库里的 Smarter Memory Skill，检查我的环境，先说明影响，再带我完成接入。

Agent 读取 `smarter-memory setup options/inspect/check/plan --json` 的结构化选项与只读状态，和终端共用同一套模型、来源、计划、确认与取消语义；只有你明确确认计划后才应用宿主与项目变更。来源按宿主项目驱动并落到各自的项目目录，同目录多宿主共享一次项目配置；各宿主模块可独立授权；当前已选项目与以后新项目的启用策略分开。

### 1）接入真实 Codex / Antigravity（推荐，约 3 分钟）

```bash
# 方式 A：直接安装 npm 预发版（推荐）
npm install -g smarter-memory@alpha

# 方式 B：从源码构建
# git clone https://github.com/Void615/smarter-memory.git && cd smarter-memory
# npm install && npm run build && npm link

# 1. 进入你的项目目录，运行裸命令完成统一接入（需交互终端 TTY）
cd /path/to/your/project
smarter-memory                               # 首次：七阶段行式问答（了解 → 来源 → 模型 → 授权 → 策略 → 确认 → 执行验证）
                                             # 已接入：再次运行显示一屏项目状态（宿主/来源/模型/最近整理/计量/修复入口）
smarter-memory setup                         # 明确重新配置（已启用来源走增量，不重复冷启）

# 脚本/Agent 等非交互环境：裸命令只输出状态或引导说明，不读取输入、不阻塞
# 机器接口（确认前零写入零模型调用）：smarter-memory setup <subcommand> --json（options / inspect / check / plan / trial / apply）

# 2. 传统分步命令仍然可用（手动配置宿主/冷启/查看）
smarter-memory install --target all --dry-run
smarter-memory install --target all          # 也可只装 codex / antigravity / claude
smarter-memory doctor --target all           # 环境与安装自检
smarter-memory init                          # 写出 .smemory/config.yaml（9 页预设，可按需修改）
smarter-memory bootstrap --k 5               # 取最近 5 个历史会话逐页生成 L1 条目
smarter-memory pages                         # 先看有哪些页、每页做什么、各多少条
smarter-memory list                          # 查看已沉淀的条目
```

- **Codex 注意**：
  - 安装会增量写入 `~/.codex/hooks.json`（仅 `SessionStart`）、`~/.codex/config.toml` MCP 托管块、用户级 `~/.codex/AGENTS.md` 浅召回块（可加 `--no-agents-md` 关闭）以及 `~/.agents/skills/smarter-memory/{SKILL.md,references/*.md}`。
  - 首次接入后，运行一次 `codex` 并在 `/hooks` 中信任 `smarter-memory` 的 `SessionStart` 钩子。
- **Antigravity 注意**：
  - 安装为原生 Plugin 目录 `~/.gemini/config/plugins/smarter-memory/`（自包含 `plugin.json`、`hooks.json`、`mcp_config.json`、`rules/AGENTS.md` 与带 `references/` 资料的 `smarter-memory` Skill），不修改已有配置，重载/新开会话即可生效。
- **Claude Code 注意**：
  - 安装为 skills-directory plugin 目录 `~/.claude/skills/smarter-memory/`（`.claude-plugin/plugin.json`、`hooks/hooks.json`、`.mcp.json`、带 `references/` 资料的 `smarter-memory` Skill），自动加载、删目录即卸载；另在 `~/.claude/CLAUDE.md` 写可逆浅召回托管块（可加 `--no-agents-md` 跳过）。新开会话或 `/reload-plugins` 生效；生成通道默认 `claude -p`（`SMARTER_MEMORY_LLM=claude|auto`）。
- **本地模型通道**：无需另配 API Key。生成复用本机 `codex exec`（支持 OpenAI 登录及 `~/.codex/config.toml` 中配置的自定义本地网关/provider）、`agy -p` 或 `claude -p`（`SMARTER_MEMORY_LLM=codex|agy|claude|auto|mock`）；`doctor` / `status` / `setup` 会显示解析出的 provider 状态。
- **Windows 注意**：支持 PowerShell / Windows Terminal 直接运行（若 PowerShell 执行策略拦截 `npm.ps1`，改用 `npm.cmd`）；MSIX 版 Codex Desktop 内置的 `codex.exe` 会自动探测，无需手动加入 `PATH`。

### 2）一分钟离线体验（macOS / Linux，无需登录、不发任何请求）

```bash
git clone https://github.com/Void615/smarter-memory.git && cd smarter-memory
npm install && npm run build
bash scripts/demo.sh
```

脚本在 `/tmp/sm-demo.XXXXXX` 隔离目录中用 `MockRunner` 跑完 8 步全链路（`install → init + doctor → bootstrap → pages + list → search → edit 锁定 → SessionStart 异步捞取 → uninstall 还原`），不触碰真实 `~/.codex` 与 `~/.smarter-memory`。详见 [docs/quickstart.md](docs/quickstart.md)。

### 3）日常掌控与状态概览

在项目目录直接运行 `smarter-memory`：首次进入行式七阶段引导（确认前不写入文件、不调用模型，中途可取消；可选「先试试」单次提取）；接入后再次运行只显示一屏概览（宿主、来源启停、共用模型、最近整理、计量与修复入口，区分空闲、失败与未验证）。多项目接入按各自落点分别写入、生成与验证，不把不同目录的内容混在一起。修改配置用 `smarter-memory setup`。脚本或 Agent 使用同一套 `smarter-memory setup options|inspect|check|plan|trial|apply --json`。

```bash
smarter-memory pages                                   # 页目录（用途 / 字段 / active 条数）
smarter-memory list [--page convention] [--all]        # 列条目（--all 含 invalidated）
smarter-memory search <page> "关键词"                  # 页内检索（与 MCP memory_search 同源）
smarter-memory show <item_id>                          # 条目 + 页字段定义 + 完整 revisions
smarter-memory edit <item_id> --fields '{"rule":"…"}'  # 人工编辑 → protection=2
smarter-memory dream [--dry-run] [--force]            # 整合/预览 L2 wiki/*.md + L3 MEMORY.md
smarter-memory status | disable | enable
smarter-memory clear --yes                             # 仅清空当前项目数据
smarter-memory uninstall [--target all]                # 精确还原宿主配置与 Skill，保留项目记忆数据
```

---

## L1 默认 9 页预设

| 页 | id | 解决什么 | 业务字段 |
| --- | --- | --- | --- |
| **导航** | `nav` | 代码库结构、入口与运行方式 | `area` / `what` / `entry` / `howto` |
| **约定** | `convention` | 明说或隐性的规矩、边界、红线 | `rule` / `scope` / `why` |
| **避坑** | `pitfall` | 现象、根因、解法 | `symptom` / `cause` / `fix` / `where` |
| **动态** | `recent` | 近期改动、决策、做到哪、下一步 | `event` / `why` / `status` / `next` |
| **经验** | `experience` | 可复用做法：场景、做法、依据、边界 | `scene` / `practice` / `why` / `boundary` |
| **偏好** | `preference` | 人 / 团队的习惯、偏好、雷区 | `who` / `pref` / `apply` |
| **环境** | `environment` | 本机与工具链：路径、CLI、凭证位置、限制 | `item` / `fact` / `limit` |
| **指针** | `pointer` | 去哪儿看：文档、看板、链接、ID | `name` / `loc` / `when` |
| **术语** | `term` | 术语、缩写、内部系统名 | `term` / `meaning` / `alias` |

每页均带 `description`、`include` / `exclude` 收录边界与 0-LLM `signals` 门控正则，全部写在 `.smemory/config.yaml`（YAML，pages/fields 为 map），可自由增删页、改字段与 L2/L3 章节结构。详见 [docs/product.md](docs/product.md) 与 [docs/contracts.md](docs/contracts.md)。

## 30 秒看懂架构

```text
Codex / Antigravity / Claude Code SessionStart Hook ─► hook.js（只入队，Fail-open）─┐
Codex / Antigravity / Claude Code MCP (stdio) ─► mcp.js（4 工具 + 浅引导）─┼─► 单项目 Daemon（Unix Socket / Windows Named Pipe，懒启动，空闲 60s 退出）
CLI（薄客户端）───────────────► cli.js                         ─┘        │
                                                                         ▼
  <project>/.smemory/
    ├── config.yaml          L1 页 / 字段 / 规则 / 信号 / L2-L3 章节结构（单一来源）
    ├── memory.db            L1 SQLite 真源（items / revisions / sessions / jobs / metrics）
    ├── runtime/ · spool/    Daemon pid / log 与断连兜底队列
    ├── MEMORY.md   [Unreleased] L3 顶层工作雷达（Dreaming 单向派生，严格有界）
    ├── PINNED.md   [可选]       人类只写置顶红线（Dreaming 最高权威输入）
    └── wiki/*.md   [Unreleased] L2 主题知识表征（Dreaming 跨页综合，禁止镜像 L1 页）

  L1 生成：SessionStart 异步捞取历史会话 → Stage1 压缩 → 低信号门控 + 合并抽取 → applyOps 防回滚守卫
  L1 召回：同源浅引导 → memory_pages（页目录）→ memory_search（页内 0-LLM 词法）→ memory_add（主动新增）/ memory_edit（只编辑）
  LLM 通道：codex exec（stdin 传参，复用本地 provider） / agy -p / claude -p / mock
```

详见 [TECH_SPEC.md](TECH_SPEC.md)、[docs/architecture.md](docs/architecture.md)、[docs/contracts.md](docs/contracts.md) 与 [docs/decisions.md](docs/decisions.md)。

---

## 文档导航

| 想了解 | 看这里 |
| --- | --- |
| 产品 PRD：定位、L0–L3 分层模型、已落地能力与 L2/L3 Dreaming 规划 | [PRD.md](PRD.md) |
| 高层技术方案：多宿主/跨平台架构、L1 底座与 L2/L3 Dreaming 蓝图 | [TECH_SPEC.md](TECH_SPEC.md) |
| 产品口径速查：L1 9 页结构、F1–F7、边界与表述红线 | [docs/product.md](docs/product.md) |
| 实现级架构说明：组件、进程模型、生成/召回/守卫细节 | [docs/architecture.md](docs/architecture.md) |
| 接口契约：CLI、Hook、MCP、Daemon RPC、config.yaml、SQLite schema、环境变量 | [docs/contracts.md](docs/contracts.md) |
| 快速上手与排障：离线 demo / 裸命令引导 / Codex / Antigravity / Claude Code / 排障表 / 卸载清单 | [docs/quickstart.md](docs/quickstart.md) |
| 评测口径与运行手册（SWE-Bench-CL） | [docs/evaluation.md](docs/evaluation.md)、[eval/README.md](eval/README.md) |
| Agent Skill：单入口与按需参考资料（接入 / 配置 / 记忆 / 排障） | [skills/smarter-memory/](skills/smarter-memory/) |
| 设计决策记录（ADR D1–D27）、已知限制、未决问题 | [docs/decisions.md](docs/decisions.md) |
| 文档维护约定与发版规则 | [docs/maintenance.md](docs/maintenance.md) |
| 变更日志 | [CHANGELOG.md](CHANGELOG.md) |

## 现状与路线图

| 里程碑 | 状态 | 内容 |
| --- | --- | --- |
| **L1 底座与配置驱动结构** | ✅ 已落地 | 项目内 `.smemory/`、SQLite v2、9 页可配预设、`SessionStart` 异步捞取沉淀 DAG（合并抽取 + 低信号门控）、0-LLM 目录/页内召回、`memory_add` 主动新增与 `memory_edit` 只编辑、确定性防回滚守卫 |
| **[统一接入与会话生成](docs/superpowers/specs/2026-12-29-onboarding-design.md)** | ✅ 已交付（T01–T14） | 裸命令行式引导与单一 Skill 共用同一套选项与执行语义：按 Agent 选择来源、共用一个模型（本机 Agent 或直接 API）、逐模块授权与可选 Git 忽略、预览/试用/确认、跨宿主共享知识；旧全屏入口已移除。[查看任务与验收](docs/superpowers/plans/2026-12-29-onboarding.md) |
| **单一 Agent Skill 与终端引导** | ✅ 已落地 | `smarter-memory` 单入口 Skill（`references/` 按需读取 `onboarding` / `configuration` / `memory` / `troubleshooting`）；裸命令七阶段行式问答与日常一屏状态；`setup` 机器接口 |
| **多宿主适配与同源浅引导** | ✅ 已落地（Claude Code 在 `[Unreleased]`） | `src/adapters/` 支持 Codex + Antigravity 原生 Plugin + Claude Code skills-directory plugin 共享 `.smemory/memory.db`；MCP `initialize.instructions` / 规则块同源浅召回引导；`AgyRunner` / `ClaudeRunner` |
| **Windows 原生支持** | ✅ 已落地 | Named Pipe IPC、`src/platform.ts`、PowerShell Hook 语法、`codex exec` stdin 传参、MSIX Codex Desktop 自动探测、MCP annotations 与 `windows-latest` CI |
| **评测基础设施（`eval/`）** | ✅ 已落地 | SWE-Bench-CL 序列 + 本地 Codex provider 复用 + `none / native / smarter-memory` 三条件 + 离线 smoke 与单测 |
| **npm `@alpha` 发布** | ✅ `0.1.0-alpha.2` | 可通过 `npm install -g smarter-memory@alpha` 安装体验 |
| **L2/L3 Markdown 表征与 Dreaming** | 🧪 Phase 1–2 已实现（[Unreleased]） | 手动 `smarter-memory dream [--dry-run] [--force]` 与后台低频自动触发（`bootstrap` 后、`deposit` 达变更阈值）单向整合 L3 `MEMORY.md` 与 L2 `wiki/*.md`（支持 `PINNED.md`、确定性护栏与同源浅召回指引） |

**已验证**：
- `npm test` **192/192 通过**（29 个单测文件 176 项 + `e2e.test.ts` 16 步），GitHub Actions 覆盖 `ubuntu-latest` / `macos-latest` / `windows-latest` 三平台；
- Windows 11 真机实测通过（MSIX `codex.exe` + 自定义本地网关全链路多轮沉淀、召回、编辑与防回滚）；
- POSIX 离线演示 `bash scripts/demo.sh`、评测烟测 `npm run eval:smoke`（13/13）与评测单测 `npm run eval:test`（35/35）通过。

## FAQ

**会不会拖慢 Codex / Antigravity？**
唯一的钩子 `SessionStart` 只在新会话启动时异步入队捞取历史未沉淀会话，不输出任何上下文；失败一律 Fail-open（spool 落盘 + 懒启动）。召回是 Agent 主动调 MCP 工具的 0-LLM 词法检索，毫秒级返回。

**我的代码和会话内容会被发到哪里？**
不会发到我们的任何服务：无云端、无遥测。生成阶段复用你本机已配置的 `codex exec`（支持 OpenAI 登录与 `~/.codex/config.toml` 自定义本地网关/provider）或 `agy -p`，且以 `--ephemeral --disable hooks --sandbox read-only` 隔离执行。

**会修改我项目里的 `AGENTS.md` 或 `.gitignore` 吗？**
不会修改项目源码、Git 历史或项目级 `AGENTS.md`。统一接入默认询问是否把 `.smemory/` 加入 `.gitignore`（仅 Git 项目，保留已有规则且不重复追加；关闭则不写）。安装 Codex 时默认仅在**用户级** `~/.codex/AGENTS.md` 写入可逆的浅召回托管块（可传 `--no-agents-md` 关闭），Antigravity 写在独立 Plugin 目录 `rules/AGENTS.md`，Claude Code 写 `~/.claude/CLAUDE.md` 托管块，`uninstall` 全部精确还原。

**没装 Codex 或离线时还能用吗？**
召回、CLI、安装器、诊断都不依赖 LLM；也可以切换 `SMARTER_MEMORY_LLM=agy` / `claude` 使用 Antigravity CLI 或 Claude Code CLI，或设 `SMARTER_MEMORY_LLM=mock` 离线跑通全链路。

**数据存在哪？怎么完全删掉？**
项目数据全部在 `<project>/.smemory/`（`config.yaml`、`memory.db`、`runtime/`、`spool/`）；全局 `~/.smarter-memory/` 仅存 install manifest、disable 标志与 Skill 备份。执行 `smarter-memory uninstall --target all` 即可还原宿主配置；删掉项目下 `.smemory/` 即彻底清空该项目记忆。

**为什么现在只有 SQLite，未来又要加 Markdown？这不是走回头路吗？**
不是回头路，而是**分层分工**。早期已下线的方案是“把 SQLite 每条记录 1:1 渲染成带锚点的 Markdown 再双向回填”，既脆弱又没做抽象；新规划里的 L2 `wiki/*.md` 与 L3 `MEMORY.md` 是离线 Dreaming 对 L1 事实账本进行跨页综合与压缩后的**单向高层表征**——L1 负责长尾检索与防回滚护栏，L2/L3 负责人类直读与 Agent 开场全局视野，各司其职、互不替代。

**支持 Windows 吗？**
支持：Windows 使用 Named Pipe（`\\.\pipe\sm-<hash>`）、PowerShell Hook 调用语法（`& '...'`）、`codex exec` stdin 传 prompt，并自动探测 WindowsApps（MSIX）Codex Desktop 内置 `codex.exe`；当前仅 `eval/` 与 `scripts/demo.sh` 仍主要面向 POSIX。

## 开发与测试

```bash
npm install
npm run build
npm test            # 192 项：29 个单测文件（176 项）+ e2e.test.ts（16 步），约 6–15s
bash scripts/demo.sh # POSIX 离线演示
npm run eval:smoke  # 评测离线端到端（fixture + MockProvider，约 3s）
npm run eval:test   # 评测测试 35 项（数据/指标/本地 provider 配置/grader/端到端）
```

要求 Node ≥ 22.5（Windows PowerShell 若策略禁用 `npm.ps1`，请使用 `npm.cmd`）。测试全部在系统临时目录的独立 sandbox 中运行，不会读写真实的 `~/.codex`、`~/.gemini`、`~/.smarter-memory` 或用户项目。

## License

[MIT](LICENSE) © 2026 Yuxuan Yang (Void615)
