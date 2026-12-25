# 文档维护指南

> 这份文档解决两件事：**改代码时该同步改哪篇文档**，以及**写新文档时该遵守什么口径**。
> 原则：**一处口径、一处事实**。同一事实只在一篇文档里写全，其它地方只链接，不复制。

## 1. 文档地图与职责

| 文档 | 角色 | 权威范围 | 主要读者 |
| --- | --- | --- | --- |
| [README.md](../README.md) | 入口摘要 | 一句话定位、特征速览、快速上手入口、文档导航、FAQ | 第一次来的人 |
| [docs/product.md](./product.md) | **产品口径权威** | 定位、目标用户、F1–F6、边界/非目标、四类记忆、交互契约、真相优先级、术语、表述红线 | 产品/文档/评测/对外沟通 |
| [docs/architecture.md](./architecture.md) | 技术架构 | 组件、进程模型、数据模型、读写路径、守卫、同步、LLM 通道、成本杠杆、代码结构、限制、扩展点 | 维护者、二次开发者 |
| [docs/contracts.md](./contracts.md) | 接口契约 | CLI、Hook、MCP、Daemon RPC、文件布局、SQLite schema、环境变量、错误码、默认常量 | 调用方、测试、维护者 |
| [docs/quickstart.md](./quickstart.md) | 上手与排障 | 3 条路径、可复制命令、预期输出、排障表、卸载清单 | 首次使用者、遇到问题的人 |
| [docs/tui.md](./tui.md) | TUI 与首次引导 | 产品概述、四步首次引导（一次性冷启）、5 个页面、键位、状态与边界、与 CLI/Hook/MCP 的关系 | 使用者、维护者 |
| [docs/evaluation.md](./evaluation.md) | 评测口径 | 3×3 矩阵、指标定义、埋点映射、实验 SOP、报告模板 | 做评测/验收的人 |
| [eval/README.md](../eval/README.md) | 评测运行手册（权威） | `eval/` 的 CLI 命令、配置字段、SWE-Bench-CL 数据 pin、三种条件、判分命令、指标实现口径、已验证/未验证清单 | 跑评测、接 provider、验收 M4 的人 |
| [docs/decisions.md](./decisions.md) | 决策记录 | ADR（背景/决策/理由/代价/替代）、已知限制、未决问题 | 维护者、reviewer |
| [docs/maintenance.md](./maintenance.md) | 维护约定 | 本文件：改代码同步映射、口径词表、发版与体检清单 | 维护者 |
| [CHANGELOG.md](../CHANGELOG.md) | 变更日志 | 按版本记录 Added/Changed/Fixed/Removed | 使用者、维护者 |
| [scripts/demo.sh](../scripts/demo.sh) | 可执行快速上手 | 路径 A 的自动化实现（改 CLI/输出格式时需同步验证） | 首次使用者、CI |

## 2. 改代码 → 必改文档对照表

改完代码提交前，对照下表把对应文档一起改掉（**同一 commit**；纯内部重构且外部行为不变除外）。

