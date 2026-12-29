---
name: smarter-memory
description: 使用与接入 Smarter Memory（项目本地结构化记忆）：用户要求安装、委托接入、检查环境或调整模型/宿主配置时，先读 references/onboarding.md 与 references/configuration.md，按 `smarter-memory setup` 的结构化选项和计划说明影响，获得明确授权后再应用；日常召回、纠偏与按用户明确要求记住项目事实时读 references/memory.md，使用 memory_pages / memory_search / memory_add / memory_edit；排障与卸载读 references/troubleshooting.md。不要用于通用编程知识、密钥凭据或 AGENTS.md 已写明的规矩。
---

# Smarter Memory（接入与日常记忆 · 单一入口）

Smarter Memory 把当前项目的记忆按「页」组织成结构化条目，存在 `<project>/.smemory/`（`config.yaml`、`memory.db`、`wiki/*.md`、`MEMORY.md`）；不同 Agent 宿主共享同一份项目知识。本 Skill 是唯一入口，按任务读取同目录下的参考资料。

## 先读哪份资料

| 用户意图 / 场景 | 读取资料 | 关键入口 |
| --- | --- | --- |
| 安装、委托接入、未安装 CLI 时开始、检查环境、选择来源/模型/授权、预览并应用配置 | [`references/onboarding.md`](references/onboarding.md) | `smarter-memory setup options/inspect/check/plan/trial/apply --json` |
| 选择模型、配置 OpenAI Compatible、修改用户级或项目级 `config.yaml`、开关宿主模块、理解数据流向与用量 | [`references/configuration.md`](references/configuration.md) | `provider`、`sources`、`modules`、`.smemory/config.yaml` |
| 日常检索、核对现实、纠偏、用户明确要求「记住」时新增条目、保护与冲突语义 | [`references/memory.md`](references/memory.md) | MCP `memory_pages` / `memory_search` / `memory_add` / `memory_edit` |
| 生成没动静、工具没加载、配置报错、信任待办、停用、卸载与保留既有 Skill | [`references/troubleshooting.md`](references/troubleshooting.md) | `doctor`、`setup inspect/check`、`uninstall`、`daemon` |

## 通用原则

- **先看现状再行动**：接入前用 `smarter-memory setup options --json` 读取当前选项和默认值，用 `setup inspect --json` / `setup check --json` 查看只读现状；不要凭记忆猜测选项或文件路径。
- **CLI 缺失时先委托安装**：若 `smarter-memory` 尚未安装，按 `references/onboarding.md` 说明 npm 安装或 `git clone` 本地构建两种路径，取得用户同意后再执行。Skill 本身可先独立安装，不依赖 CLI 即可开始说明和检查环境。
- **授权后才应用变更**：`setup plan` 只预览，不写文件、不调用模型；只有用户明确确认后才提交 `setup apply` 的 `confirm: true`。取消用 `confirm: false` 或停止操作，不产生任何写入。终端与 Agent 共用同一套选项、计划、确认与取消语义。
- **按宿主项目与模块独立**：来源按宿主发现的项目驱动，每个落点分别写入、生成与验证，同目录多宿主只共享一份项目配置；模块按宿主独立授权。当前项目选择用 `overrides[sourceKey]` 显式保留（`"on"`/`"off"`），`autoEnable` 只决定以后新发现项目。
- **模型与密钥**：生成与 Dreaming 共用一个 Provider；API Key 只通过本机环境变量提供，在对话、预览、诊断中只展示变量名和是否已配置，不要求用户粘贴密钥。
- **Agent 纠偏与人工编辑分开**：日常纠偏用 MCP `memory_edit`（`protection=1`）；CLI `smarter-memory edit` 是人工编辑（`protection=2`），不要把 CLI 人工编辑当作 Agent 纠偏。只有用户明确要求记住时才用 `memory_add`。
- **边界**：只读写当前项目作用域内的记忆；不把密钥、令牌、内部凭据、未脱敏日志写入查询、字段或配置文件；不直接改 `memory.db`；破坏性操作（`uninstall`、`clear --yes`、删除 `.smemory/`）先说明影响并取得明确确认。

<!-- smarter-memory-managed-skill: installed by `smarter-memory install`; reinstall updates this file, edits are preserved by uninstall -->
