# 文档中心

> 先看 [README](../README.md) 30 秒了解项目，再按下面的地图跳转。
> 维护约定（改代码要同步改哪篇、口径词表、发版/体检清单）见 [maintenance.md](./maintenance.md)。

## 按目的选文档

| 你想…… | 看这篇 | 读完能得到 |
| --- | --- | --- |
| 3 分钟看懂这个产品是什么、主打什么、分层思想是什么 | [README](../README.md) → [PRD.md](../PRD.md) | 一句话定位、核心主打、L0–L3 分层记忆模型、已落地与规划边界 |
| 查看统一接入设计与交付范围 | [统一接入设计](superpowers/specs/2026-12-29-onboarding-design.md) | CLI 与 Skill 的共同流程、授权、试用、生成范围、主动记忆（T01–T14 已交付） |
| 查看终端引导的视觉与文案设计 | [终端视觉设计](superpowers/specs/2026-12-29-onboarding-terminal-visual-design.md) | 视觉规范、快捷键、关键屏幕示意与文案规则（行式输出内轻量美化） |
| 查看任务分工与验收结果 | [任务索引](superpowers/plans/2026-12-29-onboarding.md) | 14 张任务卡（T01–T14 已完成），含前置依赖、代码范围、交接接口和定向验收 |
| 查看终端视觉改造计划 | [终端视觉计划](superpowers/plans/2026-12-29-onboarding-terminal-style.md) | 样式模块、渲染重写与文档同步的分步验收 |
| 快速核对产品口径与表述红线 | [product.md](./product.md) | 9 页预设、F1–F7 特征、术语表、边界与表述红线 |
| 马上把它跑起来（Codex / Antigravity / Claude Code / 离线 demo） | [quickstart.md](./quickstart.md) | 离线 demo、接入真实 Codex / Antigravity 与排障/卸载清单 |
| 了解高层技术架构与 L2/L3 Dreaming 蓝图 | [TECH_SPEC.md](../TECH_SPEC.md) | 多宿主/跨平台架构、L1 底座与 L2/L3 Dreaming 设计方案 |
| 改代码前搞懂内部怎么跑 | [architecture.md](./architecture.md) | 组件图、进程模型、生成/召回/反馈链路、守卫与成本杠杆 |
| 查命令 / 环境变量 / Hook / MCP / SQLite 字段 | [contracts.md](./contracts.md) | CLI、Hook、MCP、Daemon RPC、config.yaml、schema、env 全表 |
| 做评测或验收 | [evaluation.md](./evaluation.md) + [eval/README.md](../eval/README.md) | 产品侧口径（3×3 矩阵、指标定义、SOP）+ `eval/` 运行手册（SWE-Bench-CL） |
| 理解为什么这么设计、有什么坑 | [decisions.md](./decisions.md) | ADR（D1–D29）、已知限制、未决问题 |
| 维护文档 / 发版 | [maintenance.md](./maintenance.md)、[CHANGELOG](../CHANGELOG.md) | 改动→文档映射表、发版规则与检查单、文档体检清单 |
| 看 5 分钟 demo 怎么跑的 | [scripts/demo.sh](../scripts/demo.sh) | 可执行的 POSIX 离线演示（MockRunner，不碰真实环境） |

## 文档体检记录

| 日期 | 结论 |
| --- | --- |
| 2026-12-29 | **终端引导视觉与文案刷新**：新增 `src/terminal-style.ts`（颜色/CJK 宽度/列对齐/路径缩短）；来源与授权合并为一屏表格，确认页摘要 + `v` 展开文件，执行与概览分组中文化并移除内部枚举；同步 `contracts.md §4.1`、`README.md`、`docs/quickstart.md`、`decisions.md`（D29）、`maintenance.md`、`architecture.md` 与 `CHANGELOG.md`。测试：`npm test` 198 项（30 个单测文件 182 项 + E2E 16 步）。 |
| 2026-12-29 | **T14 下线旧全屏入口与端到端验收**：交付统一接入（裸命令行式引导、单一 Skill、`setup` 机器接口、直接 API、`memory_add`）并移除旧 TUI、旧引导 RPC 与完成标记；重写/同步 `README.md`、`PRD.md`、`TECH_SPEC.md` 与 `docs/{product,architecture,contracts,quickstart,maintenance,README}.md`；测试数字：`npm test` 187 项（29 个单测文件 171 项 + E2E 16 步）、`eval:test` 35 项、`eval:smoke` 13 项。 |
| 2026-12-27 | **分层记忆口径与 `0.1.0-alpha.2` 全量对齐**：重写根目录 [PRD.md](../PRD.md)、[TECH_SPEC.md](../TECH_SPEC.md)、[README.md](../README.md)，同步 [product.md](./product.md) / [contracts.md](./contracts.md) / [maintenance.md](./maintenance.md) / [decisions.md](./decisions.md) / 本文件。引入 **L0–L3 分层记忆模型**（明确 L1 SQLite 已落地 vs L2/L3 Markdown & Dreaming 规划分工与 L1 护栏）；重排主打功能（跨宿主共享、分层架构、配置驱动 L1、零注入 0-LLM 召回与浅引导、防回滚溯源、跨平台零密钥）；修复 README 中 npm 状态、AGENTS.md 口径、架构图错位与测试数自相矛盾。测试数字：`npm test` 58 项（11 个单测文件 43 项 + E2E 15 步）、`eval:test` 35 项、`eval:smoke` 13 项。 |
| 2026-12-26 | **v0.2.2 TUI 重做**：左导航树 + 右内容（记忆 / 生成记录 / 状态 / 运维），统一键位、行内编辑、`/` 页内与跨页检索，daemon 新增 `recent_jobs`；`docs/tui.md` 重写，decisions 追加 D22。测试数字：`npm test` 44、`eval:test` 35、`eval:smoke` 13。 |
| 2026-12-26 | **v0.2.1 双 skill**：Skill 拆为使用（`smarter-memory`）与运维（`smarter-memory-ops`）两个，安装器/manifest/doctor/测试同步，decisions 追加 D21，CHANGELOG 记 0.2.1。测试数字：`npm test` 42、`eval:test` 35、`eval:smoke` 13。 |
| 2026-12-26 | **v0.2 口径重构**：按「配置驱动 9 页结构 + 控制/业务字段 + 项目内目录 + Stop-only 生成 + 页目录→页内检索 + 只编辑反馈」全量重写文档，decisions 追加 D16–D20（Supersedes D1/D3/D4/D6/D11）。 |
| 2026-12-25 | 首次体检、M4 评测、TUI/本地 Codex provider、Codex Skill 四轮文档同步。 |

## 文档结构约定

- `docs/` 下文件名固定，不改名、不移动；新增文档需同时更新本文件与 [maintenance.md](./maintenance.md) §1/§2。
- 根目录 `PRD.md` 与 `TECH_SPEC.md` 动态迭代，不再背负历史 v0.1 兼容负担。
- 事实（默认值、字段名、权重、命令输出）只在 `contracts.md` / `architecture.md` 写一次，其它文档链接引用。
- 区分已落地事实与规划内容：L2/L3 Markdown 表征与 Dreaming 落地前须明确标注「规划」。
