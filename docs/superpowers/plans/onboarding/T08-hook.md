# T08 · 项目启用与 SessionStart

在真实触发和事件重放两条路径上执行相同的授权策略。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T06](T06-generation.md)、[T07](T07-install.md)

## 交付范围

- 新增 `src/activation.ts`
- 修改 `src/shell/hook.ts`、`src/shell/mcp.ts`、`src/daemon/server.ts`、`src/doctor.ts`、`src/daemon/client.ts`、`src/types.ts`
- 测试 `test/unit-activation.test.ts`

**输入** T01 的 isEnabled、T05 的 selectSessions、T06 的 generate 和 T07 的 Git 选项。

**交付接口** `resolveActivation(s: Settings, sourceKey: string): "off" | "first" | "active"`。HookPayload 保留 harness 和来源键，spool 使用相同结构。

## 实施与验收

- [ ] 为未见、已启用、已明确关闭的来源分别执行 Hook 和 spool 重放。关停时不得新建目录或发出生成请求。

```ts
assert.equal(resolveActivation(manual, unseen), "off");
assert.equal(resolveActivation(auto, unseen), "first");
assert.equal(resolveActivation(excluded, unseen), "off");
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-activation.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 在创建 spool 或唤起 daemon 前判定当前来源。首次符合条件的启动建立启用边界并只套用一次历史策略。重放按当前配置重新计算来源范围。
- [ ] 触发后仅选同落点下已启用来源，跳过当前来源的当前会话，按 T06 批处理。MCP 空目录查询与 doctor 不隐式创建项目。关闭来源后测试已挂载的 MCP 仍可检索同落点已有知识。
- [ ] 验证手动开启、默认自动开启、禁用优先、无历史、跨宿主同 ID、启动前后 daemon 一致。同步 docs/contracts.md Hook 与自动接入行为。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(hook): apply source activation on start and replay`。
