# 文档维护指南

> 这份文档解决两件事：**改代码时该同步改哪篇文档**，以及**写新文档时该遵守什么口径**。
> 原则：**一处口径、一处事实**。同一事实只在一篇文档里写全，其它地方只链接，不复制。

## 1. 文档地图与职责

| 文档 | 角色 | 权威范围 | 主要读者 |
| --- | --- | --- | --- |
| [README.md](../README.md) | 入口摘要 | 一句话定位、核心主打、L0–L3 分层概览、快速上手入口、文档导航、FAQ | 第一次来的人 |
| [PRD.md](../PRD.md) | **产品需求文档（动态迭代）** | 问题洞察、L0–L3 分层记忆模型、当前已落地能力与 L2/L3 Dreaming 规划、范围与验收 | 产品/研发/对外沟通 |
| [TECH_SPEC.md](../TECH_SPEC.md) | 高层技术架构方案（动态迭代） | 多宿主与跨平台架构、L1 底座总结、L2/L3 Dreaming 蓝图与验证现状 | 架构师、维护者 |
| [接入设计](superpowers/specs/2026-12-29-onboarding-design.md) | 统一接入产品决策 | 引导顺序、默认值、授权边界与取舍（T01–T14 已交付） | 产品、开发、测试 |
| [终端视觉设计](superpowers/specs/2026-12-29-onboarding-terminal-visual-design.md) | 终端引导视觉与文案规范 | 行式输出内的颜色/符号/对齐规范、按键、关键屏幕示意与文案规则 | 开发、评审 |
| [接入计划](superpowers/plans/2026-12-29-onboarding.md) | 交付索引 | `plans/onboarding/` 任务分工、依赖、接口、用例与集成验收 | 开发、评审 |
| [终端视觉计划](superpowers/plans/2026-12-29-onboarding-terminal-style.md) | 终端视觉改造交付索引 | 样式模块、渲染重写、文档同步与验证步骤 | 开发、评审 |
| [docs/product.md](./product.md) | 产品口径速查 | 精炼定位、L0–L3 概念表、9 页结构、F1–F7、边界/非目标、术语、表述红线 | 产品/文档/评测/对外沟通 |
| [docs/architecture.md](./architecture.md) | 实现级技术架构 | 组件、进程模型、项目目录、数据模型、生成链路、召回/反馈链路、统一接入与诊断、配置派生、成本杠杆、可观测 | 维护者、二次开发者 |
| [docs/contracts.md](./contracts.md) | 接口契约 | CLI、SessionStart Hook、MCP、Daemon RPC、config.yaml、SQLite schema、环境变量、安装契约 | 调用方、测试、维护者 |
| [docs/quickstart.md](./quickstart.md) | 上手与排障 | 离线 demo / 裸命令引导 / Codex / Antigravity / Claude Code 路径、可复制命令、排障表、卸载清单 | 首次使用者、遇到问题的人 |
| [docs/evaluation.md](./evaluation.md) | 评测口径 | 3×3 矩阵、指标定义、埋点映射、实验 SOP、报告模板 | 做评测/验收的人 |
| [eval/README.md](../eval/README.md) | 评测运行手册（权威） | `eval/` CLI、配置字段、SWE-Bench-CL pin、三种条件、判分、指标、已验证/未验证 | 跑评测、接 provider、验收 M4 的人 |
| [docs/decisions.md](./decisions.md) | 决策记录 | ADR（D1–D29，含 Supersedes）、已知限制、未决问题 | 维护者、reviewer |
| [docs/maintenance.md](./maintenance.md) | 维护约定 | 本文件：改代码同步映射、口径词表、发版与体检清单 | 维护者 |
| [CHANGELOG.md](../CHANGELOG.md) | 变更日志 | 按版本记录 Added/Changed/Removed | 使用者、维护者 |
| [scripts/demo.sh](../scripts/demo.sh) | 可执行快速上手 | 路径 A 的自动化实现（改 CLI/输出格式时需同步验证） | 首次使用者、CI |

## 2. 改代码 → 必改文档对照表

改完代码提交前，对照下表把对应文档一起改掉（**同一 commit**；纯内部重构且外部行为不变除外）。

