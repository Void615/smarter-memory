# T03 · 分离处理进度和知识归属

为会话去重、并发锁和修订保留同一份可追溯来源身份。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T02](T02-discovery.md)

## 交付范围

- 新增 `src/session-key.ts`
- 修改 `src/store/schema.ts`、`src/store/store.ts`、`src/types.ts`、`src/deposit/engine.ts`、`src/deposit/stage2.ts`、`src/daemon/server.ts`
- 测试 `test/unit-provenance.test.ts`

**输入** T02 的 SessionRef，已有的 Store 和 applyOps。

**交付接口** `sessionKey(ref: Pick<SessionRef, "sourceKey" | "sessionId">): string`，`Store.revisionSources(revisionId: number): string[]`。键按来源和原始 ID 编码，项目条目仍按 project_key 查询。

## 实施与验收

- [ ] 用两个同 ID、同目录的不同来源制造一次批处理，断言只处理 A 时 B 的哈希不命中，修订能列全批候选来源。

```ts
assert.notEqual(sessionKey(codex), sessionKey(claude));
assert.deepEqual(store.revisionSources(rev), [sessionKey(codex), sessionKey(claude)]);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-provenance.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 让存储、锁、重放和排除当前会话使用同一键。批次来源与单条精确引用分开标示，移除只取 sessionIds[0] 的归因。
- [ ] 覆盖旧 schema 打开路径。若不能可靠映射旧会话键，可重建进度并说明影响，避免把旧记录错误归因到某个宿主。
- [ ] 重复同一来源不重复生成，两个不同来源能写进同一库。同步 docs/contracts.md 的数据库、修订和来源字段。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(store): track source-qualified session progress`。
