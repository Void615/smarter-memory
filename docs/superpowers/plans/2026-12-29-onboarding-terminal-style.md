# 终端引导视觉与文案 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用统一视觉语言与精简文案重做 `setup-terminal` 的引导与日常概览渲染，交互语义和机器接口保持不变。

**Architecture:** 新增零依赖的 `src/terminal-style.ts`（ANSI 样式、CJK 显示宽度、路径缩短、列对齐），`src/setup-terminal.ts` 只改渲染与提示层；选项文案集中在 `src/setup.ts` 的 `buildSetupOptions`，终端只消费同一份数据。

**Tech Stack:** TypeScript / CommonJS、Node.js ≥ 22.5、`node:test`。

**Spec:** [终端引导视觉与文案设计](../specs/2026-12-29-onboarding-terminal-visual-design.md)

## Global Constraints

- 不改 `SetupDraft`、`SetupPlan`、`SetupApplyResult`、`setup <sub> --json` 输出结构与语义。
- 不改 `package.json` / `package-lock.json` 版本号；不新增运行时依赖。
- 颜色仅在真实 TTY 且未设置 `NO_COLOR`、`TERM != dumb` 时启用；脚本化/非 TTY 输出无色。
- 测试使用临时沙箱与 mock 模型，不触碰真实宿主目录与额度。
- 每条文案规则：不出现内部枚举/字段名（`pending_trust`、`applied`、`first`、`overrides[sourceKey]`、`trigger=`、`not-git` 等）。

## Review Focus

- 多宿主授权差异在 Enter-through 重配后保持，`e` 可按宿主分别设置。
- 手动新项目策略下当前已选项目仍显式保留（`overrides[sourceKey]="on"`）。
- 确认前零写入零模型调用；`b` 返回修改、`q` 取消、EOF 取消均不落盘。
- 确认页多落点分别展示、完整文件清单仅在 `v` 展开且每个路径只出现一次。
- 非 TTY / `NO_COLOR` / 脚本化输入无色且不阻塞；API Key 值永不出现在输出中。

---

### Task 1: 终端样式辅助模块

**Files:**
- Create: `src/terminal-style.ts`
- Test: `test/unit-terminal-style.test.ts`

**Interfaces:**
- Produces: `createTerminalStyle(enabled: boolean): TerminalStyle`（`bold/dim/accent/green/yellow/red`）、`stripAnsi(text: string): string`、`displayWidth(text: string): number`、`padDisplay(text: string, width: number, align?: 'left' | 'right'): string`、`middleTruncate(text: string, maxWidth: number): string`、`shortenPath(p: string, roots: { home?: string; cwd?: string }): string`、`renderColumns(rows: string[][], gap?: number): string[]`。

- [ ] **Step 1: 写失败测试**：验证 CJK 宽度（`“中文”` = 4）、`padDisplay` 对齐、`middleTruncate` 超宽中间省略、`shortenPath` 将 home 替换为 `~`、含 ANSI 单元格式列宽按可见宽度计算、`createTerminalStyle(false)` 返回原文。
- [ ] **Step 2: 运行 `npm run build:test && node --test dist-test/test/unit-terminal-style.test.js` 确认失败（模块不存在）。**
- [ ] **Step 3: 实现 `src/terminal-style.ts`**，16 色 SGR（`1/2/31/32/33/36/0`），CJK 宽范围按 East Asian Wide 近似判断，`middleTruncate` 保留首尾与 `…`。
- [ ] **Step 4: 重跑测试通过。**
- [ ] **Step 5: 提交** `feat(terminal): add terminal styling helpers`。

### Task 2: 重写引导与概览渲染

**Files:**
- Modify: `src/setup-terminal.ts`
- Modify: `src/setup.ts`（仅 `buildSetupOptions` 展示文案：模块描述、新项目策略描述、冷启描述、provider 描述）
- Test: `test/unit-setup-terminal.test.ts`、`test/unit-onboarding.test.ts`

**Interfaces:**
- Consumes: Task 1 全部导出；现有 `SetupOptions` / `SetupInspect` / `SetupPlan` / `SetupApplyResult` 字段不变。
- Produces: `SetupIO.color?: boolean`（测试强制开关颜色）；新交互提示：来源单屏切换/`p`/`v`；授权单屏接受/编号/`e`/`?`；确认页 `b`/`v`/`q`。

- [ ] **Step 1: 更新测试输入序列与断言**：默认来源全选（单宿主场景用编号关闭其他宿主）；授权由 6 次问答改为 1 次 Enter（按宿主差异用 `e`）；确认页 `v` 展开文件；断言不出现内部枚举与英文状态、出现新标题/中文状态。
- [ ] **Step 2: 运行 `node --test dist-test/test/unit-setup-terminal.test.js dist-test/test/unit-onboarding.test.js` 确认失败。**
- [ ] **Step 3: 实现渲染层**：阶段头与提示符样式；来源表格+会话展开+项目调整；模型卡片与本地化检查结果；授权单屏表格与 `e`/`?` 详情；策略预览；确认摘要+折叠文件清单+用量参考；执行结果分组卡片+TTY 旋转进度；概览分块；非 TTY guide 轻度整理；`resolveColor(io)` 判定。
- [ ] **Step 4: 跑通两个测试文件，再跑全量 `npm test`。**
- [ ] **Step 5: 提交** `refactor(terminal): restyle onboarding and status output`。

### Task 3: 文档同步

**Files:**
- Modify: `docs/contracts.md §4.1`、`docs/quickstart.md`、`README.md`（如涉及引导描述）、`docs/decisions.md`（新增 D29）、`docs/maintenance.md`（§3 测试数、§7 记录）、`CHANGELOG.md [Unreleased]`

- [ ] **Step 1: 按 `docs/maintenance.md §2` 映射更新终端引导说明**：授权单屏与 `e`/`?`、确认页 `v`、状态中文化、颜色降级、路径缩短；不改变 `setup` 机器接口契约。
- [ ] **Step 2: 记录测试项数与验证命令。**
- [ ] **Step 3: 提交** `docs: document onboarding terminal visual refresh`。

### Task 4: 验证与交付

- [ ] `npm test` 全绿（记录单测文件数/项数与 E2E 步数）。
- [ ] `npm run eval:smoke` 与 `npm run eval:test`（如环境允许）。
- [ ] 在隔离沙箱捕获首次接入与状态页输出，人工核对无内部术语、无重复、对齐正常。
- [ ] 推送分支、创建 PR（背景/改动/验证/影响面），等待 CI 并核对 4 项检查。