| 改动类型 | 必改 | 可能连带 |
| --- | --- | --- |
| 调整下一版接入流程或策略 | [接入设计](superpowers/specs/2026-12-29-onboarding-design.md)、[任务索引及对应卡片](superpowers/plans/2026-12-29-onboarding.md) | `PRD.md` §7、`TECH_SPEC.md` §6、`decisions.md`。实际交付时按下方对应契约同步 |
| 改默认 9 页预设 / 字段 / 信号 / L2-L3 结构 | `contracts.md §2`、`product.md §4` | `README.md` 9 页表、`quickstart.md`、`src/llm/mock-runner.ts` 与测试 |
| 改提示词文本模板（`src/**/prompts/*.md`） | `architecture.md §8` | 单测占位符/结构断言、`mock-runner` 必须继续仅依赖结构化 context |
| 改 config 解析/校验/YAML 结构/limits | `contracts.md §2`、`architecture.md §8` | `product.md §3/§6`、`doctor` 与测试 |
| 新增/改名/改参数的 CLI 命令 | `contracts.md §4`、`README.md` 速查 | `quickstart.md`、`scripts/demo.sh` |
| 改 Hook 事件 / 预算 / payload / 行为 | `contracts.md §5`、`architecture.md §2` | `product.md`（F2/边界）、`decisions.md`（若口径变化新增 ADR） |
| 改 MCP 工具 / schema / 错误文本 | `contracts.md §6` | `product.md §5/§7`、`skills/smarter-memory/SKILL.md`（使用） |
| 新增/改 Daemon RPC 或 `StatusResult` | `contracts.md §7` | `architecture.md §2/§6/§7`、`eval/lib/memory.mjs` |
| 改统一接入 / 终端引导 / 日常状态 | `contracts.md §4.1`、`README.md`、`docs/quickstart.md` | `test/unit-setup*.test.ts`、`unit-onboarding.test.ts`、`unit-terminal-style.test.ts`、`scripts/demo.sh` |
| 改终端引导视觉规范 / 文案 | [终端视觉设计](superpowers/specs/2026-12-29-onboarding-terminal-visual-design.md) | `test/unit-terminal-style.test.ts`、`test/unit-setup-terminal.test.ts`、`decisions.md`（若口径变化新增 ADR） |
| 改召回打分 / tokenize / limit | `architecture.md §6`、`contracts.md §6/§7` | `test/unit-recall.test.ts`、`product.md`（F3） |
| 改编辑校验 / protection / revision action | `architecture.md §7`、`product.md §5/§6` | `test/unit-recall.test.ts`、e2e 06/10 |
| 改守卫规则 / 状态机 | `product.md §5`、`architecture.md §5` | `decisions.md`（若改决策新增 ADR）、e2e 07/08 |
| 改生成流程（Stage1 / 门控 / DAG / 提示词） | `architecture.md §5`、`product.md §3/§5` | `decisions.md`、e2e；mock 走 `LLMRequest.context` 不再解析 prompt |
| 改 DB 表 / 列 / schema 版本 / 迁移 | `contracts.md §8`、`architecture.md §4` | `store/store.ts` 单测与 `eval/lib/memory.mjs` |
| 改文件布局 / 项目根解析 / socket | `contracts.md §1`、`architecture.md §3` | `project-resolver` 单测、`scripts/demo.sh` |
| 改环境变量/默认值 | `contracts.md §9` | `quickstart.md` 排障表、`test/helpers.ts` |
| 改安装器 / manifest / 卸载 / skill 安装 | `contracts.md §10`、`quickstart.md` 卸载清单 | `unit-installer.test.ts`、`unit-skill.test.ts`、e2e 01/14 |
| 改 eval hooks 断言 / 条件准备 | `eval/README.md`、`docs/evaluation.md §7` | `README.md` 已验证数字、`CHANGELOG.md` |
| 改产品定位/边界/F 编号/红线 | **先改 `product.md`**，再同步 `README.md` 摘要 | `decisions.md`（若属架构取舍） |
| 改版本号（仅发版时） | `package.json`、`package-lock.json`、`CHANGELOG.md`（`src/version.ts` 自动读取 `package.json`） | `README.md` 状态行 |
| npm 发布状态变化 | `README.md`、`quickstart.md` 顶部说明 | `product.md §9` |

## 3. 口径词表（写文档必须统一）

