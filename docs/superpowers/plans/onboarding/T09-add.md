# T09 · 新增 memory_add 与保护语义

把明确要求记住的事实立即写入共享结构化记忆，不依赖生成任务。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** 无

## 交付范围

- 修改 `src/recall.ts`、`src/shell/mcp.ts`、`src/daemon/server.ts`、`src/recall-instructions.ts`、`test/e2e.test.ts`、`test/unit-skill.test.ts`
- 测试 `test/unit-memory-add.test.ts`

**输入** 现有 memory_pages、memory_search、Store.createItem、applyOps 和页字段约束。

**交付接口** `memory_add({ page, title, fields, reason?, cwd? })` 返回 `{ item, protection: 1 }`，支持现有工作区解析。服务端固定来源 agent，记录新增修订。

## 实施与验收

- [ ] 新增约定后从另一宿主查询。分别模拟自动同名创建、更新和作废，三次均不得覆盖，再验证显式纠偏仍可用。

```ts
assert.equal(added.protection, 1);
assert.equal(afterDeposit.version, added.item.version);
assert.equal(found.items[0].id, added.item.id);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-memory-add.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 在 recall 层按目标页校验标题和业务字段，复用既有长度上限和修订逻辑。同页同名已有条目返回冲突与 ID，交给查询或编辑流程，不隐式覆盖或复活。
- [ ] 接通 daemon 与 MCP。更新工具列表、召回指引和旧三工具断言，保留 memory_edit 的编辑语义，CLI 人工编辑仍为 2。
- [ ] 测试未知页、未知字段、重复请求、已作废同名、不同目录隔离和人工保护不降级。同步 docs/contracts.md、docs/product.md 及当前 Skill。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(mcp): add protected project memories on request`。
