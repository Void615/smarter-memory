# Smarter Memory

**给 Codex / Antigravity 的项目级结构化记忆层：配置驱动 · 页目录先看 · 页内检索 · 全溯源 · 防回滚。**

它把 Codex 会话里值得留下的项目事实，在**会话结束时**按项目内一份可配置的「页」结构（默认 9 页：导航 / 约定 / 避坑 / 动态 / 经验 / 偏好 / 环境 / 指针 / 术语）生成成**结构化条目**存进项目自己的 SQLite；之后的会话里，agent 通过 MCP 工具**先看页目录（有哪些页、每页做什么、有哪些字段、各多少条），再到具体页内检索**；所有写入都要过确定性守卫，agent 或人编辑过的内容**不会被自动沉淀回滚**。数据、配置、产物全部留在项目目录里。

`TypeScript` · `Node ≥ 22.5` · `node:sqlite` · 零原生依赖 · 单 npm 包 · 全本地

> **状态**：`0.1.0-alpha.2`（alpha 预发版）：SQLite 结构化条目 + 项目级 `.smemory/config.json` 结构预设 + 仅保留 Stop 生成钩子 + 页目录 → 页内检索召回 + 只编辑不新增/不直删的反馈工具 + Codex / Antigravity 双宿主适配器；TUI 为左导航树 + 右内容（记忆 / 生成记录 / 状态 / 运维）。旧 v0.1 的 Markdown 投影与 5 事件注入已下线（见 [CHANGELOG.md](CHANGELOG.md)）。
> **安装**：`npm install -g smarter-memory@alpha`（或从源码 `npm install && npm run build && npm link`）。

---

## 它是什么

- **记什么**：L1（第一级）结构化条目，按「页」组织，每页有自己的业务字段。默认 9 页覆盖代码库知识、协作约定、避坑、近期动态、可复用经验、用户偏好、环境事实、外部指针、术语。
- **怎么生成**：`Stop` 钩子只做一件事——把刚结束的 session 入队；daemon 异步执行 Stage1 确定性压缩 → 按配置逐页信号门控 → `extract`（必要时 `reconcile`）→ 守卫 `applyOps`。**生成后的第一形态就是这些条目**，之后的整合（dreaming / 文档形态 memory）都基于它。
- **怎么召回**：不做 hook 强制注入。agent 通过 3 个 MCP 工具使用记忆：`memory_pages`（页目录：用途 / 字段 / 条数）→ `memory_search`（指定页内词法检索，0-LLM）→ `memory_edit`（核对后只编辑已有条目）。
- **怎么管**：CLI 与 TUI 都是薄客户端；`edit` 改条目即锁定（`protection=2`），通过 MCP 纠偏为 `1`，后续自动沉淀不得覆盖或复活已作废条目。

## 它有什么不一样

