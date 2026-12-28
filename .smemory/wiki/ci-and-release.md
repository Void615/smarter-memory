# CI Pipeline、分支保护与 npm 发版

## 本地验证与 CI 门禁
- **CI 定义**：`.github/workflows/ci.yml` [itm_b5f75d88f5]。
- **本地验证命令** [itm_b5f75d88f5]：
  - `npm test`
  - `npm run eval:smoke`
  - `npm pack --dry-run`
- **CI 必过 4 项检查**：`Test (ubuntu-latest)`、`Test (macos-latest)`、`Smoke & Pack`、`Version Guard` [itm_b5f75d88f5]。

## main 分支保护与 PR 合并规则
- 适用范围：GitHub 仓库 `Void615/smarter-memory` 的 `main` 分支（Ruleset ID `30553832`） [itm_50923d08e9]。
- 禁止直推 `origin/main` [itm_50923d08e9]。
- PR 仅允许 **Rebase and merge**，合并后自动删除远端源分支，合并前必须通过上述 4 项 CI 检查 [itm_50923d08e9]。
- **版本守卫**：仅带 `release` 标签的 PR 允许变更版本号，防止常规迭代误改版本号合入主分支 [itm_50923d08e9]。

## npm 发版规范与 2FA 避坑
- **官方源与预发布 tag**：发布必须显式指定官方源 `--registry=https://registry.npmjs.org`，alpha 预发布使用 `--tag alpha` [itm_4e733d34c5]。
- **禁止在 Agent 非交互终端直接执行 `npm publish`** [itm_1fbaeba7bc]：
  - **原因**：npm 发版会触发浏览器 2FA 交互确认，非交互后台终端无法完成回车授权而卡死。
  - **正确流程**：由用户在本地交互终端执行 `npm publish --tag alpha --registry=https://registry.npmjs.org` 完成 2FA 授权，随后核验线上版本并走带 `release` 标签的 release PR [itm_4e733d34c5] [itm_1fbaeba7bc]。
