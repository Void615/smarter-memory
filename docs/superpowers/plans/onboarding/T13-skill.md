# T13 · 合并 Skill 并支持安装前问答

从开源仓库直接获得一份可独立安装的 Skill，Agent 能按相同决策完成接入与使用。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** [T07](T07-install.md)、[T09](T09-add.md)、[T11](T11-setup.md)

## 交付范围

- 新增 `skills/smarter-memory/references/` 下的 `onboarding.md`、`configuration.md`、`memory.md`、`troubleshooting.md`
- 修改 `skills/smarter-memory/SKILL.md`、`src/adapters/types.ts`、`src/adapters/codex.ts`、`src/adapters/claude.ts`、`src/adapters/antigravity.ts`、`src/doctor.ts`、`test/unit-skill.test.ts`、`README.md`
- 测试 `test/unit-skill-bundle.test.ts`

**输入** T11 的结构化 CLI、T09 的四个工具、T07 的安装记录及文件归属。

**交付接口** 单一入口 `skills/smarter-memory/SKILL.md` 加按需读取的相对路径资料，支持整目录独立分发。安装、检查和卸载按文件记录管理。

## 实施与验收

- [ ] 用临时宿主验证三端嵌套资料完整。用相同问答输入回放 T11，比较模型、来源、计划、确认与取消结果。

```ts
assert.deepEqual(installedSkillNames, ["smarter-memory"]);
assert.deepEqual(agentPlan, cliPlan);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-skill-bundle.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 主 Skill 负责分流。分册覆盖未安装 CLI 的委托、模型和配置、主动记忆、检索与排障。委托授权后才应用变更，不把 CLI 人工编辑当 Agent 纠偏。
- [ ] 改宿主打包和还原逻辑，合并并移除旧 smarter-memory-ops 源目录。既有独立安装和用户编辑的文件按清单保留。README 提供 Skill 目录链接和可复制的安装委托语。
- [ ] 检查 npm 包含全部参考文件，验证先装 Skill 再接入和卸载。同步 docs/contracts.md、docs/quickstart.md、宿主描述与错误提示。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(skill): unify agent setup and memory workflows`。