| 特征 | 对你意味着什么 |
| --- | --- |
| **结构是可配置的初版预设** | 9 页 × 各自业务字段都写在 `.smemory/config.json`，生成 prompt、输出 schema、字段校验、信号门控全部从这份配置派生（单一来源）；加一页 / 改字段 / 改 prompt 不用改引擎 |
| **条目 = 控制字段 + 业务字段** | 控制字段（`id/page/status/protection/version/use_count/时间戳`）由引擎维护；业务字段（如约定页的 `rule/scope/why`）由页定义声明，LLM 输出与编辑都必须落在声明字段内 |
| **生成只用 1 个钩子** | 只有 `Stop`（会话结束入队），读路径完全 0-LLM、零注入、默认不写 `AGENTS.md` 等指令文件；daemon 挂了就 spool 落盘、懒启动补沉淀 |
| **先看页目录，再页内检索** | `memory_pages` 告诉 agent 有哪些页、每页做什么与字段；`memory_search` 必须指定页，0-LLM 词法打分（标题 / 字段），不做复杂语义路由与跨页混检 |
| **反馈只能编辑** | `memory_edit` 只改已有 active 条目的 title/fields；不新增、不删除、不直接作废；invalidated 条目拒绝编辑 |
| **防回滚守卫** | agent 纠偏（`protection=1`）、人工修改（`2`）不被自动沉淀覆盖；已作废条目不复活；同名无保护 create 降级为 merge；守卫命中进 trace |
| **全链路溯源** | 每次变更进 `revisions`（动作 / 来源 / 会话 / 前后快照）；`show` 可看条目字段定义与完整修订 |
| **项目内稳定目录** | `<project>/.smemory/` 存 `config.json`、`memory.db`、`runtime/`、`spool/`；不管项目是不是 git 仓库，不修改 `.gitignore` |
| **多宿主适配器（Codex + Antigravity）** | `src/adapters/` 抽象控制面差异：Codex 走 Stop Hook + `config.toml` + `~/.codex/AGENTS.md` 托管块 + 双 skill；Antigravity 走原生 Plugin（`~/.gemini/config/plugins/smarter-memory/`，内含 `plugin.json` / `hooks.json` / `mcp_config.json` / `rules/AGENTS.md` / `skills/`）；同一项目共享 `.smemory/memory.db` |
| **浅召回引导 + 运维闭环 SOP** | MCP `initialize.instructions`、`~/.codex/AGENTS.md` 托管块与 Antigravity `rules/AGENTS.md` 共享同一份精炼召回规则；`skills/smarter-memory-ops/SKILL.md` 提供从零到环境 Ready 的双路径 SOP（npm 包 + `git clone` 本地构建） |
| **生成通道复用本地 CLI** | `SMARTER_MEMORY_LLM=codex\|agy\|mock\|auto`：复用本机 `codex exec`（`~/.codex/config.toml`）或 `agy -p --json-schema`，也可 `mock` 离线跑通 |
| **配套 2 个 Codex Agent Skill** | `skills/smarter-memory/SKILL.md`（使用：`memory_pages → memory_search → memory_edit`）与 `skills/smarter-memory-ops/SKILL.md`（运维：CLI、调整 `.smemory/config.json`、排障），随 `install` 写到 `~/.agents/skills/<name>/SKILL.md`，卸载按 manifest 精确还原或清理 |
| **TUI + 一次性引导冷启** | `smarter-memory tui`：四步首次引导；主界面为左导航树 + 右内容（记忆浏览与行内编辑、`/` 页内或跨页检索、生成记录 trace、状态自检、运维） |

## 它不是什么

- **不是团队知识库 / 云服务**：单机、单用户、项目级隔离；不联网、无遥测。
- **不是替代 `AGENTS.md` / `CLAUDE.md`**：v0.2 只做结构化条目；整合后的 Markdown/文档形态 memory 是后续阶段的话题，一期不产出、不做条目到 Markdown 的投影。
- **不是让模型自由写库的黑盒**：LLM 只产出候选 op，落库前必须通过 schema 校验 + 防回滚守卫。
- **不是 Codex 的 fork**：只是 1 个 Stop hook + MCP 两个薄壳和一份 Skill，卸载即还原；不改 Codex 原生 memories。

---

## 快速上手

### 1）一分钟离线体验（不需要 Codex 登录、不发任何请求）

```bash
git clone https://github.com/Void615/smarter-memory.git && cd smarter-memory
npm install && npm run build
bash scripts/demo.sh
```

脚本在 `/tmp/sm-demo.XXXXXX` 的隔离目录里跑完 8 步：`install → init + doctor → bootstrap 逐页生成 → pages + list → search 页内检索 → edit 人工锁定 → Stop 入队异步沉淀 → uninstall 还原`，不会碰你的 `~/.codex` 和 `~/.smarter-memory`。预期输出见 [docs/quickstart.md · 路径 A](docs/quickstart.md)。

### 2）接入真实 Codex（约 5 分钟）

```bash
# 在 smarter-memory 仓库根目录
npm link                          # 暴露 smarter-memory 命令（失败可用 alias sm="node $(pwd)/dist/cli.js"）
smarter-memory install --dry-run  # 先看会写入什么
smarter-memory install            # 写入 ~/.codex/hooks.json（仅 Stop）+ config.toml MCP 托管块 + 2 个 Codex skill
smarter-memory doctor             # 自检：codex 登录、hooks、mcp、skill、项目配置等

# 到你日常用 Codex 的项目目录
cd /path/to/your/project
smarter-memory init               # 写出 .smemory/config.json（9 页预设；首次生成也会自动写）
smarter-memory tui                # 推荐：首次引导（含一次性冷启）+ 查看/检索/编辑
# 或只用 CLI：
smarter-memory bootstrap --k 5    # 冷启：取最近 5 个会话逐页生成 L1 条目
smarter-memory pages              # 先看有哪些页、每页做什么
smarter-memory list               # 看看它记住了什么
```

> 记忆生成不另配模型密钥：`doctor` / `status` / TUI 显示从 `~/.codex/config.toml` 解析出的本地 provider、model、base_url 与鉴权方式；`codex exec` 子进程复用同一个 `CODEX_HOME`。