| 改动类型 | 必改 | 可能连带 |
| --- | --- | --- |
| 新增/改名/改参数的 CLI 命令 | `contracts.md §1`、`README.md` CLI 速查（若变了） | `quickstart.md` 对应命令、`scripts/demo.sh` |
| 改 Hook 事件/预算/stdin 字段/输出格式 | `contracts.md §2`、`architecture.md §5.1` | `product.md §7.1`（若行为口径变了） |
| 改 MCP 工具/schema/错误文本 | `contracts.md §3` | `product.md §7.2/7.4` |
| 新增/改 Daemon RPC | `contracts.md §4` | `architecture.md §2/3` |
| 改 TUI 页面/键位/首次引导流程 | `docs/tui.md`、`docs/contracts.md §1/§4` | `docs/product.md`（F1/F6 与 §7.5）、`README.md` 快速上手、`quickstart.md` B6 |
| 改本地 Codex 配置解析/继承（`codex-config.ts`、`eval/lib/codex-config.mjs`） | `architecture.md §9`、`contracts.md §4/§7` | `eval/README.md §3`、`docs/product.md §5.1`、`docs/evaluation.md` |
| 改 DB 表/列/Schema 版本 | `contracts.md §6`（含迁移说明） | `architecture.md §4` |
| 改环境变量/默认值 | `contracts.md §7/§9`、`architecture.md` 引用处 | `quickstart.md` 排障表 |
| 改守卫规则/状态机 | `product.md §7.4/§8`、`architecture.md §7` | `decisions.md`（若改变决策，新增 ADR） |
| 改搜索/推送算法（路由、权重、阈值、短路） | `architecture.md §5`、`contracts.md §9` | `product.md §7.1/7.2`、`evaluation.md` 指标口径 |
| 改沉淀流程（Stage1/DAG/提示词） | `architecture.md §6`、`product.md §7.3` | `decisions.md`、`evaluation.md` |
| 改 Markdown 锚点/回填规则 | `architecture.md §8`、`contracts.md §5` | `quickstart.md` C1 说明 |
| 改安装器/manifest/卸载行为 | `architecture.md §1`、`quickstart.md` 路径 B/卸载清单 | `contracts.md §1` |
| 改产品定位/边界/F 编号/非目标 | **先改 `product.md`**，再同步 `README.md` 摘要 | `decisions.md`（若属架构取舍） |
| 改版本号 | `package.json`、`src/version.ts`、`CHANGELOG.md` | `README.md` 状态行、`docs/*` 顶部“适用版本” |
| npm 发布状态变化 | `README.md`、`quickstart.md` 顶部说明 | `product.md §13` 表述红线 |
| 新增脚本（如 `scripts/demo.sh`、`eval/cli.mjs`） | `docs/README.md`（地图）、`eval/README.md`（若属 eval） | `quickstart.md`、`.gitignore` 检查 |
| 改 `eval/`（CLI 子命令、config 字段、provider/grader、指标定义、数据集 pin） | **`eval/README.md`**（命令与口径）、`docs/evaluation.md §7` | `README.md` 路线图/已验证数字、`CHANGELOG.md`、`.gitignore` |
| 改 `eval/` 下测试数量或 smoke 检查项 | `eval/README.md §10`、`README.md` 已验证、`docs/evaluation.md §7` | `maintenance.md §5` 清单数字 |

## 3. 口径词表（写文档必须统一）

| 统一说法 | 不要写 | 备注 |
| --- | --- | --- |
| 业务记忆 / 四类记忆页 | 「知识库」「大脑」「长期记忆库」 | 避免暗示 RAG/训练 |
| 轻推（push） | 「注入」「弹提示」混用 | 特指 Hook 写 `additionalContext` |
| 摘要（digest） | 「冷启动摘要」混用 | 专指 SessionStart 块（≤400 字） |
| 深查 / 三段深查 | 「向量检索」「RAG」 | 分类路由 → 词法定位 → 短路/精排 |
| 沉淀 | 「学习」「训练」「入库」 | 指 Stage1 + 局部 DAG + 守卫 apply |
| 纠偏（mutate） | 「修改记忆」笼统说法 | 区分 agent 纠偏（protection=1）与人工（2） |
| 守卫（guard）/ 防回滚 | 「防冲突」等 | 三种码：`blocked_protected` / `blocked_resurrect` / `missing_item` |
| 回填（sync） | 「导入」「刷新」 | 指 Markdown 手改检测 → SQLite → 锁定 |
| 冷启（bootstrap） | 「初始化」 | 默认最近 k=5 个会话；产品口径是「首次引导中的一次性过程」，CLI 保留自动化入口 |
| 首次引导（onboarding） | 「新手教程」 | `tui` 首次启动的四步引导；完成态存 `meta`，之后不再自动进入 |
| 本地 Codex provider | 「自带模型通道」 | 指 `~/.codex/config.toml` 声明的模型通道（含自定义 `[model_providers.*]` 网关）；产品与 eval 都复用它 |
| 特征编号 **F1–F6** | 自定义编号 | 全仓与 PRD 一致，不得重排 |
| 项目（project） | 「工作区」「仓库」 | `project_key = p_<sha1[:10]>` 或 `p_default` |

**称呼**：产品名统一写 `Smarter Memory`（代码/命令为 `smarter-memory`）。版本状态统一写「v0.1.0 原型（M1–M3 已落地，M4 评测基础设施已就绪，TUI 与一次性引导、本地 Codex provider 统一已落地）」。测试相关数字统一写「`npm test` 45 项、eval 测试 35 项、smoke 13 项检查」（改测试后同步）。

## 4. 写作规范

1. **结论先行**：每篇开头一段讲清「这篇是什么、给谁看、边界在哪」。
2. **可复制**：命令块必须能在干净环境直接粘贴运行；涉及占位符用 `<item_id>` / `<project_key>`。
3. **不重复事实**：默认值、字段名、权重数字只在 `contracts.md` / `architecture.md` 出现一次；其它文档引用时写「见 contracts.md §7」。
4. **数字必须可验证**：如「45 项测试」「压缩率 ≥70%」「15 步 E2E」要与 `npm test` 当前结果一致；改测试后同步改文档。
5. **区分事实与规划**：未实现的内容标「规划」；不写「支持」而实际没有的能力。
6. **对外表述守住 `product.md §13` 红线**。
7. **ADR 不改史**：推翻旧决策时新增一条并写明 `Supersedes Dx`，旧条目保留。

