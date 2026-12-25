# Changelog

本文件记录 Smarter Memory 所有值得注意的变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- 文档体系：`docs/` 新增 8 篇（1 篇索引 + 7 篇专题）——`docs/README.md`（文档地图）、`product.md`（产品口径权威）、`architecture.md`、`contracts.md`、`quickstart.md`、`evaluation.md`、`decisions.md`、`maintenance.md`。
- `scripts/demo.sh`：离线 5 分钟演示（MockRunner，临时 `SMARTER_MEMORY_HOME` / `CODEX_HOME`，不碰真实环境）。

### Changed

- `README.md` 重写为入口页：定位一句话 → 特征 → 不是什么 → 快速上手（离线 demo / 接入真实 Codex / 日常掌控）→ 四类记忆 → 架构简图 → 文档导航 → FAQ。
- `package.json` 的 `files` 增加 `docs`，使 npm 包页面中的文档链接可用（发布仍暂缓）。
- 文档修正（与实现对齐）：
  - npm 包尚未发布：快速上手主路径改为源码构建 / `npm link` / `npm pack`，不再把 `npm install -g smarter-memory` 当现成路径；
  - `SMARTER_MEMORY_LLM=auto` 当前与 `codex` 同路径（无可用性探测）；
  - `SMARTER_MEMORY_DEBUG` 在配置中读取但当前版本无日志消费，标注为预留。

## [0.1.0] - 2026-12-25

首个公开原型版本（V1，M1–M3 落地）。GitHub：<https://github.com/Void615/smarter-memory>；npm 发布暂缓。

### Added

**底座（M1）**

- 单一 TypeScript npm 包，Node ≥ 22.5，存储用内置 `node:sqlite`，零原生依赖；`dist/` 为 CommonJS 构建产物。
- 单实例本地 daemon（Unix Socket），懒启动（`START_WAIT_MS` 2.5 s）、空闲 60 s 退出；Hook / MCP / CLI 均为薄壳，经 daemon 统一读写。
- SQLite 真源（9 表：`meta / projects / items / revisions / sessions / pushes / jobs / metrics / md_files`）+ 每项目 4 个 Markdown 视图；项目解析读 Codex `state_<N>.sqlite`（损坏回退旧版本）+ 会话 JSONL 兜底。
- 四类记忆页：`nav`（代码导航）、`convention`（业务约定）、`pitfall`（踩坑避坑）、`recent`（近期动态），各带收录/排除标准与 triggers（paths / commands / keywords / error_fingerprints）。
- CLI：`install`、`uninstall`、`doctor`、`bootstrap`、`status`、`list`、`show`、`search`、`mutate`、`sync`、`clear`、`disable`、`enable`、`daemon`、`version`、`help`。

**冷启与沉淀 DAG（M2）**

- `bootstrap`：取最近 k（默认 5）个 Codex 会话批量沉淀；`sessions` 表保证幂等。
- Stage1 确定性压缩（纯函数，0-LLM）：保留近期消息、命令成败、涉及文件、关键行；fixture 实测压缩率 ≥70%。
- 四类局部 DAG：信号门控 → `extract` → 条件 `reconcile` → `applyOps` 守卫落库；无信号类别不调用 LLM。
- 防回滚守卫：`blocked_protected`、`blocked_resurrect`、`missing_item`；无保护同名 create 自动 merge。
- LLM 双 Runner：`CodexRunner`（`codex exec`，自动探测 `--no-read-memories` 并回退 `-c features.memories=false`，`--ephemeral --disable hooks --sandbox read-only --output-schema --json`，`SMARTER_MEMORY_INTERNAL=1` 递归守卫，超时 180 s）与 `MockRunner`（确定性、离线）。

**在线消费与自愈（M3）**

- 5 个 0-LLM Fail-open Hook（`SessionStart` 摘要 ≤400 字、`UserPromptSubmit` / `PreToolUse` 最多 2 条、`PostToolUse` 最多 1 条、`Stop` 仅入队），默认预算 25/20/15/10/10 ms；会话级去重（`pushes`）；Stop 去抖 1.5 s + `spool/` 兜底。
- MCP（stdio）：`memory_search` 三段深查（分类路由 → 词法打分 → 短路阀 / 仅歧义时 Judge 精排，阈值 0.35，失败 `judge_fallback`）；`memory_mutate`（agent 纠偏 → `protection=1`，带 reason 与 revision）。
- 手改回填：Markdown `sm:item` 锚点 + `md_files.last_hash` 检测；手改 → `protection=2` 并留 revision。
- 全链路计量：`llm_calls / tokens / hooks / searches / deposits / deposit_skipped / job_errors / markdown_human_edits / mutations / by_kind`。
- 安装器：`install` 幂等增量（5 个 Hook 事件 + `config.toml` 托管块 + 首次快照 manifest）；`uninstall` 精确还原。
- 测试：`npm test` 36 项全绿（21 单测 + 15 步 E2E）。测试期间修复 6 个真实缺陷：
  1. 二次 `install` 覆盖首次快照导致 `uninstall` 残留空 event 数组；
  2. `state_<N>.sqlite` 损坏未回退旧版本；
  3. state DB 可用时 JSONL 兜底把其他项目会话混入 `default`；
  4. 命令子串匹配误判（`pnpm test` 命中 `npm test`）改为命令词边界匹配；
  5. 中文全角冒号/顿号后的路径漏识别；
  6. `metrics` 缺 `job_errors` 字段。

**文档**

- `README.md`（中文）：快速开始、问题定义、架构图与代码结构、四类记忆模型、读写路径、防回滚锁、Markdown 回填、CLI 参考、Hook/MCP 契约、双 Runner、成本杠杆、环境变量、数据目录、3×3 评测口径、测试说明、已知限制、路线图、MIT。

### Known limitations

- 仅支持 macOS / Linux（Unix Socket）；Windows 未支持。
- 仅对接 Codex（hooks + MCP）；单机、单用户、项目级，不支持跨项目/团队共享。
- M4 评测脚手架（SWE-Bench-CL 等 3×3 矩阵自动跑）未实现，见 `docs/evaluation.md`。
- `SMARTER_MEMORY_LLM=auto` 当前等同 `codex`；`SMARTER_MEMORY_DEBUG` 为预留。
- npm 包未发布（`package.json` 已补发布元数据，`npm pack` 已验证）；`gh` 临时凭证已清理。

[Unreleased]: https://github.com/Void615/smarter-memory/compare/v0.1.0...main
[0.1.0]: https://github.com/Void615/smarter-memory/releases/tag/v0.1.0