---
name: smarter-memory-ops
description: 运维 Smarter Memory：从零到环境 ready 安装与接入（npm 包或 git clone 本地构建，支持 Codex、Antigravity 与 Claude Code），用 CLI 自检、初始化、冷启、查询、人工编辑、停用与卸载（install / uninstall / doctor / init / bootstrap / status / pages / list / show / search / edit / clear / disable / enable / daemon / tui），编辑 <project>/.smemory/config.yaml 调整页结构、业务字段、收录规则、signals、limits 与 L2/L3 章节结构，排查「记忆没生成 / 召回为空 / 配置不生效 / MCP 工具没加载」等问题。用户问怎么开启、怎么从零搭起来、怎么看或改记忆、怎么调整优化记忆结构、为什么没沉淀时使用；日常会话中召回与纠偏编辑记忆内容用 smarter-memory skill，不要用本 skill。
---

# Smarter Memory（运维 · 从零到 Ready / CLI / 配置 / 排障）

Smarter Memory 的项目数据都在 `<project>/.smemory/`：`config.yaml`（页与字段结构、L2-L3 章节结构）、`memory.db`（L1 SQLite 条目）、`wiki/*.md`（Dream 按需综合的 L2 专题文档）、`MEMORY.md`（Dream 提炼的 L3 顶层雷达）、可选人工维护的 `PINNED.md`（置顶规则，最高权威），以及 `runtime/`（`daemon.pid`、`daemon.log`、`spool/`）。全局 `~/.smarter-memory/` 只放安装清单 `install-manifest.json`、`disabled` 标志与 skill 备份。宿主侧通过适配器接入：
- **Codex**：`~/.codex/hooks.json`（仅 SessionStart）、`~/.codex/config.toml` 的 MCP 托管块、`~/.codex/AGENTS.md` 浅召回指令托管块（可用 `--no-agents-md` 跳过），以及 `~/.agents/skills/{smarter-memory,smarter-memory-ops}/SKILL.md`。
- **Antigravity**：原生 Plugin 目录 `~/.gemini/config/plugins/smarter-memory/`（内含 `plugin.json`、`hooks.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/`），不改用户已有配置。
- **Claude Code**：skills-directory plugin 目录 `~/.claude/skills/smarter-memory/`（内含 `.claude-plugin/plugin.json`、`hooks/hooks.json`、`.mcp.json`、`skills/`），自动加载、删目录即卸载；另在 `~/.claude/CLAUDE.md` 写浅召回托管块（可用 `--no-agents-md` 跳过）。

所有命令都支持 `--cwd DIR` 指定项目目录，查询类命令支持 `--json`；项目根从 cwd 向上找 `.smemory/` 锚定（自动跳过全局 `SMARTER_MEMORY_HOME`），不要求 git 仓库。

## 何时使用

- 用户想从零安装、构建、接入 Codex / Antigravity / Claude Code，并验证环境 ready。
- 用户问 Smarter Memory 怎么开启 / 关闭、怎么看或改记忆、为什么没生效、怎么调整页结构或字段。
- 需要安装、自检、冷启、重置引导、清空、停用、卸载、看 daemon 日志或升级后重装。
- 需要修改或优化 `.smemory/config.yaml`（增删页、改字段、调 signals / include / exclude / limits / dream 章节与规则）。

**不要用**：普通任务里查记忆、纠偏编辑或按用户要求新增条目（那是 `smarter-memory` skill 的 `memory_pages / memory_search / memory_add / memory_edit`，内容编辑别用 CLI 代劳）。

---

## 0. 从零到环境 Ready（闭环 SOP）

按顺序推进，每一步确认状态后再进入下一步；遇到人工门禁停下来提示用户完成，不要跳过或伪造结果。

### Step 0：探测现状

```bash
node -v                                     # 需要 >= 22.5.0（内置 node:sqlite）
which smarter-memory && smarter-memory version || echo "CLI 未安装"
which codex && codex --version || echo "未检测到 codex"
which agy && agy --version || ls -d ~/.gemini 2>/dev/null || echo "未检测到 antigravity"
which claude && claude --version || ls -d ~/.claude 2>/dev/null || echo "未检测到 claude code"
```