## 5. 发版检查单（发版前逐项打勾）

- [ ] `npm test` 全绿（当前 45 项）；`bash scripts/demo.sh` 跑通；`npm run eval:smoke`（13 项检查）与 `npm run eval:test`（35 项）全绿
- [ ] `package.json` 版本号、`src/version.ts`、`CHANGELOG.md` 三处一致
- [ ] `npm pack --dry-run` 检查产物包含 `dist/`、`docs/`、`scripts/`、`README.md`、`CHANGELOG.md`、`LICENSE`（`files` 已包含 docs 与 scripts，保证 npm 页面上的相对链接可打开；`eval/` 有意不入包，随 GitHub 仓库分发）
- [ ] README 状态行、quickstart 的安装方式（源码 / npm）与事实一致
- [ ] npm 发布（用户确认后）：`npm publish --registry=https://registry.npmjs.org`（本机需先 `npm login` 或提供 token；当前**发布暂缓**）
- [ ] 打 tag 并推送：`git tag vX.Y.Z && git push origin main --tags`
- [ ] 发布后在 GitHub Releases 填 CHANGELOG 摘要

## 6. 文档体检清单（每个里程碑/季度做一次）

- [ ] **准确性**：随机抽 5 条文档声明，对照代码/CLI 实测（命令能跑、数字对得上）
- [ ] **完整性**：`contracts.md` 是否覆盖全部 CLI 子命令、全部 env、全部 RPC；`product.md` 是否有新的功能点未入 F 表
- [ ] **可上手**：让没看过项目的人（或同事实测）只按 `README.md` + `quickstart.md` 走通路径 A/B 是否卡住
- [ ] **一致性**：术语是否统一（§3 词表）；各处引用链接是否有效
- [ ] **时效**：`README.md` 的状态行、`已知限制`、`未决问题` 是否还成立
- [ ] **可维护性**：本文件 §2 的映射表是否覆盖本轮改动
- [ ] 体检结论写入当次 commit message 或 `docs/README.md` 的「文档体检记录」

## 7. 文档体检记录

| 日期 | 结论 / 主要改动 |
| --- | --- |
| 2026-12-25 | 首次体检：仓库此前只有 35KB 单文件 README，缺产品口径、快速上手、契约、评测、决策与维护约定。拆分为本目录 7 篇专题 + 索引（`docs/README.md`）+ CHANGELOG + `scripts/demo.sh`；修正 3 处与实现不符的表述：① README 把未发布的 `npm install -g smarter-memory` 当主路径 → 改为源码构建并标注未发布；② `SMARTER_MEMORY_LLM=auto` 并非按可用性回落 → 明确「当前与 codex 同路径」；③ `SMARTER_MEMORY_DEBUG` 标注为预留（代码未消费）。 |
| 2026-12-25 | 第二轮体检（M4 评测落地）：新增 `eval/` 与 `eval/README.md`（评测运行手册，权威）；同步 README 状态行/导航/路线图/已验证数字、`docs/evaluation.md` 状态与 §7、文档地图与改代码映射表（新增 eval 行）、发版清单（增加 `eval:smoke` / `eval:test`）、`.gitignore`（`eval/.cache/`、`eval/runs/`、Python 缓存）、`package.json` 脚本。 |
| 2026-12-25 | 第四轮（Codex Skill 配套）：新增 `skills/smarter-memory/SKILL.md`；`install/uninstall/doctor/TUI` 接入 skill 状态与可逆安装；`package.json.files`、demo 隔离、README/docs 全量同步；测试 `npm test` 45 项。 |
| 2026-12-25 | 第三轮（TUI + 本地 Codex provider 统一）：新增 `docs/tui.md`，补齐 `docs/tui.md` 的引导一次性冷启口径、5 页面/键位/状态边界；同步 README 状态/特征/快速上手/路线图/数字、`product.md`（F1/F6/边界/§7/§11/术语）、`quickstart.md`（B4/B6）、`architecture.md`（§3.1/§9/§11–12）、`contracts.md`（CLI/RPC/文件/env/metrics/meta）、`evaluation.md` 与 `eval/README.md`（本地 Codex config 继承与 `provider.type=codex`）、`decisions.md`（D13/D14）；测试 `npm test` 42 项、`eval:test` 35 项、`eval:smoke` 13 项。 |
