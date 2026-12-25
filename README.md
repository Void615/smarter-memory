# Smarter Memory

**给 Codex 的本地业务记忆层：轻触达 · 深可查 · 全溯源 · 防回滚。**

它把 Codex 会话里值得留下的项目事实，压成四类可编辑的记忆页——**导航 / 约定 / 避坑 / 动态**——在之后的会话里按需轻推或深查；所有写入都要过确定性守卫，agent 或人纠正过的结论**永远不会被回滚**。数据全部留在本机。

`TypeScript` · `Node ≥ 22.5` · `node:sqlite` · 零原生依赖 · 单 npm 包 · 全本地

> **状态**：v0.1.0 原型，M1–M3 已落地（底座、冷启与沉淀 DAG、在线消费与自愈），M4 评测基础设施已就绪（`eval/`，以 SWE-Bench-CL 为标准，本地 Codex config provider 与 `eval/` 统一复用，见 [eval/README.md](eval/README.md)），TUI 与一次性引导冷启已落地（见 [docs/tui.md](docs/tui.md)），并随 `install` 配套写入一份 Codex Agent Skill（见 [docs/quickstart.md](docs/quickstart.md)）。
> **npm 尚未发布**（发布暂缓）：请按下方「快速上手」从源码构建，或 `npm pack` 本地安装。

---

## 它是什么

- **记什么**：这个项目的业务事实与教训——代码导航、隐性约定、踩过的坑、近期决策。不记通用编程知识，不记个人偏好。
- **怎么用**：平时静默；会话开始给 ≤400 字摘要，相关文件/命令/报错出现时轻推 1–2 条；需要细节时由 Codex 调 `memory_search` 做三段深查。
- **怎么管**：SQLite 是真源，每类记忆同时是一份可读可改的 Markdown；手改即生效并锁定，agent 可纠偏但不可回滚，人可停用 / 清空 / 卸载。

## 它有什么不一样

| 特征 | 对你意味着什么 |
| --- | --- |
| **读路径 0-LLM，全 fail-open** | 5 个 Hook 只做本地读取 + 词法打分，默认预算 10–25 ms；daemon 挂了、库坏了、超时，一律静默放行，不拖慢也不弄坏 Codex 会话 |
| **三段式深查，不把整库塞进上下文** | 分类路由 → 条目定位（0-LLM）→ 仅歧义时 Judge 精排（阈值 0.35）；候选唯一或第一名领先 2 倍就短路，不调 LLM |
| **四类业务记忆，各管一件事** | `nav` 省摸排、`convention` 防违规、`pitfall` 防重复踩坑、`recent` 防断片；每类都有明确的收录/排除标准 |
| **SQLite 真源 + 可手改 Markdown** | 4 个 `.md` 直接打开就能看、能改；改完回填真源并锁定（`protection=2`），后续自动沉淀不得覆盖或作废 |
| **防回滚守卫** | agent 纠偏（`protection=1`）、人工修改（`2`）永不回滚；已作废条目不复活；悬空 update/invalidate 直接拒绝并计数 |
| **异步沉淀且省钱** | `Stop` 只入队，后台去抖 1.5 s；Stage1 确定性压缩（fixture 实测 ≥70%）→ 四类局部 DAG；无信号类别 0 次 LLM 调用 |
| **全链路溯源** | 每次变更进 `revisions`（动作/来源/会话/前后快照）；搜索结果每条带 `sources` |
| **零原生依赖、精确卸载** | 单个 TS 包 + Node 内置 `node:sqlite`；`install` 只往 `hooks.json` 与 `config.toml` 追加托管内容，`uninstall` 只移除自己的部分 |
| **复用本地 Codex provider** | 记忆生成与评测都不带独立 API key：产品通过 `codex exec` 复用 `~/.codex/config.toml`（含自定义网关 `[model_providers.*]` / `openai_base_url`）与 `auth.json`；`eval/` 为每条序列隔离 `CODEX_HOME` 时继承同一份本地配置 |
| **配套 Codex Agent Skill** | 仓库自带 `skills/smarter-memory/SKILL.md`，`install` 一并写到 `~/.agents/skills/smarter-memory/SKILL.md`：告诉 Codex 何时读摘要/轻推、何时 `memory_search` 深查、何时 `memory_mutate` 纠偏，以及如何引导你运行 TUI/doctor/status；卸载按 manifest 精确还原或清理 |
| **TUI + 一次性引导冷启** | `smarter-memory tui` 提供产品概述、首次引导（环境检查 → 选项目 → 一次性冷启）、四类记忆浏览/编辑/作废、深查检索、状态与维护；冷启只在首次引导中做一次，之后由 Stop Hook 增量沉淀 |

## 它不是什么

