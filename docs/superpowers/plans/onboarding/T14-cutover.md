# T14 · 移除 TUI 并完成跨宿主验收

新入口覆盖旧引导、生成记录和诊断后再删除旧代码，并验证可交付的安装包。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T12](T12-cli.md)、[T13](T13-skill.md)

## 交付范围

- 修改 `src/cli.ts`、`src/protocol.ts`、`src/daemon/server.ts`、`test/e2e.test.ts`、`scripts/demo.sh`、`eval/lib/memory.mjs`
- 测试 `test/unit-onboarding.test.ts`

**输入** T12 与 T13 的两条路径，计划首页联合验收样例。

**交付接口** 保留 recent_jobs 与通用生成能力。删除 `src/tui/`、`test/unit-tui.test.ts`、旧 onboarding_status/plan/complete/reset RPC、专用状态与命令分支。

## 实施与验收

- [ ] 先把旧 TUI 测试中仍有业务意义的场景迁至 CLI 或 RPC。覆盖主计划中的同 ID、试用、跨宿主纠偏、升级重建和卸载。

```ts
assert.doesNotMatch(help, /\btui\b/);
assert.equal(selected.length, 8);
assert.equal(distHasTui, false);
```

- [ ] 运行 `npm run build && npm run build:test && node --test dist-test/test/unit-onboarding.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 删除旧引导及 docs/tui.md，清理非历史入口和包说明，更新演示、评测与文档索引。历史 ADR 和变更记录保留。
- [ ] 执行 `npm run eval:test`、`npm run eval:smoke`、`bash scripts/demo.sh`、`npm pack --dry-run`，核对无旧入口且 Skill 资料齐全。三平台沿用 CI 矩阵。
- [ ] 核对 PRD.md、TECH_SPEC.md、docs/product.md、docs/architecture.md、docs/contracts.md、docs/maintenance.md 及 README.md 与真实输出一致，按实际交付调整路线图。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `refactor(cli): retire tui after onboarding parity`。
