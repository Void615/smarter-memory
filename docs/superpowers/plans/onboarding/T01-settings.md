# T01 · 用户级配置和启用优先级

规则写在用户侧，记忆结构由各项目的 YAML 控制。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** 无

## 交付范围

- 新增 `src/settings.ts`
- 修改 `src/config.ts`、`src/types.ts`
- 测试 `test/unit-settings.test.ts`

**输入** `src/adapters/types.ts` 的 HarnessId 和 `src/config.ts` 的 AppConfig.home。

**交付接口** `defaults(): SetupDraft`、`loadSettings(home: string): Settings | null`、`saveSettings(home: string, value: Settings): void`、`isEnabled(s: Settings, sourceKey: string): boolean`。`Settings` 含 sources、modules、provider、autoEnable、windowDays、coldStart、ignoreGit、overrides。

## 实施与验收

- [ ] 加载临时用户目录，验证无配置返回 null、不写盘，保存再读取值相同，手动关闭优先于自动启用，未选择宿主永不自动启用。

```ts
const s = defaults();
assert.deepEqual([s.autoEnable, s.windowDays, s.coldStart.limit, s.ignoreGit], [true, 7, 5, true]);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-settings.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 定义 `Provider = { kind: HarnessId } | { kind: "api", baseUrl: string, model: string, keyEnv: string }`。正式设置要求 provider，草稿允许缺失。用户级 `~/.smarter-memory/config.yaml` 仅引用本机密钥变量。sources 与各宿主 modules 分开保存。
- [ ] 将取消勾选的已知项目记为关闭。将项目例外按来源键保存，区分明确关闭、明确开启和未设置。全局停用沿用现有标志。冷启模式保存规则，不保存一次性会话选择。
- [ ] 配置写回不改项目 config.yaml，诊断序列化不含密钥。同步 docs/contracts.md 的文件布局。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(config): persist user integration preferences`。
