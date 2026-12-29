# T06 · 按落点分批处理并记录结果

完成可重试的批处理，为 CLI、Hook 和诊断提供一致的历史记录。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T04](T04-provider.md)、[T05](T05-selection.md)

## 交付范围

- 新增 `src/deposit/batches.ts`
- 修改 `src/deposit/engine.ts`、`src/daemon/server.ts`、`src/protocol.ts`、`src/store/store.ts`、`src/types.ts`
- 测试 `test/unit-generation-batches.test.ts`

**输入** T05 的 Selection、T03 的来源键与修订、T04 的 runnerFor。

**交付接口** `partitionPacks(packs: FactPack[], maxChars: number): FactPack[][]`，`generate` RPC 消费单个落点的选中项并返回 GenerationReport。`recent_jobs` 提供来源、结果、耗时、用量、跳过和错误。

## 实施与验收

- [ ] 构造总长超过 16,000 字符的事实包，第二批模型失败，验证尾部每条会话都有可追溯结果且重试不会重复成功批次。

```ts
assert.deepEqual(batches.flat(), packs);
assert.equal(store.hasSessionHash(failedKey, hash), false);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-generation-batches.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 按 root 分发给对应 daemon，保留来源键。按事实包与分隔符长度分批，单条超长按既有压缩规则处理。绝不将被整段截掉的会话标成成功。
- [ ] 复用现有低信号跳过、哈希去重和 applyOps。记录手动及自动任务，分别报告提取与整理。全部批次处理后按落点汇总变化，按已有阈值及开关安排 Dreaming。
- [ ] 验证部分失败可见、全失败可重试、同库批次不重复触发整合。同步 docs/contracts.md、docs/architecture.md、eval/lib/memory.mjs 对结果字段的消费。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(deposit): batch selected sessions and report outcomes`。
