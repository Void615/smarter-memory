# T12 · 裸命令引导和日常概览

让用户仅运行一次命令完成选择，已经接入的用户立即看到项目状态。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T11](T11-setup.md)

## 交付范围

- 新增 `src/setup-terminal.ts`
- 修改 `src/cli.ts`、`test/unit-onboarding.test.ts`
- 测试 `test/unit-setup-terminal.test.ts`

**输入** T11 的引导定义、SetupPlan、执行结果和状态，T10 的体验。

**交付接口** `runSetupTerminal(io: SetupIO): Promise<number>`，TTY 逐行问答，明确进入 setup 可重配。无 TTY 的裸命令只输出状态或引导说明。

## 实施与验收

- [ ] 用可脚本化输入流走七阶段，覆盖默认值、返回修改、取消、先试试、密钥配置指引、空项目、宿主待信任和重新运行。

```ts
assert.deepEqual(terminalPlan, jsonPlan);
assert.equal(secondRun.questions.length, 0);
assert.equal(secondRun.writes, 0);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-setup-terminal.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 只渲染 T11 返回的控件和影响说明，模型未通过时留在该步。用逐来源数量、模型去向、成本参考和文件差异确认。解释到底会忽略什么。
- [ ] 完成时展示真实记忆和核验建议。日常状态显示宿主、来源、模型、最近整理、计量和修复入口，区分空闲、失败及未验证，避免只凭 hooks 计数下结论。
- [ ] 验证非交互不阻塞，`install --help` 零写入，终端取消不执行。同步 README.md、docs/quickstart.md 中的人类入口。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(cli): guide first use and summarize project status`。