- **不是团队知识库 / 云服务**：单机、单用户、项目级隔离；不联网、无遥测。
- **不是替代 `AGENTS.md`**：指令文件写「规矩」（应该怎么做），Smarter Memory 记「事实与教训」（这个项目实际什么样）。
- **不是让模型自由写库的黑盒**：LLM 只产出候选 op，落库前必须通过 schema 校验 + 防回滚守卫；人可以通过 Markdown / CLI 直接接管。
- **不是 Codex 的 fork**：只是 hooks + MCP 两个薄壳和一份 Codex Agent Skill，卸载即还原；也不会改动 Codex 原生 memories 的行为。

---

## 快速上手

### 1）一分钟离线体验（不需要 Codex 登录、不发任何请求）

```bash
git clone https://github.com/Void615/smarter-memory.git && cd smarter-memory
npm install && npm run build
bash scripts/demo.sh
```

脚本在 `/tmp/sm-demo.XXXXXX` 的隔离目录里跑完 8 步：`install → doctor → bootstrap 四类沉淀 → list → search 深查 → 手改 Markdown 回填锁定 → 模拟 Hook 轻推 → show 溯源 + uninstall 还原`，不会碰你的 `~/.codex` 和 `~/.smarter-memory`。每一步的预期输出见 [docs/quickstart.md · 路径 A](docs/quickstart.md#路径-a离线-5-分钟体验mockrunner不发任何请求)。

### 2）接入真实 Codex（约 5 分钟）

```bash
# 在 smarter-memory 仓库根目录
npm link                        # 暴露 smarter-memory 命令（失败可用 alias sm="node $(pwd)/dist/cli.js"）
smarter-memory install --dry-run  # 先看会写入什么
smarter-memory install            # 写入 ~/.codex/hooks.json（5 个事件）+ config.toml 托管块 + Codex skill
smarter-memory doctor             # 自检：codex 登录、hooks、mcp、skill 等（11 项）

# 到你日常用 Codex 的项目目录
cd /path/to/your/repo
smarter-memory tui                # 推荐：首次引导（含一次性冷启）+ 记忆查看/管理/检索/状态/维护
# 或只用 CLI：
smarter-memory bootstrap          # 冷启：取最近 5 个会话沉淀四类记忆（--k N 可调）
smarter-memory list               # 看看它记住了什么
```

> 记忆生成不另配模型密钥：`doctor` / `status` / TUI 会显示从 `~/.codex/config.toml` 解析出的本地 provider、model、base_url 与鉴权方式；`codex exec` 子进程使用同一个 `CODEX_HOME`。

### 3）TUI 首次引导（冷启是一次的）

在项目目录运行 `smarter-memory tui`：首次启动进入四步引导（欢迎与产品概述 → 环境检查，含 skill，可按 `i` 修复 hooks/MCP/skill → 选择项目与最近 k 个会话 → 执行冷启并查看结果）。完成后写入引导标记；之后再打开 `tui` 直接进入主界面（`1` 概览 · `2` 记忆 · `3` 检索 · `4` 状态 · `5` 维护 · `?` 帮助），需要给别的项目补冷启时从 **5 维护 → 重新运行首次引导** 进入（只重置引导标记，不清记忆）。详见 [docs/tui.md](docs/tui.md)。

完成首次引导/冷启后，运行一次 `codex`，在 `/hooks` 里**信任一次** smarter-memory 的 5 个 Hook（Codex 的硬性要求；别忘了）。Codex 会自动发现用户级 `~/.agents/skills/smarter-memory/SKILL.md`，需要时按 `description` 隐式加载，也可显式用 `$smarter-memory` 调用。

验收：新会话开头出现 `<smarter-memory project="…">` 摘要（≤400 字）；提到相关文件/命令时出现 `<smarter-memory-hint>` 提示；让 Codex「用 memory_search 查一下…」能返回带 `sources` 的条目；结束会话等 2–3 秒，`smarter-memory status` 的 `deposits` +1。

完整步骤、预期输出与排障表：[docs/quickstart.md](docs/quickstart.md)。

### 4）日常掌控

```bash
# 看 / 改（改完自动回填并锁定；也可手动 sync）
ls ~/.smarter-memory/projects/*/                 # 01-navigation.md … 04-recent.md
$EDITOR ~/.smarter-memory/projects/<key>/03-pitfalls.md
smarter-memory sync

# 纠偏：人改 → protection=2；让 Codex 调 memory_mutate → protection=1
smarter-memory mutate <item_id> --action invalidate --reason "已重构，结论不成立"
smarter-memory show <item_id>                    # 条目 + 完整 revisions

# 掌控
smarter-memory status | disable | enable
smarter-memory clear --yes                       # 只清当前项目
smarter-memory uninstall                         # 还原 Codex 配置与 skill，保留记忆数据
```

---

## 四类记忆

| 页 | 文件 | 解决什么 | 收录 | 排除 |
| --- | --- | --- | --- | --- |
| **导航** `nav` | `01-navigation.md` | 新任务初期的代码摸排 | 模块职责边界、核心入口、关键主链路、常用构建/验证路径 | 大段源码摘抄、完整目录树、README 已有泛泛介绍 |
| **约定** `convention` | `02-conventions.md` | 遵守隐性规矩，少犯原则性错误 | 确认过的架构约束、数据与接口边界、业务特例、红线 | 通用个人风格、一次性临时口头要求 |
| **避坑** `pitfall` | `03-pitfalls.md` | 不重复踩坑与返工 | 已定位的故障根因、被验证走不通的方案、环境暗坑 | 未经验证的猜测、笔误、未收尾的排障流水账 |
| **动态** `recent` | `04-recent.md` | 跨会话衔接，不断片 | 近期改动背景、阶段性决策与取舍、待续工作 | 过期琐碎记录、已被推翻且无警示价值的旧状态 |

每条记忆 = 标题（≤120 字）+ 正文（≤600 字）+ 触发条件（`paths` / `commands` / `keywords` / `error_fingerprints`）+ 状态（active / invalidated）+ 保护级别（0 自动 / 1 agent 纠偏 / 2 人工）。完整口径见 [docs/product.md §6](docs/product.md#6-四类记忆产品口径)。

## 30 秒看懂架构

```
Codex hooks（5 事件）──► hook.js（0-LLM 薄壳）─┐
Codex MCP（stdio）   ──► mcp.js（2 个工具）   ─┼─► 单实例 daemon（Unix Socket，懒启动，空闲 60s 退出）
CLI（smarter-memory）/ TUI ───────────────────┘        │
                                  SQLite 真源 memory.db ◄┤► 4 个 Markdown 视图（手改回填 protection=2）
                                  consume：轻推打分 / 三段深查
                                  deposit：Stop 入队 → Stage1 压缩 → 四类局部 DAG → 守卫 apply
                                  llm：codex exec（复用本地 ~/.codex/config.toml provider）或 MockRunner
```

详解见 [docs/architecture.md](docs/architecture.md)；接口字段见 [docs/contracts.md](docs/contracts.md)；为什么这么设计见 [docs/decisions.md](docs/decisions.md)。

---

## 文档导航

| 想了解 | 看这里 |
| --- | --- |
| 产品口径：定位、目标用户、F1–F6、功能边界、交互契约、术语、表述红线 | [docs/product.md](docs/product.md) |
| 技术架构：组件、进程模型、数据模型、读写路径、防回滚守卫、Markdown 回填、成本四杠杆 | [docs/architecture.md](docs/architecture.md) |
| 接口契约：CLI、Hook、MCP、Daemon RPC、文件布局、SQLite schema、环境变量 | [docs/contracts.md](docs/contracts.md) |
| 快速上手：离线体验 / 接入真实 Codex / TUI 首次引导 / 日常掌控 / 排障 / 卸载清单 | [docs/quickstart.md](docs/quickstart.md) |
| TUI 与首次引导：产品概述、四步引导（一次性冷启）、5 个页面、键位、状态与边界 | [docs/tui.md](docs/tui.md) |
| 评测口径（产品侧）：3×3 矩阵（无 Memory / Codex Native / 本产品 × 效果/效率/成本）、指标、埋点映射、SOP | [docs/evaluation.md](docs/evaluation.md) |
| 评测运行手册（`eval/`）：SWE-Bench-CL 数据与 pin、provider 配置、三种条件、判分、CL 指标、离线 smoke | [eval/README.md](eval/README.md) |
| 设计决策（12 条 ADR）、已知限制、未决问题 | [docs/decisions.md](docs/decisions.md) |
| 文档维护：改代码同步映射、口径词表、发版与体检清单 | [docs/maintenance.md](docs/maintenance.md) |
| 变更日志 | [CHANGELOG.md](CHANGELOG.md) |

## 现状与路线图

| 里程碑 | 状态 | 内容 |
| --- | --- | --- |
| **M1 底座** | ✅ | 数据模型、SQLite 真源、daemon、Hook/MCP/CLI 外壳、安装器、四类记忆 |
| **M2 冷启与沉淀 DAG** | ✅ | `bootstrap`、Stage1 压缩、四类局部 DAG、防回滚守卫、Codex/Mock 双 Runner |
| **M3 在线消费与自愈** | ✅ | 5 个 0-LLM Hook、`memory_search` 三段深查、`memory_mutate`、Markdown 回填、计量 |
| **M4 评测基础设施** | ✅ 基础设施 | `eval/`：SWE-Bench-CL（8 序列 / 273 题，sha256 pin）+ 本地 Codex config / openai / anthropic / mock + `none / native / smarter-memory` 三条件 + command / swebench grader + 单遍与矩阵 CL 指标 + 报告；离线 smoke 通过（真实 LLM 实跑与官方 Docker 判分待外部条件，见 [eval/README.md](eval/README.md)） |
| **M5 TUI 与一次性引导** | ✅ | `smarter-memory tui`：产品概述、四步首次引导（环境检查 → 项目/k 选择 → 一次性冷启 → 结果）、记忆浏览/编辑/作废/同步、`memory_search` 深查、状态（本地 Codex provider/doctor/计量）、维护（安装/同步/重置引导/清空/停用）；引导完成态持久化，重置不清记忆 |
| **本地 Codex config 统一** | ✅ | 产品侧 `src/codex-config.ts` 解析本地 provider 并在 `doctor`/`status`/TUI 展示；`codex exec` 子进程显式继承 `CODEX_HOME`；`eval/` 隔离 `CODEX_HOME` 时继承本地 `config.toml` + `auth.json`，并支持 `provider.type=codex` 本地配置 provider（mini agent） |
| npm 发布 | ⏸ 暂缓 | 元数据与 `npm pack` 已就绪，等待发布凭证 |

**已验证**：`npm test` 45/45 通过（30 单测 + 15 步 E2E，新增 codex-config、TUI 渲染、onboarding 一次性引导生命周期、非 TTY 行为与 Codex skill 安装/还原）；`bash scripts/demo.sh` 在干净临时目录端到端通过；`npm run eval:smoke` 13/13 检查通过；`npm run eval:test` 35/35 通过（新增本地 Codex config 解析/合并/provider 测试）。

## FAQ

**会不会拖慢 Codex？**
读路径不调 LLM，Hook 预算默认 25/20/15/10/10 ms，超时或出错一律静默放行；慢操作（LLM 沉淀、Judge 精排）只发生在后台或用户主动深查时。

**我的代码和会话内容会被发到哪里？**
不会发到我们的任何服务：没有云端、没有遥测。唯一的外部调用是沉淀/精排时用你本机已登录的 `codex exec`（走你自己的 Codex 账号配额），且以 `--ephemeral --disable hooks --sandbox read-only` 隔离执行。

**没装 Codex 或用不了 LLM 时还能用吗？**
读路径、CLI、安装器都不依赖 LLM；`SMARTER_MEMORY_LLM=mock` 可离线跑通全链路（demo 即如此）。真实沉淀与 Judge 需要 `codex login`。

**daemon 挂了怎么办？**
Hook 每次都会尝试连接，失败就懒启动（最多等 2.5 s）；仍失败则本次跳过，`Stop` 会写 `spool/` 兜底，等 daemon 下次起来补沉淀。MCP 调用时会重新拉起 daemon。

**数据存在哪？怎么完全删掉？**
`~/.smarter-memory/`（`memory.db` + `projects/<key>/*.md` + 日志）。`smarter-memory uninstall` 还原 Codex 配置；再 `rm -rf ~/.smarter-memory` 与 `npm unlink -g smarter-memory` 即彻底清除。

**和 Codex 自带的 memories 冲突吗？**
共存、不替代。我们只在内部 `codex exec` 时显式 `--no-read-memories`（或 `-c features.memories=false`）避免递归与双重注入；不会修改原生 memories 的行为，也不碰 `AGENTS.md`。

**为什么不支持跨项目记忆 / 团队共享 / 向量检索？**
V1 有意把边界收在「本机、项目级、分类路由 + 词法打分 + 按需 LLM 精排」：避免 A 仓库约定污染 B、避免引入云与索引依赖、保证读路径 0-LLM 与可预测性。这些是规划项，见 [docs/decisions.md](docs/decisions.md) 的未决问题。

**支持 Windows 吗？**
v0.1.0 不支持（依赖 Unix Socket），面向 macOS / Linux。

## 开发与测试

```bash
npm install
npm run build
npm test            # 45 项：10 个单测文件（30 项）+ e2e.test.ts（15 步），约 18s
bash scripts/demo.sh
npm run eval:smoke  # 评测离线端到端（fixture + MockProvider，约 3s）
npm run eval:test   # 评测测试 35 项（数据/指标/本地 provider 配置/grader/端到端）
```

要求 Node ≥ 22.5。测试全部在 `/tmp` 的独立 sandbox 中运行，不会读写真实的 `~/.codex` 与 `~/.smarter-memory`。评测接入（`codex login` 或本地 `~/.codex/config.toml` 自定义网关 / 官方 SWE-bench 判分）见 [eval/README.md](eval/README.md)。

## License

[MIT](LICENSE) © 2026 Yuxuan Yang (Void615)
