# Smarter-Memory 工作雷达

## 项目脉络
- **定位与记忆分层**：Smarter-Memory 是项目本地结构化记忆系统，经由 L0 会话轨迹清洗与沉淀生成 L1 结构化事实条目，再由 Dreaming Engine 提炼 L2 专题文档（`.smemory/wiki/`）与 L3 顶层雷达（`.smemory/MEMORY.md`） [itm_afc9a4c345] [itm_ef3e015499]。
- **核心入口**：
  - Stage 1 轨迹清洗与 FactPack 构建：`src/deposit/stage1.ts:47-107`（`summarizeCommand`、`buildFactPack`）；单会话冷启 `SMARTER_MEMORY_LLM=agy smarter-memory bootstrap --k 1`，L2/L3 整合 `smarter-memory dream` [itm_afc9a4c345]。
  - 存储与可观测性：`src/store/schema.ts:75-85`、`src/store/store.ts:491-561`、`src/daemon/server.ts:493-513`（含 `metrics` / `jobs` / `revisions` 表与 `.smemory/runtime/daemon.log`）；通过 `smarter-memory status`、`recent_jobs` RPC 或 TUI「生成记录」查看明细 [itm_46065a40bc]。
- **本地验证与 CI**：本地执行 `npm test`、`npm run eval:smoke`、`npm pack --dry-run`；CI 配置在 `.github/workflows/ci.yml`，必过 `Test (ubuntu-latest)`、`Test (macos-latest)`、`Smoke & Pack`、`Version Guard` 4 项检查 [itm_b5f75d88f5]。

## 核心红线与约定
- **主分支与 PR 策略**：`Void615/smarter-memory` 的 `main` 分支（Ruleset ID `30553832`）禁止直推 `origin/main`；PR 仅允许 **Rebase and merge**（合并后自动删除远端源分支），且须通过全部 4 项 CI 检查；仅带 `release` 标签的 PR 允许变更版本号 [itm_50923d08e9]。
- **npm 发版约束**：发版必须显式指定官方源 `--registry=https://registry.npmjs.org`，alpha 预发布使用 `--tag alpha`，且须由用户在本地交互终端完成浏览器 2FA 授权 [itm_4e733d34c5] [itm_1fbaeba7bc]。

## 高频避坑与环境
- **Stage 1 命令摘要丢失**：`src/deposit/stage1.ts` 的 `summarizeCommand` 仅取首行，会被 Antigravity 日志固定的 `Created At: <timestamp>` 吞没，清洗时需跳过元信息头行再提取真实输出/报错 [itm_9c3f37910c]。
- **Stage 1 长会话截断错位**：`src/deposit/stage1.ts` 对对话取末尾（`users.slice(-5)` / `assistants.slice(-4)`），但命令等段截断方向相反，导致长会话后半段改动与验证记录丢失，需统一各段截断/采样方向 [itm_e01a25e872]。
- **agy 批处理超时断连**：使用 `SMARTER_MEMORY_LLM=agy` 执行 `bootstrap` 或 `dream` 常耗时 4–5 分钟，默认 60s daemon 空闲超时会中途断连，需调大 `SMARTER_MEMORY_IDLE_TIMEOUT_MS`（如 `600000` 或 `900000`） [itm_137c81927f]。
- **非交互终端 `npm publish` 卡死**：Agent 后台非交互终端无法完成 npm 浏览器 2FA 确认，必须交由用户在本地交互终端发布并核验后再走 release PR [itm_1fbaeba7bc]。
- **插件安装路径与会话刷新**：Antigravity 插件 6 文件位于 `~/.gemini/config/plugins/smarter-memory/`，安装清单位于 `~/.smarter-memory/install-manifest.json`；重装/卸载后既有活跃会话可能仍挂载旧 `mcp.js` 进程，需新开会话生效 [itm_7b797be9aa]。

## L2 专题文档
- `.smemory/wiki/deposit-pipeline.md` — 记忆沉淀 Stage 1 清洗、Dreaming 执行、已知避坑与可观测排查
- `.smemory/wiki/ci-and-release.md` — CI Pipeline、main 分支保护规则与 npm alpha 发版 SOP

## L1 页目录速查
细节请通过 `memory_pages` + `memory_search(page, query)` 按页下钻：
- `nav` (3) · `pitfall` (3) · `environment` (2) · `convention` (1) · `experience` (1) · `pointer` (1)
- 当前无活跃条目：`recent` (0) · `preference` (0) · `term` (0)