| 统一说法 | 不要写 | 备注 |
| --- | --- | --- |
| 页（page）/ 结构化条目（L1） | 「知识库」「大脑」「长期记忆库」「四类记忆」 | 条目 = 控制字段 + 业务字段（每页字段不同） |
| 控制字段 / 业务字段 | 「元数据/正文」混用 | 控制字段系统维护；业务字段是内容本身的字段，不做置信度等功能预设 |
| 生成（generate / deposit） | 「学习」「训练」「入库」 | session → L1 条目的过程；Stop 入队 + bootstrap 冷启 |
| 页目录（catalog） | 「摘要」「索引」 | `memory_pages` 返回：页用途 / 字段 / active 条数 |
| 页内检索 | 「深查」「向量检索」「RAG」 | `memory_search(page, query)`，0-LLM 词法 |
| 编辑 / 纠偏 | 「mutate」「新增」「删除」 | `memory_edit` 只编辑已有 active 条目；agent=protection 1，人工=2 |
| 守卫（guard）/ 防回滚 | 「防冲突」 | 码：`blocked_protected` / `blocked_resurrect` / `missing_item` |
| 冷启（bootstrap） | 「初始化」 | 最近 k=5 个会话；产品口径是首次引导中的一次性过程 |
| 首次引导（setup / 行式引导） | 「新手教程」、旧全屏引导 | 裸命令七阶段问答 + `setup options/inspect/check/plan/trial/apply --json`；无全屏 TUI、无 `meta.onboarding_*` 完成标记 |
| 本地 Codex provider | 「自带模型通道」 | `~/.codex/config.toml` 声明的模型通道 |
| 项目内目录 | 「全局库」 | `<project>/.smemory/`：config.yaml / memory.db / runtime / spool |
| L0 / L1 / L2 / L3 | 把各层混为一谈或说互相替代 | L0 原始日志 · L1 SQLite 事实账本（已落地）· L2 主题 Markdown 表征（规划）· L3 有界 `MEMORY.md` 顶层雷达（规划） |
| Dreaming（离线整合） | 「Markdown 视图」「1:1 投影」「手改回填」 | 规划中：以 L1 护栏为约束单向提炼 L2/L3 Markdown |
| 特征编号 F1–F7 | 自定义编号 | 全仓一致，不得重排 |
| 项目（project） | 「工作区」「仓库」 | 根 = 含 `.smemory/` 的目录（向上查找并跳过全局 home），否则 cwd；`project_key = p_<sha1[:10]>` |

产品名使用 Smarter Memory，命令和包名使用 `smarter-memory`。`0.1.0-alpha.3` 包含三宿主接入、单一 Skill、直接 API、`memory_add` 和 L2/L3 Dreaming。本地验收覆盖 `npm test` 198 项（30 个单测文件 182 项和 16 个 E2E 步骤）、`eval:test` 35 项（34 通过，1 项因缺少本地数据集跳过）、`eval:smoke` 13 项。

## 4. 写作规范

1. **结论先行**：每篇开头一段讲清「这篇是什么、给谁看、边界在哪」。
2. **可复制**：命令块能在干净环境直接粘贴运行；占位符用 `<item_id>` / `<project_key>`。
3. **不重复事实**：默认值、字段名、权重只写在 `contracts.md` / `architecture.md`；其它文档引用。
4. **数字必须可验证**：测试项数、E2E 步数与当前结果一致；改测试后同步改文档。
5. **区分事实与规划**：未实现的内容标「规划」。
6. **对外表述守住 `product.md §9` 红线**。
7. **ADR 不改史**：推翻旧决策时新增一条并写 `Supersedes Dx`。

## 5. 版本号递进与发版规则

### 5.1 核心原则（硬约束）
1. **版本号 = npm 发包版本**：`package.json` 的 `version` 是全仓唯一版本号真源（`src/version.ts` 运行时自动读取，不再手工维护双份），严格对应已发布或即将发布的 npm 包版本。
2. **正常迭代不发版、不动版本号**：日常功能开发、Bug 修复、重构、文档更新等普通 PR/提交**一律不得修改 `package.json` / `package-lock.json` 的版本号**，也不触发发版；未发版改动统一记入 `CHANGELOG.md` 的 `[Unreleased]`（如维护日志）。GitHub Actions 的 `Version Guard` 会在 PR 上自动拦截未带 `release` 标签的版本号改动。
3. **仅在明确发版时递进版本**：只有维护者显式决定向 npm 发布新包时，才单独在发版 PR（打 `release` 标签）中升版并在合并后打 tag。

### 5.2 版本号递进规则
- **预发迭代期（当前基线 `0.1.0-alpha.3`）**：
  - 每次向 npm 发布新的测试迭代包，递增预发序号：`0.1.0-alpha.1 → 0.1.0-alpha.2 → 0.1.0-alpha.3`（命令：`npm version prerelease --preid=alpha --no-git-tag-version`，发布：`npm publish --tag alpha --registry=https://registry.npmjs.org`）。
  - 达到稳定里程碑结束预发时，去后缀转正：`0.1.0-alpha.N → 0.1.0`（发布：`npm publish --registry=https://registry.npmjs.org`）。