- 若 `smarter-memory` 已安装，先跑 `smarter-memory doctor --json` 看现有缺口与 FAIL/WARN。
- 与用户确认本次要接入的宿主（`codex` / `antigravity` / `claude` / `all`）以及目标项目根目录。

### Step 1：安装或升级 CLI（双路径）

- **路径 A：npm 包安装**（已发布或使用预发标签时）
  ```bash
  npm install -g smarter-memory          # 正式版
  # 或预发阶段：
  npm install -g smarter-memory@alpha
  ```
- **路径 B：`git clone` 源码本地构建**（未发包或联调最新代码时）
  ```bash
  git clone https://github.com/Void615/smarter-memory.git
  cd smarter-memory
  npm install && npm run build && npm link
  ```
- **升级提示**：若本机已有旧版 daemon 在跑，升级后先执行 `smarter-memory daemon stop`，下次请求会懒启动新版本进程。

### Step 2：接入宿主（幂等、可逆）

```bash
# 按需先预览：加 --dry-run
smarter-memory install --target codex         # 仅 Codex（含 ~/.codex/AGENTS.md 托管块，可用 --no-agents-md 跳过）
smarter-memory install --target antigravity   # 仅 Antigravity（写入原生 Plugin 目录）
smarter-memory install --target claude        # 仅 Claude Code（写入 skills-directory plugin + ~/.claude/CLAUDE.md 托管块）
smarter-memory install --target all           # 同时接入 Codex、Antigravity 与 Claude Code
smarter-memory install --target auto          # 自动探测已安装宿主
```

### Step 3：人工门禁（agent 不可代劳，停下提示用户）

- **Codex**：
  1. 确认本地 Codex provider / 认证可用（无登录或离线演练时，询问用户是否使用 `SMARTER_MEMORY_LLM=mock`）。
  2. 打开 Codex 执行 `/hooks` **信任一次**新的 `SessionStart` Hook（否则不会自动沉淀）。
  3. 执行 `/mcp` 确认 `memory_pages` / `memory_search` / `memory_add` / `memory_edit` 已加载。
- **Antigravity**：
  1. 确认 `smarter-memory` plugin 已启用且 MCP 工具可见（必要时重载/新开会话）。
  2. 若用 `agy` 生成记忆，设置 `SMARTER_MEMORY_LLM=agy`（或 `auto`，在 `codex` 不可用时自动切 `agy`）。
- **Claude Code**：
  1. 新开会话或执行 `/reload-plugins`，在 `/mcp` 确认 `smarter-memory` 工具已连接；`SessionStart` 钩子随插件自动生效。
  2. 若用 `claude -p` 生成记忆，默认 `SMARTER_MEMORY_LLM=claude`（插件启动时自动采用）；`auto` 依次探测 `codex` → `agy` → `claude`。

### Step 4：项目初始化与端到端验收（Ready 判据）

在目标项目根目录依次验证：

```bash
smarter-memory init                                     # 写出 .smemory/config.yaml（9 页预设）
smarter-memory bootstrap --k 1                          # 或 --session <id> 指定单会话验证生成
smarter-memory pages                                    # 验证页目录可读
smarter-memory search <page> "<关键词>"                  # 验证页内召回可读
smarter-memory doctor --target <codex|antigravity|claude|all>  # 验收：0 FAIL，目标宿主检查项 PASS
```

只有当 `doctor` 无 `FAIL`、目标宿主检查项（`hooks` / `mcp` / `agents_md` / `skill`、`antigravity_plugin` 或 `claude_plugin` / `claude_md`）为 `PASS`、且至少完成一次生成 + 召回验证后，才宣告环境 Ready。

---

## 1. 安装与体检速查

```bash
smarter-memory install [--target codex|antigravity|claude|all|auto] [--codex-home DIR] [--gemini-home DIR] [--claude-home DIR] [--no-agents-md] [--dry-run]
smarter-memory uninstall [--target codex|antigravity|claude|all|auto] [--codex-home DIR] [--gemini-home DIR] [--claude-home DIR]
smarter-memory doctor [--target codex|antigravity|claude|all|auto] [--claude-home DIR] [--json]
```

