# T07 · 模块化安装与 Git 忽略

用户可以先看每个宿主将发生的具体变化，再选择安装模块和是否忽略记忆目录。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T01](T01-settings.md)

## 交付范围

- 新增 `src/git-ignore.ts`
- 修改 `src/installer.ts`、`src/doctor.ts`、`src/adapters/types.ts`、`src/adapters/codex.ts`、`src/adapters/claude.ts`、`src/adapters/antigravity.ts`、`src/recall-instructions.ts`
- 测试 `test/unit-install-options.test.ts`

**输入** T01 的 Settings、既有 InstallManifest 和每个宿主的安装及卸载逻辑。

**交付接口** `planInstall(cfg: AppConfig, settings: Settings, roots: string[]): InstallPlan`、`applyInstall(plan: InstallPlan): InstallResult`。计划含 paths、模块、变更动作和手动步骤。

## 实施与验收

- [ ] 临时目录分别模拟三个宿主。关闭规则但保留 MCP，关闭 Hook 但保留 Skill。预览无写入，实际文件与预览一致。

```ts
assert.deepEqual(changedPaths, previewPaths);
assert.equal(countIgnoreEntries(repo), 1);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-install-options.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 按模块拆分宿主文件和托管块生成，未授权或主动关闭的模块区别于缺失。仅选会话源时验证该宿主配置零写入。重配仅处理受管差异，卸载保留用户原文件及自行安装内容。
- [ ] Git 只保留是否忽略一个选项。启用后在相应项目写入匹配该 .smemory/ 的规则，保留原内容。重复落点只处理一次，非 Git 和关闭时不写。
- [ ] 覆盖同目录两个宿主、重装及卸载、已有忽略规则、用户修改文件。同步 docs/contracts.md 安装章节和 docs/quickstart.md。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(install): preview and apply module-level choices`。