- **正式版后遵循 SemVer**：
  - **Patch（`0.1.0 → 0.1.1`）**：向后兼容的 Bug 修复或小幅体验修补；
  - **Minor（`0.1.0 → 0.2.0`）**：向后兼容的新增能力、新配置项或新页面预设；
  - **Major（`0.x → 1.0.0`）**：不兼容的契约、配置或存储结构变更。

### 5.3 发版检查单

- [ ] `npm test` 全绿（198 项）；`bash scripts/demo.sh` 跑通；`npm run eval:smoke`（13 项）与 `npm run eval:test`（35 项）通过
- [ ] `package.json`、`package-lock.json` 版本号与 `CHANGELOG.md` 发版条目一致
- [ ] `npm pack --dry-run` 包含 `dist/`、`docs/`、`scripts/`、`skills/`、`README.md`、`CHANGELOG.md`、`LICENSE`
- [ ] README 状态行、quickstart 的安装方式与事实一致
- [ ] 用户确认后执行 `npm publish`（注意显式指定 `--registry=https://registry.npmjs.org`；预发版加 `--tag alpha`）
- [ ] 打 tag（`v<version>`）并推送

## 6. 文档体检清单

- [ ] **准确性**：抽 5 条文档声明对照代码/CLI 实测
- [ ] **完整性**：`contracts.md` 覆盖全部 CLI 子命令、env、RPC、config 字段
- [ ] **可上手**：只按 `README.md` + `quickstart.md` 走通路径 A/B
- [ ] **一致性**：术语按 §3；引用链接有效
- [ ] **时效**：状态行、已知限制、未决问题成立
- [ ] **可维护性**：§2 映射表覆盖本轮改动

## 7. 文档体检记录

