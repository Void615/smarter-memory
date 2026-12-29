# T04 · 生成和 Dreaming 使用同一模型

支持复用本机通道及直接 API，选择不随首次启动 daemon 的宿主变化。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T01](T01-settings.md)

## 交付范围

- 新增 `src/llm/api-runner.ts`
- 修改 `src/llm/index.ts`、`src/llm/runner.ts`、`src/config.ts`、`src/daemon/entry.ts`、`src/daemon/server.ts`、`src/shell/hook.ts`、`src/shell/mcp.ts`、`src/doctor.ts`
- 测试 `test/unit-provider.test.ts`

**输入** T01 的 Provider，现有 `LLMRunner.run(req: LLMRequest): Promise<LLMResult>`。

**交付接口** `runnerFor(p: Provider): LLMRunner`、`checkProvider(p: Provider): Promise<{ ok: boolean, detail: string }>`。检查默认只验证本机配置。用户确认后可单独执行 `probeProvider(p: Provider): Promise<{ ok: boolean, detail: string }>`，区分本地配置通过和已实际调用。

## 实施与验收

- [ ] 本地 HTTP 桩记录 extract 与 dream 两次请求，模拟有效响应、认证失败和非结构化响应。再用不同宿主启动 daemon 验证选定模型不变。

```ts
assert.deepEqual(requests.map(x => x.model), ["chosen", "chosen"]);
assert.equal(agentStarts, 0);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-provider.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 为 OpenAI Compatible 实现直接 HTTP Runner。使用 Base URL 下的 chat/completions、选定 Model 和 API Key，发送现有 system、prompt 与输出结构约束，映射结果、用量和耗时。
- [ ] 本机通道复用三个现有 Runner。正式任务读取生效的用户配置，移除依触发宿主切换模型的路径。更新配置后下一任务生效，保留测试 mock。
- [ ] 错误说明不回显密钥，不自动切换通道。API 缺少 usage 时保留未知状态。同步 docs/contracts.md、docs/architecture.md 的模型选择与计量口径。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(llm): share a configured provider and support direct API`。
