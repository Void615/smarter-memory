# T10 · 一次试用与用量参考

用一个有效会话展示真实提取价值，预览和试用均不消费正式进度。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T04](T04-provider.md)、[T05](T05-selection.md)

## 交付范围

- 新增 `src/trial.ts`、`src/usage.ts`
- 修改 `src/deposit/stage2.ts`、`src/protocol.ts`
- 测试 `test/unit-trial.test.ts`

**输入** T04 的 LLMRunner、T05 候选、现有 Stage1 和提取模板。

**交付接口** `runTrial(ref: SessionRef, runner: LLMRunner): Promise<TrialResult>`、`estimateUsage(samples: UsageSample[], count: number): UsageEstimate`。返回示例、调用数、时长、输入输出 Token 和估算依据。

## 实施与验收

- [ ] 在缺少样本、已有同模型样本、空会话、低信号和有效会话场景下分别统计模型调用。预览始终为零，无效会话不替换为其他历史。

```ts
assert.deepEqual(calls, ["deposit_extract"]);
assert.equal(dreamJobs, 0);
assert.deepEqual(progressAfter, progressBefore);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-trial.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 从生成逻辑复用单次提取，返回临时样例。跳过 reconcile、正式落库、宿主变更和 Dreaming。请求出错时展示失败，不自动扩大范围或重跑。
- [ ] 分开显示计划规模、用量参考与实耗。有同模型近似规模记录时标注样本量，无记录时显示未知。提供可核实的参考样例，说明不代表计价或时长承诺。第一条可选样例来自本仓库 2026-12-28 的单次 agy 记录。5 个会话的提取用时 28 秒，输入 28,082、输出 3,441 Token。后续整合另耗 39.5 秒，输入 24,590、输出 5,189 Token。该样例只说明两阶段的区别，不能推算单会话试用费用。
- [ ] 验收模型未返回 usage 时不显示零费用，试用结束后同一会话仍可正式入选。同步 docs/evaluation.md、docs/quickstart.md。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(trial): preview one extraction with usage feedback`。