| 日期 | 结论 / 主要改动 |
| --- | --- |
| 2026-12-29 | **终端引导视觉与文案刷新**：新增零依赖 `src/terminal-style.ts`（16 色 SGR、CJK 显示宽度、`padDisplay`、`middleTruncate`、`shortenPath`、`renderColumns`）；来源与授权合并为一屏表格（来源默认全选检测宿主、编号切换、`p` 按项目调整、`v` 查看会话；授权 Enter 接受、编号切换、`e` 按宿主设置、`?` 查看写入位置与关闭影响）；确认页精简摘要并按 `v` 展开完整文件清单，用量参考去重；执行结果按配置/整理/工具/宿主操作/检索分组，信任与重载步骤中文且不重复；日常概览状态中文化与路径 `~` 缩短，移除内部枚举与英文指令；颜色仅真实 TTY 且未设 `NO_COLOR`/`TERM=dumb` 时启用。同步 `docs/contracts.md §4.1`、`README.md`、`docs/quickstart.md`、`docs/decisions.md`（D29）、`docs/architecture.md`、`docs/README.md` 与 `CHANGELOG.md`。测试：`npm test` 198 项（30 个单测文件 182 项 + E2E 16 步）。 |
| 2026-12-29 | **接入验收修复（多落点 / 当前选择 / 按宿主模块）**：`setup plan/apply` 来源改按宿主发现的项目驱动，新增 `targets` 与逐落点 `verification.targets`，同目录多宿主共享配置与 Git 忽略，不同落点分别读取进度、生成、记录启用边界、验证与重试，未授权或预览后新发现项目不扩张纳入，仅无来源项目时以启动目录作为无会话新项目落点；手动新项目策略下当前已选项目以 `overrides[sourceKey]="on"` 显式保留（终端自动固定，Skill 同方案并写明传参），尊重已有 `off`/旧设置；终端授权支持多宿主保留差异或按宿主分别设置，确认页按落点列项目/会话/写入位置/变更且文件清单只列一次，开头文案与帮助标题覆盖三宿主，Skill 安装指向 `smarter-memory@alpha`；清理 `setup.ts` 多余空白行。同步 `docs/contracts.md`、`README.md`、`docs/quickstart.md`、`docs/product.md`、`docs/architecture.md`、`docs/decisions.md`（D28）、`PRD.md`、`TECH_SPEC.md`、`skills/smarter-memory/` 与 `CHANGELOG.md`。测试：`npm test` 192 项（29 个单测文件 176 项 + E2E 16 步）、`eval:test` 35 项（34 pass + 1 skip）、`eval:smoke` 13 项。 |
| 2026-12-29 | **T14 下线旧 TUI 与端到端验收**：移除 `src/tui/`、`test/unit-tui.test.ts`、`docs/tui.md` 与旧 `onboarding_status/plan/complete/reset` RPC、`StatusResult.onboarding` 及 `meta.onboarding_*` 标记；`recent_jobs` 与通用生成能力保留；新增联合验收覆盖双宿主同落点、5+3 预览、试用、跨宿主主动记忆纠偏、跳过旧历史、关闭来源、自动/手动新项目与卸载还原；同步 `README.md`、`PRD.md`、`TECH_SPEC.md`、`docs/{product,architecture,contracts,quickstart,README,evaluation,maintenance}.md`、`scripts/demo.sh`、`eval/` 与包说明。测试：`npm test` 187 项（29 个单测文件 171 项 + E2E 16 步）、`eval:test` 35 项（34 pass + 1 skip）、`eval:smoke` 13 项。 |
| 2026-12-29 | **T13 单一 Skill 与仓库安装入口**：合并 `skills/smarter-memory/SKILL.md` 单入口与 `references/{onboarding,configuration,memory,troubleshooting}.md`，移除旧 `smarter-memory-ops` 源目录；三宿主安装完整嵌套资料，manifest 逐文件记录并保留独立安装/用户修改文件；同步 `README.md`、`docs/contracts.md`、`docs/quickstart.md`、`docs/architecture.md`、`docs/product.md`、`docs/tui.md`、`PRD.md`、`TECH_SPEC.md`、`CHANGELOG.md` 与宿主描述/错误提示。测试：`npm test` 183 项（29 个单测文件 167 项 + E2E 16 步）。 |
| 2026-12-27 | **Phase 2 L2/L3 Dreaming 文档同步**：更新 `README.md`、`PRD.md`、`TECH_SPEC.md`、`docs/contracts.md`、`docs/architecture.md`、`docs/product.md`、`docs/maintenance.md`、`CHANGELOG.md` 与双 Skill，记录 L2 `.smemory/wiki/*.md`、后台低频自动触发、`Store.enqueueJob` NULL 去重与浅召回指引。测试：`npm test` 72 项（12 个单测文件 56 项 + E2E 16 步）。 |
| 2026-12-27 | **分层记忆架构与 `0.1.0-alpha.2` 全量同步**：动态重写 `PRD.md`、`TECH_SPEC.md`、`README.md`，同步 `docs/product.md`、`docs/contracts.md`、`docs/README.md`、`docs/decisions.md`、`docs/maintenance.md`；确立 L0–L3 分层记忆定位（L1 SQLite 已落地；L2 `wiki/*.md` 与 L3 `MEMORY.md` 规划中，由离线 Dreaming 以 L1 护栏单向生成）；重排主打功能并消除 README 中 npm 状态、AGENTS.md 口径、架构图与测试项数矛盾。测试：`npm test` 58 项（11 个单测文件 43 项 + E2E 15 步）、`eval:test` 35 项、`eval:smoke` 13 项。 |
| 2026-12-26 | **v0.2 口径重构体检**：全量重写 README / product / architecture / contracts / quickstart / tui / decisions（新增 D16–D20 并标注 Supersedes D1/D3/D4/D6/D11）/ maintenance / demo.sh；CHANGELOG 记 0.2.0；eval hooks 断言与 README 同步。测试：`npm test` 41 项（9 单测 26 项 + E2E 15 步）、`eval:test` 35 项（34 pass + 1 skip）、`eval:smoke` 13 项。 |
| 2026-12-26 | **v0.2.1 双 skill**：拆出 `smarter-memory`（使用）与 `smarter-memory-ops`（运维）；安装器多 skill 清单（`skills[]`，兼容旧 manifest）；doctor `skill` 要求两个都在；README/docs/decisions 追加 D21、CHANGELOG 记 0.2.1、版本号 0.2.1。测试：`npm test` 42 项（9 单测 27 项 + E2E 15 步）。 |
| 2026-12-26 | **v0.2.2 TUI 重做**：左导航树 + 右内容四入口（记忆 / 生成记录 / 状态 / 运维），统一键位、行内编辑、`/` 页内与跨页检索，`recent_jobs` RPC；`docs/tui.md` 重写，README / architecture / contracts / decisions D22 / product 同步。测试：`npm test` 44 项（9 单测 29 项 + E2E 15 步）。 |
| 2026-12-25 | 首次体检、M4 评测、本地 Codex provider、TUI/Skill 四轮记录（见 CHANGELOG 0.1 阶段）。 |
