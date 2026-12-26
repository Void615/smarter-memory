# 文档中心

> 先看 [README](../README.md) 30 秒了解项目，再按下面的地图跳转。
> 维护约定（改代码要同步改哪篇、口径词表、发版/体检清单）见 [maintenance.md](./maintenance.md)。

## 按目的选文档

| 你想…… | 看这篇 | 读完能得到 |
| --- | --- | --- |
| 3 分钟看懂这个产品是什么、凭什么不一样 | [README](../README.md) → [product.md](./product.md) §1–§4 | 一句话定位、F1–F6 特征、边界与非目标 |
| 马上把它跑起来 | [quickstart.md](./quickstart.md) 路径 A / B | 离线 demo（5 分钟）或接入真实 Codex 的完整步骤与预期输出 |
| 用 TUI 第一次引导、管理和检索记忆 | [tui.md](./tui.md) | 四步一次性引导冷启、左树右内容四入口、统一键位、行内编辑、数据边界 |
| 知道它「不做什么」、对外该怎么讲 | [product.md](./product.md) §5、§12–§13 | 功能边界、术语表、表述红线 |
| 改代码前搞懂内部怎么跑 | [architecture.md](./architecture.md) | 组件图、进程模型、读写路径、守卫、Markdown 回填、成本杠杆 |
| 查命令/环境变量/Hook/MCP/SQLite 字段 | [contracts.md](./contracts.md) | CLI、Hook、MCP、Daemon RPC、schema、env 全表 |
| 做评测或验收 | [evaluation.md](./evaluation.md) + [eval/README.md](../eval/README.md) | 产品侧口径（3×3 矩阵、指标定义、埋点映射、SOP）+ `eval/` 运行手册（SWE-Bench-CL 数据与 pin、provider 配置、判分、CL 指标） |
| 理解为什么这么设计、有什么坑 | [decisions.md](./decisions.md) | 12 条 ADR、已知限制、未决问题 |
| 维护文档 / 发版 | [maintenance.md](./maintenance.md)、[CHANGELOG](../CHANGELOG.md) | 改动→文档映射表、发版检查单、文档体检清单 |
| 看 5 分钟 demo 怎么跑的 | [scripts/demo.sh](../scripts/demo.sh) | 可执行的路径 A（MockRunner，不碰真实环境） |

## 文档体检记录

| 日期 | 结论 |
| --- | --- |
| 2026-12-26 | **v0.2 口径重构**：按「配置驱动 9 页结构 + 控制/业务字段 + 项目内 `.smarter-memory/` + Stop-only 生成 + 页目录→页内检索 + 只编辑反馈」全量重写 README / product / architecture / contracts / quickstart / tui / maintenance / demo.sh，decisions 追加 D16–D20（Supersedes D1/D3/D4/D6/D11），CHANGELOG 记 0.2.0，eval hooks 断言与 README 同步。测试数字：`npm test` 41、`eval:test` 35、`eval:smoke` 13。 |
| 2026-12-26 | **v0.2.1 双 skill**：Skill 拆为使用（`smarter-memory`）与运维（`smarter-memory-ops`）两个，安装器/manifest/doctor/测试同步，decisions 追加 D21，CHANGELOG 记 0.2.1。测试数字：`npm test` 42、`eval:test` 35、`eval:smoke` 13。 |
| 2026-12-26 | **v0.2.2 TUI 重做**：左导航树 + 右内容（记忆 / 生成记录 / 状态 / 运维），统一键位、行内编辑、`/` 页内与跨页检索，daemon 新增 `recent_jobs`；`docs/tui.md` 重写，decisions 追加 D22。测试数字：`npm test` 44、`eval:test` 35、`eval:smoke` 13。 |
| 2026-12-25 | **首次体检**：此前仓库只有单文件 `README.md`（35 KB），无 `docs/`。问题：① 缺独立的产品口径（定位、边界、F1–F6、术语、表述红线）；② 缺「按角色/步骤」的快速上手（只有大段说明，没有可一键跑的离线路径）；③ 缺契约速查表与维护约定（CLI/env/schema 混在 README 里）；④ 缺 CHANGELOG 与 ADR。**已补**：拆分为本目录 7 篇专题 + 索引（本文件）+ CHANGELOG + `scripts/demo.sh`（已在干净临时目录实测通过）；README 重写为入口页；修正 3 处与代码不符的表述（未发布的 npm 安装命令被当作主路径、`LLM=auto` 语义、`SMARTER_MEMORY_DEBUG` 实际未消费）。 |
| 2026-12-25 | **第四轮（Codex Skill 配套）**：新增 `skills/smarter-memory/SKILL.md`（随 install 写到 `~/.agents/skills/smarter-memory/SKILL.md`，可逆）；同步 README / contracts / product / quickstart / tui / architecture / decisions / maintenance / CHANGELOG；测试数字更新为 `npm test` 45、`eval:test` 35、`eval:smoke` 13。 |
| 2026-12-25 | **第三轮（TUI 与本地 Codex provider 同步）**：新增 `docs/tui.md`；同步 README / product / quickstart / architecture / contracts / evaluation / eval README / decisions / maintenance / CHANGELOG；测试数字更新为 `npm test` 42、`eval:test` 35、`eval:smoke` 13。 |
| 2026-12-25 | **第二轮（M4 评测落地同步）**：新增 `eval/`（SWE-Bench-CL 评测基础设施）与 `eval/README.md` 运行手册。同步：README 状态行 / 文档导航 / 路线图 / 已验证 / 开发与测试；`docs/evaluation.md` 状态行、SWE-Bench-CL pin、§7 当前状态；`docs/README.md` 与 `maintenance.md` 文档地图/映射表/发版清单；`CHANGELOG.md`；`.gitignore` 增加 `eval/.cache/`、`eval/runs/` 与 Python 缓存；`package.json` 增加 `eval:smoke / eval:test / eval:doctor` 脚本（`eval/` 不进 npm `files`）。 |

## 文档结构约定

- `docs/` 下文件名固定，不改名、不移动；新增文档需同时更新本文件与 [maintenance.md](./maintenance.md) §1/§2。
- 事实（默认值、字段名、权重、命令输出）只在 `contracts.md` / `architecture.md` 写一次，其它文档链接引用。
- 产品口径只在 `product.md` 改；对外文案（README、分享、Issue 模板）以它为准。