### 3）TUI 首次引导（冷启是一次的）

在项目目录运行 `smarter-memory tui`：首次启动进入四步引导（欢迎与产品概述 → 环境检查，可按 `i` 修复 hooks/MCP/skill → 选择项目与最近 k 个会话 → 执行冷启并查看结果）。完成后写入引导标记，之后打开 `tui` 直接进主界面：左侧导航树有四个入口（记忆 + 9 页目录、生成记录、状态、运维），右侧随选择切换；键位只有一套——`↑↓` 选择 · `Enter` 进入 · `Esc` 返回 · `Tab` 切焦点 · `/` 检索 · `e` 行内编辑 · `?` 帮助 · `q` 退出。详见 [docs/tui.md](docs/tui.md)。

完成首次引导/冷启后，运行一次 `codex`，在 `/hooks` 里**信任一次** smarter-memory 的 Stop 钩子（Codex 的硬性要求）。

验收：新会话里让 Codex 调 `memory_pages` 能看到 9 页目录；`memory_search` 指定页能查到条目；结束会话等 2–3 秒，`smarter-memory status` 的 `deposits` +1。

### 4）日常掌控

```bash
smarter-memory pages                                   # 页目录（用途 / 字段 / active 条数）
smarter-memory list [--page convention] [--all]        # 列条目（--all 含 invalidated）
smarter-memory search <page> "关键词"                  # 页内检索（与 MCP memory_search 同一实现）
smarter-memory show <item_id>                         # 条目 + 页字段定义 + 完整 revisions
smarter-memory edit <item_id> --fields '{"rule":"…"}'  # 人工编辑 → protection=2
smarter-memory status | disable | enable
smarter-memory clear --yes                             # 只清当前项目数据
smarter-memory uninstall                               # 还原 Codex 配置与 skill，保留项目记忆数据
```

---

## 9 页默认预设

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

每页还带 `description`（做什么）、`include` / `exclude`（收录边界）、`signals`（0-LLM 门控正则）；这些全部写在 `.smemory/config.json`，可自由增删页、改字段、改 prompt。完整口径见 [docs/product.md](docs/product.md)。

## 30 秒看懂架构

```
Codex Stop hook ──► hook.js（只入队，无输出）─┐
Codex MCP（stdio，3 工具）──► mcp.js          ─┼─► 单项目 daemon（Unix Socket，懒启动，空闲 60s 退出）
CLI / TUI ────────────────────────────────────┘        ├─► 单项目 daemon（Unix Socket / Windows Named Pipe，懒启动，空闲 60s 退出）
                              <project>/.smemory/ ├─ config.json（页 / 字段 / 规则 / prompt）
                                                         ├─ memory.db（items / revisions / sessions / jobs / metrics）
                                                         └─ runtime/ · spool/
      生成：Stop 入队 → Stage1 压缩 → 逐页信号门控 → extract(→reconcile) → 守卫 apply
      召回：memory_pages（页目录）→ memory_search（页内词法）→ memory_edit（只编辑）
      llm：codex exec（复用本地 ~/.codex/config.toml provider）或 MockRunner
```

详解见 [docs/architecture.md](docs/architecture.md)；接口字段见 [docs/contracts.md](docs/contracts.md)；为什么这么设计见 [docs/decisions.md](docs/decisions.md)。

---

## 文档导航

| 想了解 | 看这里 |
| --- | --- |
| 产品口径：定位、9 页结构、条目控制/业务字段、边界、表述红线 | [docs/product.md](docs/product.md) |
| 技术架构：组件、进程模型、生成链路、召回链路、守卫、目录布局 | [docs/architecture.md](docs/architecture.md) |
| 接口契约：CLI、Stop Hook、MCP、Daemon RPC、config.json、SQLite schema、环境变量 | [docs/contracts.md](docs/contracts.md) |
| 快速上手：离线体验 / 接入真实 Codex / TUI 首次引导 / 排障 / 卸载 | [docs/quickstart.md](docs/quickstart.md) |
| TUI 与首次引导：产品概述、四步引导、页面、键位 | [docs/tui.md](docs/tui.md) |
| 评测口径与运行手册 | [docs/evaluation.md](docs/evaluation.md)、[eval/README.md](eval/README.md) |
| 设计决策（ADR）、已知限制、未决问题 | [docs/decisions.md](docs/decisions.md) |
| 文档维护约定 | [docs/maintenance.md](docs/maintenance.md) |
| 变更日志 | [CHANGELOG.md](CHANGELOG.md) |