- `install` 是增量的：Codex 侧保留用户已有 hooks / config / `AGENTS.md` 内容；预先存在的同名非托管 skill 会被备份进 manifest，`uninstall` 时精确还原；用户改过的已装 skill 或 plugin 文件卸载时不删。
- `doctor` 检查项：
  - 核心：`node_version`、`node_sqlite`、`data_home`、`memory_config`、`memory_dir`、`daemon`、`llm_mode`。
  - Codex：`codex_binary`、`codex_login`、`codex_provider`、`hooks`、`mcp`、`agents_md`、`skill`。
  - Antigravity：`agy_binary`、`antigravity_plugin`。
  - Claude Code：`claude_binary`、`claude_plugin`、`claude_md`。
- 停用 / 启用：`smarter-memory disable` 写 `~/.smarter-memory/disabled` 并停 daemon，hook 静默退出（Antigravity 下仍输出 `{}`）；`smarter-memory enable` 恢复。

## 2. 首次引导与冷启

```bash
smarter-memory tui [--cwd DIR] [--reset-onboarding]     # 四步引导（欢迎 → 环境检查 i 修复 → 选项目与 k → 一次性冷启）；主界面左树四入口：记忆 / 生成记录 / 状态 / 运维
smarter-memory bootstrap [--k N] [--session ID] [--cwd DIR]   # 非 TTY 的幂等冷启入口（默认 k=5，已沉淀会话跳过）
```

- 冷启只属于首次引导：把最近 k 个历史会话（同时扫描 Codex、Antigravity 与 Claude Code 会话源）批量沉淀一次；之后每次新会话启动由 `SessionStart` hook 异步捞取近期未沉淀历史会话（排除当前会话）。
- `tui --reset-onboarding` 只重置引导标记，不清记忆。
- 离线演练或无模型通道时可用 `SMARTER_MEMORY_LLM=mock`（确定性 mock runner，不调外部模型）。

## 3. 查询、人工编辑与清理 CLI

```bash
smarter-memory status [--json]                         # daemon 状态、每页计数、L2 wiki / L3 MEMORY.md 状态、计量、config 来源
smarter-memory pages [--json]                          # 页目录：id / 标题 / 用途 / 业务字段 / active 条目数
smarter-memory list [--page ID] [--all] [--json]       # 列条目；--all 含已作废
smarter-memory show <item_id> [--json]                 # 条目 + 页字段定义 + revisions 全量修订
smarter-memory search <page> "<query>" [--limit N] [--json]   # 页内检索（与 MCP memory_search 同实现）
smarter-memory edit <item_id> [--title T] [--fields '{"字段":"值"}'] [--reason R] [--json]   # 人工编辑，protection=2
smarter-memory dream [--dry-run] [--force] [--cwd DIR] [--json]  # 手动触发 L2 wiki/*.md 与 L3 MEMORY.md 整合（--dry-run 仅预览）
smarter-memory clear --yes                             # 清空当前项目记忆与派生 MEMORY.md / wiki/*.md（保留 PINNED.md，必须 --yes）
```

- 查询与编辑走同一个项目 daemon（每个项目根一个，空闲 60s 自动退出，首次访问懒启动）。
- CLI `edit` 是**人工编辑**（`actor=human`，保护等级升到 2）；MCP `memory_edit` 是 agent 纠偏（`protection=1`）；MCP `memory_add` 只在用户明确要求记住时新增受保护条目（固定 `protection=1`、`source=agent`，同页同名冲突返回已有 ID）。三者都不能删除 / 作废 / 复活；作废只来自生成侧 reconcile。

## 4. 调整配置 `.smemory/config.yaml`

`smarter-memory init` 会把默认 9 页预设写到 `<project>/.smemory/config.yaml`（已存在不覆盖）。配置是 YAML：`pages` 与 `fields` 用 map（key 即 id/字段名），避免重复声明；字段如下：

