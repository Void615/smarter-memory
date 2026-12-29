# T05 · 统一冷启、增量与补录的选择规则

用户做一次范围选择，每个来源独立计算候选，预览与实际执行使用相同的会话清单。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T01](T01-settings.md)、[T02](T02-discovery.md)、[T03](T03-provenance.md)

## 交付范围

- 新增 `src/selection.ts`
- 修改 `src/session-reader.ts`、`src/types.ts`、`src/adapters/codex.ts`、`src/adapters/claude.ts`、`src/adapters/antigravity.ts`
- 测试 `test/unit-selection.test.ts`

**输入** Settings、SourceProject、SessionRef、sessionKey 及已处理哈希。

**交付接口** `selectSessions(projects: SourceProject[], policy: SelectionPolicy, nowMs: number): Selection`。policy 含 mode、windowDays、limit、启用时点、当前会话与一次性指定项。Selection 含 selected、skipped 及原因，入选项可带增量起点。

## 实施与验收

- [ ] 固定时钟，放入两个来源的 8 和 3 条合格记录及刚满 7 天、当前、未变、内部会话。验证先过滤再按来源取最近 5 条。

```ts
assert.deepEqual(result.selected.map(x => x.sourceKey), [...Array(5).fill(a), ...Array(3).fill(b)]);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-selection.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 实现 cold、incremental、manual 模式。跳过历史只把历史计划置空。新项目策略、已关闭来源、手动回溯和冷启上限各自处理。
- [ ] 为启用前已有且未导入的会话记录边界。重开旧会话时只把边界后的内容交给提取，不能仅凭文件更新时间重读整段历史。
- [ ] 断言跳过后首次 Hook 不补旧内容，跨窗口的显式补录生效，修改一个来源不影响同目录另一个来源。同步 docs/architecture.md。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(sessions): plan initial and incremental generation`。
