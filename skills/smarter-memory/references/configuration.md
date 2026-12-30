# 模型与配置

本资料说明模型选择、用户级设置、项目级 `config.yaml` 与宿主模块授权。涉及接入/变更配置时优先通过 `smarter-memory setup` 草稿、计划和确认流程完成（见 `references/onboarding.md`），不要直接手改不受管的状态文件。

## 1. 统一模型（生成与 Dreaming 共用）

- 一个显式 `provider` 同时用于会话生成（deposit）和 Dreaming；触发任务的宿主不决定模型通道。
- `provider` 可以是本机 Agent 配置 `{ "kind": "codex" | "claude" | "antigravity" }`，或 OpenAI Compatible `{ "kind": "api", "baseUrl": "...", "model": "...", "keyEnv": "ENV_NAME" }`。
- 直连 API 不启动本地 Agent；密钥只从本机环境变量 `keyEnv` 读取，不写入配置、预览、诊断或历史输出。对话只询问/展示变量名和是否已配置，不要求用户粘贴密钥。
- `setup check` 只做本地配置检查，不发模型请求；需要验证连通性时先说明并获得同意，再用 `setup trial` 发一次最小请求。
- 配置无效时任务失败并提示修复，不自动切换到其他账户或通道；`SMARTER_MEMORY_LLM=mock` 仅用于离线/测试。

## 2. 用户级设置 `$SMARTER_MEMORY_HOME/config.yaml`

默认位于 `~/.smarter-memory/config.yaml`，随 `setup apply` 或用户明确要求修改：

| 字段 | 含义 |
| --- | --- |
| `sources` | 选中的来源宿主（`codex` / `claude` / `antigravity`）；未选中宿主不会自动启用 |
| `modules` | 按宿主保存的授权模块：`guidance` / `mcp` / `hook` / `skill` |
| `provider` | 统一模型配置（见上） |
| `autoEnable` | 新发现项目未来自动启用（`true`）还是手动启用（`false`） |
| `windowDays` | 发现窗口，默认滚动 7 天 |
| `coldStart` | 首次历史策略：`{ "mode": "recent", "limit": 5 }` / `window` / `skip` |
| `ignoreGit` | 是否向项目 `.gitignore` 追加 `.smemory/`（默认是；仅 Git 项目且保留原规则、不重复追加） |
| `overrides` | 按来源键记录的显式开启/关闭例外（`"on"` / `"off"`） |

用户的显式选择可以预填到 setup 草稿；任何修改都先展示影响和文件差异，确认后才写盘。

## 3. 宿主模块授权与文件归属

- `guidance`：写入宿主托管规则块（影响主动召回、纠偏与上下文占用）；关闭时不写对应块，保留 MCP 时仍提供工具说明。
- `mcp`：挂载 MCP 工具（`memory_pages` / `memory_search` / `memory_add` / `memory_edit`）；关闭时宿主不提供这些工具，仍可用 CLI 与 Markdown。
- `hook`：注册 `SessionStart` 异步触发；关闭只影响自动触发，不影响用户确认的首次冷启。
- `skill`：安装一份带 `references/` 资料的 `smarter-memory` Skill；关闭时 CLI 仍可独立使用，预先独立安装的 Skill 与受管文件按安装清单区分保留。
- 检查结果区分「主动关闭/未选中」与「本应启用但缺失」；不要把手动关闭的模块报成故障。

## 4. 项目级 `.smemory/config.yaml`

项目记忆结构由 `<project>/.smemory/config.yaml` 定义（缺失时使用内置 9 页预设）：

- `pages.<id>`：`title`、`description`、`fields`（业务字段 map）、可选 `include` / `exclude` / `signals`。页 id 与字段名必须符合配置校验；`signals` 是全空/全非法则恒运行。
- `limits.title_max` / `limits.field_max`：标题与字段长度上限。
- `dream`：自动 Dreaming 开关、阈值、L3 `MEMORY.md` 章节与篇幅上限、L2 `wiki/*.md` 上限与引导语。向导在选完项目后统一询问自动 Dreaming（默认关闭），确认后更新所选项目的 `dream.enabled`。关闭时保留已有文档，可手动触发。
- 修改后用 `smarter-memory pages`、`doctor` 以及一轮生成/检索核对；配置错误会阻止生成并在 `doctor` 报 FAIL。daemon 每次请求重新读取 config，改完无需重启。
- 旧 `config.json` 不再读取；存在时需迁移为 `config.yaml`。

## 5. 数据流与边界

- 原始会话保留在宿主；生成可把压缩后的会话内容、命令片段和相关已有条目发送给所选服务；Dreaming 使用项目条目、已有文档和 `PINNED.md`。
- 凭据由本机环境变量提供，不写入项目 YAML、setup 草稿、计划、诊断或历史输出；不要把密钥、令牌、未脱敏日志放进配置或对话。
- 非 Git 项目跳过 Git 忽略；已跟踪文件不会自动取消跟踪；停用来源不清理共享知识。
- 修改模型或授权后可用 `setup inspect --json` / `setup check --json` 查看现状，或按 `references/troubleshooting.md` 排查。