## 现状与路线图

| 里程碑 | 状态 | 内容 |
| --- | --- | --- |
| **M1 底座** | ✅ v0.1 | 数据模型、SQLite、daemon、Hook/MCP/CLI 外壳、安装器 |
| **M2 冷启与沉淀 DAG** | ✅ v0.1 | `bootstrap`、Stage1 压缩、逐页 DAG、防回滚守卫、Codex/Mock 双 Runner |
| **M4 评测基础设施** | ✅ | `eval/`：SWE-Bench-CL + 本地 Codex config / openai / anthropic / mock + 三条件 + grader + 指标 + 离线 smoke |
| **M5 TUI 与一次性引导** | ✅ v0.2.2 | 四步首次引导；左树 + 右内容四入口（记忆 / 生成记录 / 状态 / 运维）、行内编辑、页内与跨页检索 |
| **v0.2 口径重构** | ✅ | 配置驱动 9 页预设；控制字段/业务字段；项目内 `.smemory/`；仅 Stop 生成；页目录→页内检索；只编辑反馈；下线 Markdown 投影与注入 hook（详见 CHANGELOG） |
| **L1 → 整合文档形态 memory（dreaming）** | 🔜 后续 | 形态未定；一期不预设、不产出 Markdown 文档记忆 |
| npm 发布 | ⏸ 暂缓 | 元数据与 `npm pack` 就绪，等待发布凭证 |

**已验证**：`npm test` 57/57 通过（含 Windows 平台原语单测、Antigravity 适配器 / `AgyRunner` / `AGENTS.md` 托管块 / MCP `instructions`）；`bash scripts/demo.sh` 端到端通过；`npm run eval:smoke` 13/13；`npm run eval:test` 35/35。

## FAQ

**会不会拖慢 Codex？**
唯一的钩子 `Stop` 只把 payload 交给 daemon 入队，不输出任何内容；失败一律 fail-open（spool + 懒启动）。召回是 agent 主动调 MCP 工具，0-LLM 词法检索。

**我的代码和会话内容会被发到哪里？**
不会发到我们的任何服务：没有云端、没有遥测。唯一的外部调用是生成时用你本机已登录的 `codex exec`（走你自己的 Codex 账号配额），且以 `--ephemeral --disable hooks --sandbox read-only` 隔离执行。

**没装 Codex 或用不了 LLM 时还能用吗？**
召回、CLI、安装器、TUI 都不依赖 LLM；`SMARTER_MEMORY_LLM=mock` 可离线跑通生成与全链路（demo 即如此）。

**数据存在哪？怎么完全删掉？**
`<project>/.smemory/`（`config.json`、`memory.db`、`runtime/`、`spool/`）；全局 `~/.smarter-memory/` 只放 install manifest、disable 标志与 skill 备份。`smarter-memory uninstall` 还原 Codex 配置；删项目目录下的 `.smemory/` 即清掉该项目记忆。

**和 Codex 自带的 memories 冲突吗？**
共存、不替代。内部 `codex exec` 时显式 `--disable hooks` 并关闭 Codex memories（`--no-read-memories` 或 `-c features.memories=false`），不碰 `AGENTS.md`。

**为什么不做 hook 注入 / Markdown 文档记忆？**
一期先让「生成后的第一形态（结构化条目）」稳定：不固化通用字段（不要置信度 / 生效条件之类功能预设），不预设文档整合形态；等上下文结构稳定后再考虑强制注入与整合文档。

**支持 Windows 吗？**
支持：macOS / Linux 使用 Unix Socket，Windows 使用 Named Pipe（`\\.\pipe\sm-<hash>`）；`codex exec` 通过 stdin 传 prompt 避开命令行长度限制，并自动探测 WindowsApps（MSIX）Codex Desktop 内置 `codex.exe`；`eval/` 评测脚本仍主要面向 POSIX。

## 开发与测试

```bash
npm install
npm run build
npm test            # 44 项：9 个单测文件（29 项）+ e2e.test.ts（15 步），约 30s
bash scripts/demo.sh
npm run eval:smoke  # 评测离线端到端（fixture + MockProvider，约 3s）
npm run eval:test   # 评测测试 35 项（数据/指标/本地 provider 配置/grader/端到端）
```

要求 Node ≥ 22.5。测试全部在 `/tmp` 的独立 sandbox 中运行，不会读写真实的 `~/.codex`、`~/.smarter-memory` 或用户项目。

## License

[MIT](LICENSE) © 2026 Yuxuan Yang (Void615)