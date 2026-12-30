# T11 · 共享引导与非交互 CLI

把引导选项、影响、计划与执行统一成两个入口可消费的产品接口。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T08](T08-hook.md)、[T10](T10-trial.md)

## 交付范围

- 新增 `src/setup.ts`、`src/setup-cli.ts`
- 修改 `src/cli.ts`、`src/protocol.ts`、`src/doctor.ts`
- 测试 `test/unit-setup.test.ts`

**输入** T01–T08 和 T10。使用 Selection、InstallPlan、Provider、GenerationReport 与 TrialResult。

**交付接口** `setup options|inspect|check|plan|trial|apply --json`。有输入的操作从 stdin 接收 JSON 草稿或已确认的计划。`plan` 输出含 selection、provider、install、manualSteps、usage 的 SetupPlan，`apply` 返回逐步结果和验证状态。

## 实施与验收

- [ ] 构造空配置、缺失 Provider、已配置但宿主待信任三个场景。缺模型时不能进入正式授权和执行，取消或仅预览不写文件。验证统一 Dreaming 选项只写确认落点，同目录多宿主共用一次写入。

```ts
assert.equal(plan.selection.selected.length, 8);
assert.equal(previewWrites, 0);
assert.equal(previewCalls, 0);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-setup.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 实现产品设计 §2 的阶段和可选项。inspect 仅读本地状态，check 描述可用性与是否需试请求，plan 不调用真实模型。trial 与 apply 必须能区分用户确认的具体操作。
- [ ] 接通来源启停、agents/projects/sessions 查询、generate 预览与执行、history 和详细 status 的 JSON 路径。已有 bootstrap 复用选择器，现有查询命令继续可用。子命令帮助在任何写操作前返回。
- [ ] 逐项覆盖重配不重复冷启、未勾选来源、主动关闭、部分失败、没有历史。同步 docs/contracts.md 的 CLI、RPC、输出和错误语义。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(setup): expose a shared noninteractive onboarding workflow`。