```yaml
version: 1
limits:
  title_max: 60
  field_max: 400
pages:
  convention:
    title: 约定
    description: 页面用途，给 agent 看
    fields:
      rule: 规则本身
      scope: 适用范围
    include: 收录边界
    exclude: 排除边界
    signals:
      - '必须|禁止|…'
dream:
  enabled: true
  max_lines: 120
  max_chars: 6000
  l3:
    sections:
      - heading: 项目脉络
        guidance: 一句话概括项目定位与入口
      - heading: L2 专题文档
        kind: wiki_index
        guidance: 列出活跃 wiki 向下指针
  l2:
    guidance:
      - 仅当某个真实模块/领域具备稠密知识时才创建 wiki
```

| 位置 | 作用 | 说明 / 约束 |
|---|---|---|
| `pages.<id>` | 页标识（= 条目的 `page`，也是 `memory_search.page` 入参） | 字母开头，仅字母数字 `_` `-`；必须是 map，不接受 list |
| `pages.<id>.title` / `description` | 名字与用途说明 | `description` 会出现在 `memory_pages` 页目录和提取 prompt 里，写清「什么时候该查这页」 |
| `pages.<id>.fields` | 该页**业务字段**（map：字段名 → 说明） | 字段名字母开头、仅字母数字下划线；空 map 或非法字段名会报错并阻止生成 |
| `pages.<id>.include` / `exclude` | 收录 / 不收录边界（自然语言） | 渲染进提取 prompt 的 `{{include}}` / `{{exclude}}` |
| `pages.<id>.signals` | 0-LLM 页门控的正则数组（JS `RegExp(..., 'i')`） | Stage1 事实包整段匹配（支持 `\n` 多行锚点）；全不命中 → 该页不调 LLM；**不写或全非法 → 该页恒运行** |
| `limits.title_max` / `limits.field_max` | 标题 / 单字段长度上限 | 默认 60 / 400；范围 8–200 / 20–4000；越界夹取并告警 |
| `dream.enabled` | 后台低频自动触发 Dream 开关 | 默认 `true`；`SMARTER_MEMORY_DREAM_AUTO=0` 可全局覆盖关闭 |
| `dream.min_changes` | `deposit` 后自动触发 Dreaming 所需修订增量 | 默认 `5` 条修订；范围 1–100 |
| `dream.max_lines` / `dream.max_chars` | L3 `MEMORY.md` 篇幅硬上限 | 默认 120 行 / 6000 字；范围 30–300 / 1000–20000 |
| `dream.max_wiki_pages` / `wiki_max_lines` / `wiki_max_chars` | L2 `wiki/*.md` 数量与单篇上限 | 默认 6 篇 / 160 行 / 8000 字；范围 0–20 / 30–400 / 1000–30000 |
| `dream.l3.sections` | L3 `MEMORY.md` 章节顺序与引导语 | 每项 `{heading, guidance}`，`heading` 不带 `##`；必须且仅有一个 `kind: wiki_index` 作为 wiki 指针章节（guard 用它的标题识别与补写） |
| `dream.l2.guidance` | L2 专题约定列表 | 支持 `{{disallowed_slugs}}` `{{max_wiki_pages}}` `{{wiki_max_lines}}` `{{wiki_max_chars}}` |

提示词默认模板在源码 `src/llm/prompts/*.md` 与 `src/dream/prompts/*.md`，不属于项目配置，不要写进 `.smemory/`；`memory_edit` 等运行期数据也不放配置。

生效与校验规则：
- daemon 每次请求重新读取 config，改完即对后续请求与下一轮沉淀生效，无需重启。
- 文件不存在 → 用内置默认 9 页预设（`config_source=default`）。
- 未知 key / 越界夹取产生 `warning`（`doctor` WARN，不阻止生成）；YAML 语法错误、重复 key、类型错误、非法 page/field、`dream.l3.sections` 的 `wiki_index` 数量不对等产生 `error`，**阻止生成**，`doctor` 的 `memory_config` 报 FAIL。不再静默丢弃非法页或回退默认。
- 旧 `config.json` 不再读取；仅存在旧文件时会被拒绝并提示迁移（`pages`/`fields` 改为 map 后改名为 `config.yaml`）。
- 改完务必跑：`smarter-memory pages` → `smarter-memory doctor` → 一轮生成后看 `status` 与 `show <id>`。

