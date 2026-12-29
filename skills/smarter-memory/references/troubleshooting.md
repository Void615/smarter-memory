# 排障、停用与卸载

本资料覆盖接入后的问题定位、状态检查、停用和卸载。所有检查命令默认只读，不写项目文件、不启动模型请求。

## 1. 先跑只读检查

- `smarter-memory doctor --json`：环境与安装体检（Node/sqlite、config、daemon、LLM provider、hooks、MCP、guidance、skill、Claude/Antigravity 插件）。区分 `SKIP`（主动关闭或未选中）与 `WARN`/`FAIL`（本应启用但缺失或错误）。
- `smarter-memory setup inspect --json`：只读查看 settings/config 有效性、Provider 摘要、`agents → projects → sessions` 数量与处理进度、安装/信任状态、最近历史、待人工步骤。
- `smarter-memory setup check --json`（stdin 可传草稿）：本地可用性、阻塞条件、是否需要一次显式试用来验证连通性；不调用模型。
- 查看日志与状态：`smarter-memory status --json`、`smarter-memory daemon status`，项目日志在 `.smemory/runtime/daemon.log`，spool 在 `.smemory/runtime/spool/`。

## 2. 常见现象与处理

| 现象 | 先查什么 | 常见原因与处理 |
| --- | --- | --- |
| 新会话后没有自动整理 | `doctor` 的 `hooks` / 插件检查、`setup inspect` 的 `manual_steps`、`.smemory/runtime/spool/` 与 `daemon.log` | Codex 未在 `/hooks` 信任新 Hook；Claude Code / Antigravity 需要重载或新开会话；插件未安装或被主动关闭；来源未选中或手动模式未开启；daemon 启动失败或 provider 不可用 |
| `memory_pages` / `memory_search` 等 MCP 工具看不到 | `doctor` 的 `mcp` / `claude_plugin` / `antigravity_plugin`，宿主 `/mcp` 与重载 | 对应宿主模块被关闭、未执行安装、需要重载宿主；`setup options` 的 `modules` 可核对当前授权 |
| Skill 未加载或资料缺失 | `doctor` 的 `skill` / 插件检查；`setup options --json` 的 `host_files`；`setup inspect --json` | 文件缺失或不完整（如 `references/` 下分册缺失）；重新执行受管安装/`setup apply` 或安装会恢复缺失文件，用户修改过的文件与预先独立安装的 Skill 按安装清单保留 |
| `skill` 或多宿主检查显示 `SKIP` | `setup inspect --json` 的来源选择与模块授权 | 主动关闭或未选中是预期行为，不是故障；需要时重新配置并确认 |
| 召回为空 | `smarter-memory pages --json` 各页 active 计数；`setup inspect --json` | 新项目尚未冷启（首次策略为跳过历史或未选中会话）；页选错或 query 与标题/字段差异过大；生成低信号跳过；检查 `status` 与生成记录 |
| 配置改了不生效或生成被阻止 | `doctor` 的 `memory_config`，`smarter-memory pages` / `status` | `config.yaml` 语法、非法页/字段、`dream.l3.sections` 的 `wiki_index` 数量错误会阻止生成；仍在使用旧 `config.json`；改错项目根（`.smemory/` 位于上级目录） |
| Provider 报错或本地检查失败 | `setup check --json` 的 `provider.local.detail`、`doctor` 的 `llm_provider` | API 的 `baseUrl`/`model` 无效或 `keyEnv` 环境变量未设置；本机 Agent CLI/配置未就绪。配置无效不会自动切换账户或通道；修好配置后重试 |
| 生成或 Dreaming 失败 / 部分失败 | `setup inspect --json` 的 `history` 与 `status` 指标 | 看失败批次原因与可重试会话；`setup plan` 重新预览会只选未完成会话；不要凭 Hook 计数判断可用 |
| daemon 不可达或行为像旧版本 | `daemon status`、`daemon.log`、`doctor` 的 `daemon` | 升级后旧 daemon 仍在运行时执行 `smarter-memory daemon stop`，下次请求会懒启动新进程；检查 socket/权限与环境变量是否指向预期 home |
| 权限/路径异常 | `doctor` 的 `data_home` / `memory_dir`、环境变量 | 确认 `SMARTER_MEMORY_HOME`、宿主 home 与 `--cwd` 指向预期位置；被拒绝访问时修复目录写入权限 |

## 3. 排障时守住边界

- 不要在未确认前直接改 `.smemory/memory.db`、删除用户配置或项目 `.smemory/`。
- 不要把密钥、令牌写进命令行参数、配置文件或输出；需要密钥时由用户在环境变量中设置，只检查变量名是否存在。
- 测试或排障时使用临时目录、测试配置与模拟服务（可设 `SMARTER_MEMORY_LLM=mock`），不要消耗真实模型额度或改动真实用户配置。
- 用户要求修改来源、模型、模块授权或新项目策略时，按 `references/onboarding.md` 用 `setup plan` 预览并取得确认后再 `setup apply`。

## 4. 停用与卸载（先说明影响并取得明确确认）

- 临时停用：`smarter-memory disable` 写入停用标志并停止 daemon，Hook 静默退出；`smarter-memory enable` 恢复。停用不会删除已有记忆。
- 卸载：`smarter-memory uninstall --target codex|antigravity|claude|all|auto`。按安装清单移除受管 Hook、MCP 托管块、规则块、插件和 Skill 文件，并还原安装前备份；用户修改过的文件与独立安装的 Skill 会保留；项目 `.smemory/` 与 `.gitignore` 变更保留，不删除用户记忆。
- 清空项目记忆：`smarter-memory clear --yes` 是破坏性操作，会清空当前项目记忆与派生文档（保留 `PINNED.md`），必须先向用户说明并取得明确确认。
- 卸载或修改后可再次运行 `setup inspect --json` / `doctor --json` 核对宿主与项目状态。
