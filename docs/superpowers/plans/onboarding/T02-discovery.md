# T02 · 按宿主发现项目和会话

只读列出三种宿主的元信息，避免先指定目录才能选择来源。

[总计划与公共约束](../2026-12-29-onboarding.md) · [产品设计](../../specs/2026-12-29-onboarding-design.md) · **前置** 无

## 交付范围

- 新增 `src/discovery.ts`
- 修改 `src/adapters/types.ts`、`src/adapters/codex.ts`、`src/adapters/claude.ts`、`src/adapters/antigravity.ts`、`src/project-resolver.ts`
- 测试 `test/unit-discovery.test.ts`

**输入** 各适配器的会话元信息读取能力和 `HarnessId`。

**交付接口** `discover(harness: HarnessId, sinceMs?: number): SourceProject[]`。`SourceProject` 含 harness、projectId、sourceKey、name、root、sessions。`SessionRef` 含 sourceKey、sessionId、path、lastActiveMs。`sourceKey` 为 `JSON.stringify([harness, projectId])`。

## 实施与验收

- [ ] 构造两个同目录、同会话 ID 的宿主和一个未选择宿主。验证列表分组、最近活动排序、根目录无新增文件。另测空项目及同名异目录。

```ts
assert.equal(new Set(projects.map(p => p.sourceKey)).size, 2);
assert.equal(new Set(projects.map(p => p.root)).size, 1);
```

- [ ] 运行 `npm run build:test && node --test dist-test/test/unit-discovery.test.js`，确认新增断言因目标能力缺失而失败。
- [ ] 按宿主读取本地索引或会话头。优先用原生项目标识，没有时以宿主内规范工作区路径作为 projectId。Codex 取 cwd，Claude 读取项目会话元信息，Antigravity 取 workspace URI。
- [ ] 只在确定落点时沿用 findProjectRoot。不可把不同宿主按物理目录合并展示。发现阶段不启动 daemon，不解析完整对话作为生成输入。
- [ ] 按宿主分别覆盖近 7 天和指定的更早范围。手动指定工作区允许会话列表为空。同步 docs/architecture.md。
- [ ] 重跑上面的定向测试，再运行 `npm test`，两者应通过。检查差异，只暂存本卡代码、测试与文档，单独提交 `feat(discovery): enumerate projects and sessions by harness`。