## 5. 排障

| 现象 | 先查什么 | 常见原因与处理 |
|---|---|---|
| 新会话启动没捞取生成记忆 | `doctor` 的 `hooks` / `antigravity_plugin` / `claude_plugin` / `disabled` 标志；看 `.smemory/runtime/spool/` 与 `daemon.log` | Codex `SessionStart` hook 未信任（`/hooks`）；Antigravity plugin 或 Claude Code skills-directory plugin 未启用；`disable` 状态；daemon 启动失败、命中 `low_signal` 门控或 LLM 通道不可用 |
| 召回总是空 | `smarter-memory pages` 看各页 `active` 计数 | 新项目尚未冷启（跑 `tui` 引导或 `bootstrap`）；页选错；查词与标题/字段差异太大 |
| 改了 config 没变化 / 生成被阻止 | `doctor` 的 `memory_config` 与 `status` 的 `Config:` 行 | 配置有 error（YAML 语法、非法页/字段、`wiki_index` 章节数量）；仍在使用旧 `config.json`；改错项目根（`.smemory/` 在上级目录） |
| 看不到 `memory_*` 工具 | Codex 查 `doctor` 的 `mcp` 与 `/mcp`；Antigravity 查 `doctor --target antigravity` 与插件列表；Claude Code 查 `doctor --target claude` 与 `/mcp`、`/reload-plugins` | 未执行对应 `--target` 的 `install`；需重启/重载宿主会话 |
| 升级后行为还是旧的 | `smarter-memory daemon status` | 旧 daemon 进程仍在，`daemon stop` 后重新触发 |
| 体检 FAIL | `doctor --json` 逐项看 | `node_sqlite` 需 Node ≥ 22.5；LLM 通道需配置 Codex provider、安装登录 `agy`，或改用 `SMARTER_MEMORY_LLM=mock` |

## 6. 环境变量（按需）

`SMARTER_MEMORY_HOME`（默认 `~/.smarter-memory`）、`SMARTER_MEMORY_AGENTS_HOME`（默认 `~/.agents`，Codex skill 安装根）、`SMARTER_MEMORY_CODEX_HOME` / `CODEX_HOME`、`SMARTER_MEMORY_CODEX_BIN`、`SMARTER_MEMORY_GEMINI_HOME`（默认 `~/.gemini`）、`SMARTER_MEMORY_AGY_BIN`（默认 `agy`）、`SMARTER_MEMORY_AGY_TIMEOUT_MS`（默认 180000）、`SMARTER_MEMORY_CLAUDE_HOME`（默认 `CLAUDE_CONFIG_DIR` 或 `~/.claude`）、`SMARTER_MEMORY_CLAUDE_BIN`（默认 `claude`）、`SMARTER_MEMORY_CLAUDE_TIMEOUT_MS`（默认 180000）、`SMARTER_MEMORY_LLM=codex|agy|claude|mock|auto`、`SMARTER_MEMORY_DREAM_AUTO=1|0`、`SMARTER_MEMORY_K`（默认 5）、`SMARTER_MEMORY_SEARCH_LIMIT`（默认 5）、`SMARTER_MEMORY_IDLE_TIMEOUT_MS`（默认 60000）、`SMARTER_MEMORY_SOCKET`、`SMARTER_MEMORY_DEBUG=1`。

## 7. 安全边界（必须遵守）

- `clear --yes`、`uninstall`、`disable`、删除 `.smemory/` 都是破坏性或停用操作：先向用户说明影响并取得明确确认再执行。
- 不要直接改 `memory.db`（SQLite）或绕过 CLI / MCP 写数据；不要替用户删除 Codex / Antigravity / Claude Code 配置或项目数据目录。
- 不把密钥、令牌、凭据写进配置里的 signals / guidance；也不要在终端输出完整凭证。
- 只操作当前项目的 `.smemory/`，不跨项目读写。
<!-- smarter-memory-managed-skill: installed by `smarter-memory install`; reinstall updates this file, edits are preserved by uninstall -->
