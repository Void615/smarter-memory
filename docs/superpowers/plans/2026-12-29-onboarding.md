# Smarter Memory 接入与生成 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 使一名开发者可以自行或委托 Agent 完成相同的授权和接入，在选定来源间复用真实记忆，并核对模型用量。

**Architecture:** 适配器按宿主发现来源，统一规划器选择历史和增量。项目 daemon 按记忆落点串行处理共享写入，生成和 Dreaming 读取同一用户级模型选择。终端与 Skill 只负责交互。

**Tech Stack:** TypeScript / CommonJS、Node.js ≥ 22.5、`node:sqlite`、`yaml`、`node:test`。支持 macOS、Linux 和 Windows。

**Spec:** [接入与记忆生成设计](../specs/2026-12-29-onboarding-design.md) · [技术方案](../../../TECH_SPEC.md) · [文档同步映射](../../maintenance.md)

**状态:** 2026-12-29 全部 14 张任务卡已集成并通过联合验收（T14）。

## Global Constraints

- 以下任务均已交付（2026-12-29 本地集成与联合验收）。每张卡保留独立指派、接口交接与验收约束；现行接口见 [contracts.md](../../contracts.md)。
- 近 7 天，默认每个 Agent Project 最多 5 个合格会话。首次范围与未来自动启用分开。选择一次模型，试用不执行 Dreaming。
- 存储仍归项目。处理进度归来源。数据库迁移可以放弃复杂兼容，不借升级或卸载删除用户数据。
- 先跑卡片的失败用例，完成最小实现后重跑。每张卡随变更同步契约和文档，提交前在仓库根运行 `npm test`。不修改 npm 版本，不发布。
- 使用临时宿主目录、合成会话、mock 或本地 HTTP 测试服务。将环境变量限于测试进程，避免向个人宿主安装或花费真实额度。

## Review Focus

1. 两个 Agent 同目录、同会话 ID，两个独立进度，一份可检索的知识。见 T03、T06。
2. 用户跳过历史，随后打开旧会话，旧内容不被整段补录。见 T05、T08。
3. 先启动 daemon 的宿主与选定 Provider 不同，两个生成阶段仍走同一账户。见 T04。
4. 主动关闭的模块不报故障，重新配置不改动其他宿主。见 T07、T11。
5. 试用、预览与正式接入结果分开，Skill 与终端给出一致的授权和计划。见 T10、T12、T13。

---

## 使用任务卡

每张卡给出负责的文件、前置接口、关键断言和验收命令。断言是测试片段，临时目录、样本与变量由对应测试构造。代码任务按卡独立提交，状态由下表维护。上游接口调整时同步直连的下游卡片。

## 交付顺序

勾选代表该卡的测试、代码和对应文档已经一起交付。前置列为直接依赖。按编号阅读即可得到一种可行顺序，无需等待同批其他无关任务。

| 完成 | 任务卡 | 前置 | 独立验收结果 |
| --- | --- | --- | --- |
| [x] | [T01 全局策略与配置](onboarding/T01-settings.md) | 无 | 用户策略可持久化，项目 YAML 和手动关闭优先级明确 |
| [x] | [T02 三宿主发现](onboarding/T02-discovery.md) | 无 | 不创建项目文件即可按宿主列出项目和会话 |
| [x] | [T03 来源身份与修订](onboarding/T03-provenance.md) | T02 | 跨宿主同 ID 不相互覆盖，批量来源可追溯 |
| [x] | [T04 统一模型与直接 API](onboarding/T04-provider.md) | T01 | 本地 Runner 与 OpenAI Compatible 均能完成生成及 Dreaming |
| [x] | [T05 统一会话选择](onboarding/T05-selection.md) | T01、T02、T03 | 冷启、增量、补录及跳过历史使用同一套规则 |
| [x] | [T06 批次执行与历史](onboarding/T06-generation.md) | T04、T05 | 批次不漏会话，失败可重试，用量可查 |
| [x] | [T07 分模块授权与 Git](onboarding/T07-install.md) | T01 | 逐宿主安装、降级、健康检查与卸载一致 |
| [x] | [T08 自动接入与触发](onboarding/T08-hook.md) | T06、T07 | 手动模式静默，自动模式在有效事件上工作 |
| [x] | [T09 主动记忆](onboarding/T09-add.md) | 无 | 第四个 MCP 工具写入即查，自动沉淀不能覆盖 |
| [x] | [T10 试用与用量预览](onboarding/T10-trial.md) | T04、T05 | 预览不调模型，试用单次提取且不整合 |
| [x] | [T11 统一引导与机器接口](onboarding/T11-setup.md) | T08、T10 | 无交互调用可以获得选项、预览、执行和验证，统一预览并应用所选项目的 Dreaming 设置 |
| [x] | [T12 裸命令与终端问答](onboarding/T12-cli.md) | T11 | 首次逐步问答，之后一屏状态，非交互不阻塞 |
| [x] | [T13 单 Skill 与仓库安装入口](onboarding/T13-skill.md) | T07、T09、T11 | 未接入时即可开始委托，对话与终端共用决策 |
| [x] | [T14 下线 TUI 与端到端验收](onboarding/T14-cutover.md) | T12、T13 | 删除旧入口，三个宿主交叉回归通过，说明与安装包一致 |

**可先开工**。T01、T02、T09 各自有独立测试。T04 和 T07 共享配置类型，T03 和 T09 都可能触及 Store。按接口边界提交，避免并行改写同一处命令分派。T11 集中接入 CLI 路由，T12 和 T13 各自消费这份契约。

## 联合验收样例

准备两个名为 shop 的宿主项目，落到同一临时目录。Codex 有 8 个、Claude Code 有 3 个近 7 天有效候选，另加一条恰好 7 天的旧记录和一个当前会话。两个宿主各有一条同 ID 记录，均放入入选范围。再放一个未选择的 Antigravity 来源。

- [ ] 两入口用同一份选择得到 5 + 3 个会话、一个落点和一份 Git 变更。预览阶段无模型调用。
- [ ] 在上述正式生成前单独试用一条。返回一次提取用量，无 Dreaming，正式预览仍为 8 条。
- [ ] 正式处理后，共享库能查到两个宿主的事实。新增的测试约定可由另一宿主立即查到，再次沉淀不覆盖它。
- [ ] 新开会话后，未入选的旧记录没有被悄悄补齐。关闭 Claude 来源，Codex 的后续触发不再读取其新会话，已共享的知识仍在。
- [ ] 在自动和手动两种新项目策略下各打开一个全新项目。只在已授权的自动路径出现新处理记录。
- [ ] 移除插件后核对用户原有配置、独立 Skill 与项目知识。评测和打包验证见 T14。
