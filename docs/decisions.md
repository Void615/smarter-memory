# 设计决策记录（ADR）与已知限制

> 每条记录：**背景 → 决策 → 理由 → 代价 → 替代方案**。新增架构决策请按 D13、D14… 追加，不要改写历史条目（要推翻就新增一条并标注 Supersedes）。
> **v0.2 口径更新**：D1、D3、D4、D6、D8、D11 的部分结论已被 D16–D20 取代（保留原文，以新条目为准）。实现细节见 [architecture.md](./architecture.md)，接口见 [contracts.md](./contracts.md)。

---

## D1 · SQLite 为真源，Markdown 为可手改视图

- **背景**：需要可溯源（revisions）、可检索（triggers/status/protection）、并发安全，同时用户要求「能看见、能直接改」。
- **决策**：`memory.db`（`node:sqlite`）存全部状态；每类渲染成一个 Markdown 文件；写操作后重渲染；读前用 `sha256` 对比 `md_files.last_hash` 检测手改并回填（`protection=2`）。
- **理由**：单文件数据库零运维、事务完整；Markdown 可读可 diff 可编辑，满足「最小掌控」。
- **代价**：需要维护解析/回填逻辑与锚点格式；手改只支持在 `sm:item` 锚点内编辑（自由文本不入库）。
- **替代方案**：纯 Markdown 文件（无结构化查询/版本表，难做守卫与并发）；纯 DB（人不可见，违背 F6）。

## D2 · 懒启动单实例 daemon + Unix Socket

- **背景**：5 个 Hook 都是短命进程，每次启动若各自打开 SQLite、跑队列，会竞争、变慢且无法后台沉淀。
- **决策**：Hook / MCP / CLI 都是薄壳，全部经 Unix Socket 调同一个 daemon；首次访问时 `spawnDaemon()` 懒启动（最多等 2.5 s），空闲 60 s 退出；并发启动由 socket 监听互斥。
- **理由**：单写者简化一致性；队列/去抖/LLM 调用在 daemon 内串行编排；空闲退出不占资源。
- **代价**：多一跳 socket 与启动延迟；Windows 不适用（v0.1.0 只支持 macOS/Linux）；需处理 stale socket 与 pid。
- **替代方案**：每个 Hook 直接读写 SQLite + 独立进程做沉淀（锁竞争、去抖难做、无统一队列）。

## D3 · 读路径 0-LLM，全部 fail-open，会话级去重

- **背景**：IDE/CLI 里任何 50 ms 以上的 Hook 延迟都会被用户感知；Hook 挂掉绝不能弄坏会话。
- **决策**：Hook 的匹配/打分/摘要全是本地词法规则；预算 10–25 ms；任何错误/超时吞掉并 `exit 0`；同一 `session_id|event|item_id` 只推一次（`pushes` 表）；SessionStart 摘要确定性排序、无时间戳（保 Prompt Cache）。
- **理由**：读路径稳定、可预测、零边际成本；fail-open 是硬红线。
- **代价**：召回质量受限于 triggers 写得好不好；需要 schema 约束 + 沉淀时让 LLM 产出具体 triggers。
- **替代方案**：每次 Hook 调用 LLM 判断相关性（延迟/成本/可用性都不可接受）；向量检索（需要 embedding 服务与索引，V1 规模不需要）。

## D4 · 固定四类记忆 + 项目级作用域

- **背景**：PRD 明确四类业务记忆（nav / convention / pitfall / recent），范围是「项目」，不是个人或团队。
- **决策**：`CATEGORIES` 固定 4 个；每项目独立 `project_key`（`p_<sha1(project_id)[:10]>`，无法识别为 `p_default`）；不做跨项目、不做团队共享。
- **理由**：每类有明确 goal/admit/deny，提示词与守卫可专门化；项目隔离避免把 A 仓库的约定污染到 B。
- **代价**：通用知识/个人偏好无处安放（有意为之）；跨项目复用需后续设计。
- **替代方案**：自由 tag/类别（提示词与判定标准难稳定）；全局单库（污染与隐私问题）。

## D5 · 确定性防回滚守卫（applyOps）

- **背景**：LLM 会重复提取旧会话结论，若无条件写回，用户或 agent 刚纠正的结论会被旧事实覆盖（回滚）。
- **决策**：LLM 只产候选 op，落库前由 `applyOps` 裁决：`protection ≥ 1` 不可 update/invalidate（`blocked_protected`）；invalidated 不可复活（`blocked_resurrect`）；目标不存在/跨项目拒绝（`missing_item`）；无保护的同名 create 降级为 merge。
- **理由**：把「不信任 LLM 输出」做成代码规则而不是提示词祈愿；守卫命中进 `trace.guards` 可观测。
- **代价**：LLM 对已保护条目的修正建议会被静默丢弃（只能由人改或 agent 通过 `memory_mutate` 显式改）。
- **替代方案**：把保护信息写进提示词让模型「自己别改」（不可靠，无法测试）。

## D6 · 纠偏分权：agent=protection 1，human=2，只升不降

- **背景**：agent 可以在任务中发现记忆过时并纠偏（F4），人必须有更高优先级（F6）。
- **决策**：MCP `memory_mutate` 固定 `actor=agent` → `protection=1`；CLI `mutate` `actor=human` → `protection=2`；Markdown 手改 → `protection=2`；换行成 `source=agent|human_cli|human_markdown`、revision action 记 `${actor}_update|invalidate`；没有任何路径降低 protection。
- **理由**：来源与权限一一对应，便于审计与评测；protection 2 是「最终裁决」。
- **代价**：agent 无法纠正人的错误（需要人再改）；无法「解锁」条目（只能作废或人工改）。
- **替代方案**：统一 protection 由时间戳决定（无法表达来源权威性）。

## D7 · `codex exec` 复用用户 Codex 额度，并做隔离与能力探测

- **背景**：产品不引入第二套模型密钥；用户机器上已有登录好的 Codex CLI。
- **决策**：`CodexRunner` 调 `codex exec --json --ephemeral --disable hooks --sandbox read-only --output-schema <file> [--no-read-memories | -c features.memories=false] [ -m model]`；首次探测 `--no-read-memories` 支持情况，缺失则回退 `-c features.memories=false`；子进程 env 注入 `SMARTER_MEMORY_INTERNAL=1` 防递归；超时 180 s。
- **理由**：零密钥、零网络凭据、与用户订阅一致；`--no-read-memories` 避免沉淀调用被 Codex 自己的记忆干扰；`--disable hooks` + 内部标记避免递归触发。
- **代价**：每次沉淀与 Judge 都是完整的一次 `codex exec`（启动开销几秒）；无 Codex 登录则写路径不可用（测试用 Mock）。
- **替代方案**：直连 OpenAI API（需要用户另配 key，隐私与计费都更复杂）。

## D8 · Stage1 确定性压缩 + 四类局部 DAG + 条件 reconcile

- **背景**：原始会话轨迹长、噪声多；整库一次性抽取既贵又容易互相干扰。
- **决策**：先纯函数压缩（保留用户/助手近期消息、命令成败、涉及文件、关键行，fixture 实测 ≥70% 压缩率）；再按信号门控，每类独立 DAG：`extract` →（仅当出现 update/invalidate、同批重名或与现有 active 标题冲突时）`reconcile` → `applyOps`；无信号类不调 LLM。
- **理由**：成本可控（四杠杆）、每类提示词专注、失败隔离（单类失败不影响其他类）。
- **代价**：Stage1 规则会漏掉非典型信号（例如没有关键词的隐性约定）；reconcile 触发条件保守，可能留下重复候选。
- **替代方案**：全库单次抽取（token 大、跨类干扰）；trigram/向量预处理（V1 不引入索引）。

## D9 · 双 Runner（CodexRunner + MockRunner），`auto` 暂等同 `codex`

- **背景**：端到端测试与离线 demo 不能依赖真实登录的 Codex；同时要保证生产走真实通道。
- **决策**：`SMARTER_MEMORY_LLM`：`codex`（默认）与 `auto` 都用 `CodexRunner`（`auto` 当前不做可用性探测，行为同 `codex`）；`mock` 用确定性启发式（从 prompt 的事实包/候选里按正则生成 ops/相关度）。
- **理由**：Mock 输出确定、依赖 prompt 结构，可验证完整链路；用户可见行为与真实通道同构。
- **代价**：Mock 不能替代真实模型的召回质量；`auto` 语义名不副实（文档已注明，后续可加探测）。
- **替代方案**：只用一个 Runner + 录制回放（fixture 维护成本高，覆盖场景窄）。

## D10 · Stop 只入队 + 去抖 + spool 兜底

- **背景**：Stop Hook 有 10 ms 预算，不能同步做 LLM 沉淀；daemon 可能刚好不在。
- **决策**：Stop 只把 payload 交给 daemon 入 `jobs` 表；worker 去抖 1.5 s 后执行；daemon 连接失败时 Hook 同步写 `spool/<ts>-<pid>.json`，daemon 启动时转成 job 并删除。
- **理由**：会话结束零等待；不丢沉淀；幂等由 `sessions` 表保证（重复入队会 `already_deposited` 跳过）。
- **代价**：结束会话后需要 2–3 秒才看到 `deposits` +1；极短时间内 daemon 反复崩溃时 spool 只是文件（无重试退避）。
- **替代方案**：Stop 同步执行（违反预算）；依赖外部消息队列（部署复杂度高）。

## D11 · Markdown 用 HTML 注释锚点 + hash 检测手改

- **背景**：回填需要可靠识别每条记忆的边界与身份，同时用户可能增删改条目。
- **决策**：每条目为 `<!-- sm:item {"id","protection","status"} --> ## 标题 … --- … <!-- /sm:item -->`；`sha256` 存 `md_files.last_hash` 判断是否手改；手改 = 更新/恢复 status/新建（id 符合 `itm_[a-z0-9]{4,32}`）/删除 → invalidated；全部 `protection=2`。
- **理由**：注释不可见、可逆、可解析；hash 比对避免把程序自己的写入误判成手改。
- **代价**：用户删掉锚点注释就只能算「删除」（会 invalidate 该条）；不能给条目改名 id。
- **替代方案**：按标题匹配回填（重名/改标题即失配）；front-matter YAML（人改容易破坏格式）。

## D12 · 幂等增量 install + 首次快照 manifest（精确还原）

- **背景**：install 要可反复执行、不能破坏用户已有的 hooks/其他 MCP server；uninstall 要能恢复原状。
- **决策**：`hooks.json` 只为 5 个事件各追加/替换「我们」的条目（`statusMessage=smarter-memory` 或命令含 `hook.js` 判定），保留其他 hook；`config.toml` 只操作 `# >>> smarter-memory (managed) >>>` 托管块；`install-manifest.json` 记录**首次**安装前是否存在文件/事件列表/哈希（二次安装保留首次快照，不覆盖）；uninstall 按 manifest 删除空壳文件或恢复原内容。
- **理由**：可逆是「可反悔」红线的落地；多 MCP server 共存是常态。
- **代价**：卸载只移除「我们的」条目与托管块，不整文件覆盖——因此 install 之后用户新增的其他 hook 会被保留；manifest 丢失时仍可按特征移除，但无法判断 `hooks.json`/`config.toml` 是原本就存在还是我们创建的（此时保留文件，不删除）。
- **替代方案**：纯“只加不删”卸载（会残留我们自己的条目）；整文件备份恢复（会丢掉 install 之后用户新增的其他配置）。

---

## D13 · 本地 Codex provider 是唯一默认模型通道（产品与评测统一）

- **背景**：产品原本通过 `codex exec` 天然复用 `~/.codex` 登录，但 `eval/` 隔离 `CODEX_HOME` 时只拷了 `auth.json` 并重写一个只含 `[features]` 的 `config.toml`，会丢失用户本地 `model_provider` / 自定义 `[model_providers.<id>]` / `openai_base_url`；评测和记忆生成可能走到不同 provider。
- **决策**：① 产品新增 `src/codex-config.ts` 解析本地 `config.toml`（model、provider、base_url、wire_api、env_key、auth、http_headers），在 `doctor` / `status` / TUI 展示，但不复制凭据；`CodexRunner` 子进程显式传 `CODEX_HOME` 继承本地配置；OAuth 等 `auth.command` 留给 Codex CLI。② `eval/lib/codex-config.mjs` 在 `prepareSeqEnv` 里继承本地 `config.toml`，用逐表合并只更新 `[features].memories`（不产生重复表），复制本地 `auth.json`，并支持 `provider.type=codex` 让 mini agent 解析同一份本地配置（model/base_url/env_key/http_headers）。
- **理由**：用户已在 Codex 里配好账号或网关，应用层不应再维护第二套 key；评测条件矩阵必须与真实产品的模型通道一致才有意义。
- **代价**：自定义网关 `wire_api=responses` 时 mini agent（`/chat/completions`）可能不可用，需用 `agent.type=codex`；`env_key` 对应的环境变量必须由用户进程暴露；浅层 TOML 解析只覆盖 Codex 配置常用字段（顶层键 + 表 + inline table），复杂 TOML 语法不保证。
- **替代方案**：eval 里独立配置 openai/anthropic API key（与用户日常 Codex provider 脱节）；要求产品新增自己的 key/provider 配置（重复配置且违背本地优先）。

## D14 · 冷启是首次引导中的一次性过程；TUI 是薄客户端

- **背景**：用户认为冷启应属于「引导过程」，不应作为常驻入口反复触发；已有 CLI `bootstrap` 适合自动化但缺少面向人的产品概述、首次引导与记忆管理界面。
- **决策**：① `smarter-memory tui` 首次启动按 `meta.onboarding_completed_at` 判断：未完成进入四步引导（概述 → 环境检查 → 项目/k → 一次性冷启/结果），完成后持久化标记，之后直接进主界面；维护页提供「重新运行首次引导」但只重置标记不清记忆，CLI `bootstrap` 保留。② TUI 通过 daemon RPC 访问所有业务数据，自身只操作终端渲染与键盘状态机（另有安装器与 `disabled` 标记文件例外）；渲染为纯函数便于单测；非 TTY 直接退出 1。
- **理由**：一次性引导把冷启成本收敛到首次安装，之后由 Stop Hook 异步增量沉淀；保留 CLI/RPC 不牺牲自动化与评测能力。
- **代价**：引导完成态是本机一次性标记而非按项目；换项目补冷启需走维护页重置或 CLI `bootstrap --cwd`；TUI 仅支持交互式终端且窗口需 ≥50×14。
- **替代方案**：每次打开 TUI 都提示/执行冷启（打扰且与 Stop 增量重复）；把冷启做成独立常驻按钮（用户明确反对）；用 Web UI（超出 V1 终端与零依赖边界）。


## D15 · 配套 Codex Agent Skill，并作为 install 的可逆资产

- **背景**：Hook 只在会话边界注入摘要/轻推，MCP 只暴露 `memory_search` / `memory_mutate`；Codex 默认不知道何时深查、何时纠偏、如何处理「记忆与当前代码冲突」，也不知道怎么引导用户开启 TUI/排查安装。
- **决策**：① 仓库新增 `skills/smarter-memory/SKILL.md`（frontmatter `name/description` + 工作流/操作/边界），按 Codex Agent Skills 的用户级发现路径 `~/.agents/skills/` 分发；`package.json.files` 包含 `skills/`。② `install` 幂等写入 `~/.agents/skills/smarter-memory/SKILL.md`，manifest 记录原文件快照与安装内容哈希；`uninstall` 仅当文件未改动时删除或恢复原用户 skill，用户编辑过则保留。③ `doctor` 增加 `skill` 检查；TUI 引导检查/维护页与 toast 复用安装结果。④ 用 `SMARTER_MEMORY_AGENTS_HOME` 在测试/demo 中隔离用户级目录。
- **理由**：Skill 是纯说明资产，不改 Codex 主流程；把「读摘要 → 深查 → 核对代码 → 纠偏 → 交给 Stop 沉淀」的用法固化给 Codex，并把 TUI 一次性引导/维护操作变成 agent 可协助的流程。安装与卸载沿用既有幂等/可逆契约。
- **代价**：skill 内容是静态文本，不随库内条目变化；Codex 对 skill 的隐式触发依赖 `description`，必要时需用 `$smarter-memory` 显式调用；覆盖前存在的同名用户 skill 会被暂存于 manifest，用户编辑已安装 skill 后 uninstall 不再自动清理。
- **替代方案**：只写进 README 让用户手工复制（容易缺失/过期）；把使用规则塞进 `AGENTS.md`（会改用户仓库文件，违背可逆）；新增独立 MCP「help」工具（增加宿主协议面，对模型引导弱于 Skill）。

## D16 · 项目级配置驱动的页结构 + 控制字段 / 业务字段（Supersedes D4）

- **背景**：v0.1 固定四类记忆（nav/convention/pitfall/recent），每条是「标题+正文+triggers」；实际使用中希望把「经验和实践」「偏好」「环境」「指针」「术语」也记下来，且不同类内容的正文结构差异大，正文+triggers 无法表达「内容本身的字段」。用户明确反对把置信度/生效条件等「功能预设」塞进条目。
- **决策**：① 条目分**控制字段**（系统维护、引擎不变量：id/project_key/page/title/status/protection/version/use_count/时间戳）与**业务字段**（`fields`，描述内容本身，由页声明）；② 页定义（id/title/description/fields/include/exclude/signals/prompt）写在项目内 `.smarter-memory/config.json`，默认 9 页预设（nav/convention/pitfall/recent/experience/preference/environment/pointer/term）；③ 生成侧（prompt 模板、输出 schema、字段校验、信号门控、长度上限）全部从配置单一来源派生；④ 配置按请求加载，非法回退预设并标 `invalid_fallback`。
- **理由**：用户要求「生成后的第一形态就是结构化条目」，后续整合都基于它；内容结构必须可配置而不是固化；控制字段保证引擎可验证性，业务字段保持内容自由。
- **代价**：旧 v1 数据（四类 items）不迁移（改名 `legacy_v1_*` 保留）；页/字段/信号的质量直接影响生成，需要用户调 config。
- **替代方案**：自由 JSON 正文（校验弱、召回不可控）；把字段 schema 写死在引擎（无法扩展新页）。

## D17 · SQLite 是唯一记忆形态，Markdown 文档 memory 一期不做（Supersedes D1、D11）

- **背景**：v0.1 中 SQLite 是「真源」，每类另渲染 Markdown 视图供手改回填；用户明确 SQLite 已经存了结构化条目，Markdown 不是条目的投影，而是「整合后的文档形态 memory」（类 AGENTS.md/CLAUDE.md），具体形态/用途还没想好。
- **决策**：① v0.2 删除 Markdown 视图、手改回填、`sync`、`md_files` 表；② 一期不产出任何 Markdown/文档 memory，不预设其形态；③ 人的编辑入口是 CLI/TUI 的 `edit`（`memory_edit` 同实现，`actor=human`）；④ L1 条目保留原始粒度，后续 dreaming 可消费。
- **理由**：避免为一个未定形态的产物维护解析/回填/锚点机制；先把 L1 数据模型做对。
- **代价**：人不能直接用编辑器改记忆（需 CLI/TUI）；没有可读的聚合文档（但 `list/show` 可读）。
- **替代方案**：继续维持 Markdown 投影（用户明确否定）。

## D18 · 一期取消 hook 注入，召回改为「先页目录、再页内检索」（Supersedes D3、D6 的召回部分）

- **背景**：v0.1 用 5 个 0-LLM Hook 做摘要/轻推 + `memory_search` 三段深查（路由→定位→Judge 精排）；用户认为上下文结构未稳定前不做强制注入，应先让 agent 知道「有哪些页、每页做什么」，再由 agent 选页检索；语义判断由 agent 自己选边界明确的结构，不做复杂语义路由。
- **决策**：① 只保留 `Stop` 钩子（只入队生成，不输出）；SessionStart/UserPromptSubmit/PreToolUse/PostToolUse 全部下线；② 不写 AGENTS.md 等指令文件（必要时托管写入留待后续）；③ MCP 工具 3 个：`memory_pages`（无参，页目录：用途/字段/条数）、`memory_search{page, query, limit?}`（必填页、0-LLM 词法打分、active-only、命中计数）、`memory_edit{id, title?, fields?, reason?}`；④ 删除 consume/、pushes 表、session digest、轻推打分、judge rerank。
- **理由**：零注入意味着不消耗 token、不影响 prompt cache、不干扰 agent 决策；页目录把「结构选择」交给具备语义能力的 agent，检索本身保持确定性。
- **代价**：agent 不主动调工具时记忆等于不可见（由 Skill 引导）；跨页查询需要 agent 多调几次。
- **替代方案**：保留轻推 + 页目录（复杂度翻倍，且用户明确不要注入）。

## D19 · 反馈只编辑：`memory_edit` 取代 `memory_mutate`（Supersedes D6 的写入口部分）

- **背景**：v0.1 的 `memory_mutate` 允许 update/invalidate/create；用户认为一期不需要新增，也不要直接删除，编辑足够。
- **决策**：① 只暴露 `memory_edit`：修改已有 active 条目的 title 与/或 fields；字段名必须在页声明内；`protection=max(旧, actor==='human'?2:1)`；② 不提供 invalidate/delete/create 工具或命令；条目的 invalidate 只能来自生成侧 reconcile op，并受防回滚守卫保护；③ 守卫：protection>0 不可被自动 update/invalidate（`blocked_protected`）；invalidated 不可复活（`blocked_resurrect`）；无保护同名 create 降级 merge。
- **理由**：编辑是 agent 纠偏最安全的最小动作；删除/作废交给生成侧与人工清空，避免误删。
- **代价**：人不能直接作废单条（只能编辑或清空整个项目）；invalidated 条目在 UI 只读。
- **替代方案**：保留 invalidate 工具加二次确认（本期不做）。

## D20 · 数据与配置都放项目内 `.smarter-memory/`（Supersedes D2/D12 的存储位置部分）

- **背景**：v0.1 数据库与 Markdown 放 `~/.smarter-memory/projects/<key>/`；用户要求一期就是「项目级」、使用项目内稳定目录 `.smarter-memory/`；默认不侵入用户项目，用户的 project 也不一定是 git，不写 `.gitignore`。
- **决策**：① 项目根 = 向上查找到的含 `.smarter-memory/` 的目录，否则 cwd；项目键 `p_<sha1(root)[:10]>`；② `<root>/.smarter-memory/` 存 `config.json`、`memory.db`、`runtime/`、`spool/`；③ 全局 `~/.smarter-memory/` 只放 install manifest、disable 标志、skill 备份；④ 每个项目根一个 daemon，socket 派生自 projectDir 路径；`uninstall` 只还原 Codex 配置/skill，不动项目目录；⑤ 不修改 `.gitignore`、不创建 git 相关文件。
- **理由**：记忆是项目的资产，随项目目录走（可备份/可删除）；不要求 git、不靠全局映射。
- **代价**：同一仓库多 checkout 会各有一份记忆；全局清理需按项目删目录；daemon 实例数随并发项目数增加（懒启动 + 空闲退出缓解）。
- **替代方案**：全局库按 project_key 分区（用户明确要项目级目录）。


## D21 · Skill 拆成两个：`smarter-memory`（使用）+ `smarter-memory-ops`（运维）

- **背景**：D15 的单个 SKILL.md 同时讲「怎么读/纠偏记忆」和「CLI 命令、配置调整、引导、排查」；前者是每次会话都要遵守的短工作流，后者只在用户问怎么开启/改结构/排障时才需要，混在一起既稀释使用规则的注意力，也让配置调优与运维知识没有空间展开。
- **决策**：① 拆成 `skills/smarter-memory/SKILL.md`（使用：页目录 → 页内检索 → 核对现实 → 只编辑纠偏、边界，末尾指向运维 skill）与 `skills/smarter-memory-ops/SKILL.md`（运维：install/uninstall/doctor/init/bootstrap/tui/status/pages/list/show/search/edit/clear/disable/enable/daemon，`.smarter-memory/config.json` 各字段作用与生效/回退规则、优化手册、排障表、环境变量、安全边界）；② 两个 skill 都由 `install` 写入 `~/.agents/skills/<name>/SKILL.md`，manifest 新增 `skills[]` 逐 skill 记录快照（旧字段镜像主 skill，旧 manifest 兼容迁移）；`uninstall` 逐个删除或还原，用户改过的保留；③ `doctor` 的 `skill` 检查要求两个 skill 都在，否则 WARN 并列出缺失路径；④ 触发分工靠 frontmatter `description`：使用 skill 显式写明运维问题转 `smarter-memory-ops`，运维 skill 写明日常召回不用它。
- **理由**：使用规则保持短小高频，运维知识独立且可随配置能力增长；安装/还原沿用 D15 的可逆机制，只把单文件推广为多文件。
- **代价**：多一个 skill 目录与一处 manifest 结构变化（需兼容 v0.2.0 单 skill manifest 的迁移）；两个 skill 的边界依赖 description 的写法。
- **替代方案**：单 skill 内分节（注意力被稀释，运维内容难展开）；把运维文档留给 README（agent 不会主动读）。

## D22 · TUI 改为左导航树 + 右内容，单一键位模型（Supersedes D20 之后 TUI 形态部分，替代 v0.2.0 的 5 页 tab）

- **背景**：v0.2.0 的 TUI 沿用 5 个平级 tab（概览/记忆/检索/状态/维护），每页有自己的局部键位；满屏字符画边框 + 中文宽度错位；命名偏内部视角（「配置」「维护」）。用户要求重新设计：「符合交互逻辑就行」。
- **决策**：① 布局改为「顶栏一行（版本 / daemon 状态 / 项目 / LLM）+ 左导航树 + 右内容 + 底部提示与 toast」，去掉弹窗式页面切换；② 左树四个入口：**记忆**（页头「记忆 · 全部」兼任跨页总览，下挂 9 页目录，`←→` 折叠）、**生成记录**（新增 `recent_jobs` RPC，展示 job 与逐页 trace）、**状态**（daemon / provider / doctor / 计量）、**运维**（保留原 5 个操作）；③ 键位统一：`↑↓` 移动、`Enter` 进入/执行、`Esc` 逐层返回、`Tab` 切焦点、`?` 帮助、`r` 刷新、`q` 退出；记忆列表 `/` 检索（具体页 = 页内 `memory_search`，全部 = 逐页 `memory_search` 合并按 score 排序标「跨页汇总」）、`a` 含已作废；详情 `e` 行内编辑（`↑↓` 选行 / `Enter` 改本行 / `Ctrl+S` 保存 / `Esc` 取消），只发送变更字段且走 `memory_edit actor=human`；④ 视觉只用反色 + 语义色 + `▸/·` 焦点标记，`NO_COLOR` 时纯文本降级；⑤ 导航选中由 `(section, pageFilter)` 派生（`buildNavRows/navIndexFor`），不额外存状态；⑥ 边界不变：业务读写全走 daemon RPC、无新增/删除/作废入口、零第三方依赖；引导四步保留，改一屏一步 + 步骤条。
- **理由**：用户在同一时刻只做一件事——先选「看哪类东西」，再看内容；左树天然表达「记忆 → 页 → 条目」的层级，也让检索回到它所属的上下文（页）里。统一键位让你不必记每页的键。生成记录补上了之前只能在数据库里看到的 trace。
- **代价**：窄终端（< 70 列）右栏偏窄（靠窗口提示兜底）；`Tab` + 树两区比纯单栏多一个焦点概念；新增一个 RPC 与其测试。
- **替代方案**：保留 5 tab 只换皮（导航仍割裂）；顶部/底部 tab 栏（占用纵向空间且无法表达页层级）；加「跨页全局检索」独立页（本次用 `/` 的合并汇总替代，不引入新打分）。

## D23 · 多宿主适配器层（`src/adapters/`）、共享召回引导与 Antigravity 原生 Plugin 支持

- **背景**：项目已需要同时支持 Codex 与 Antigravity；两者在安装形态、Hook JSON 契约、Transcript 结构、历史会话发现和本地 CLI LLM 通道上存在控制面差异。同时，仅靠 usage skill 难以保证日常召回被触发。
- **决策**：① 在 `src/adapters/` 引入最小 `HarnessAdapter` 抽象（`types.ts` / `codex.ts` / `antigravity.ts` / `index.ts`），隔离宿主控制面差异；项目数据层（`.smemory/config.json` + `memory.db` + daemon + MCP 工具）保持宿主无关，实现跨宿主共享记忆；② 抽离单一来源 `src/recall-instructions.ts`（`RECALL_INSTRUCTIONS`），同步注入 MCP `initialize.instructions`、Codex `~/.codex/AGENTS.md` 托管块（可 `--no-agents-md` 关闭，随 `uninstall` 还原）和 Antigravity `rules/AGENTS.md`；③ Antigravity 以原生 Plugin 目录 `~/.gemini/config/plugins/smarter-memory/` 形态安装（扁平 `Stop` hook 输出 `{}`、JSON `mcp_config.json`、`rules/AGENTS.md`、双 skill），不改用户已有配置；④ 新增 `AgyRunner`（`src/llm/agy-runner.ts`），`SMARTER_MEMORY_LLM` 支持 `codex|agy|mock|auto`（`auto` 探测 `codex` → `agy`）；⑤ 保留双 skill，将 `skills/smarter-memory-ops/SKILL.md` 升级为从零到环境 Ready 的双路径 SOP（npm 包 + `git clone` 本地构建）。
- **理由**：避免宿主分支散落在核心生成/召回代码里；Antigravity 原生 Plugin 天然零侵入且可逆；同源 `RECALL_INSTRUCTIONS` 提升召回触发稳定性而不引入 Hook 强制注入。
- **代价**：`AgyRunner` 依赖 `SMARTER_MEMORY_INTERNAL=1` 与 `[SMARTER_MEMORY_INTERNAL]` 前缀标记做防递归和会话过滤（因 `agy` 无 `--ephemeral`/`--disable hooks` 开关）；`install-manifest.json` 需兼容同时或分别卸载两个宿主。
- **替代方案**：在 `installer.ts`/`hook.ts`/`session-reader.ts` 中直接堆砌 `if (isAgy)` 分支（耦合高、难扩展）；放弃 Antigravity 原生 Plugin 改写全局 `GEMINI.md`（侵入性更强）。

## D24 · 原生 Windows 支持（Named Pipe IPC、stdin prompt、`src/platform.ts`）

- **背景**：Windows 上没有 Unix Domain Socket（且存在盘符/路径大小写差异、8KB/32KB 命令行长度限制、`.cmd`/`.bat` shim `EINVAL`、`renameSync` 瞬时锁冲突、以及 Microsoft Store/MSIX 版 Codex Desktop 未将 `codex.exe` 加入 `PATH` 等问题）。
- **决策**：① 新增零依赖薄原语层 `src/platform.ts`，统一 `defaultIpcPath`（POSIX Unix Socket / Windows `\\.\pipe\sm-<hash>`）、`cleanupIpcPath` / `secureIpcPath`、`normalizePathKey`（Windows 小写规范化）、`resolveCodexBin`（Windows 上先 `where.exe`，未命中 `codex` 时探测 `WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`，支持 `Get-AppxPackage` 回退）、`spawnCli` / `execCliSync`（`.cmd`/`.bat` 安全包装与 `windowsHide: true`）与 `killProcessTree`（`taskkill /T /F`）；② `CodexRunner` 改用 `codex exec ... -` 经 stdin 传递 prompt（消除命令行长度与换行/转义限制）；③ `atomicWriteFileSync` 在 Windows 上对 `EPERM`/`EBUSY`/`EACCES` 增加有限同步重试；④ `FILE_RE`、`entryIsOurs`、`removeManagedBlock`、`removeAgentsManagedBlock` 与 `normalizeErrorText` 兼容反斜杠、盘符与 CRLF；⑤ CI 增加 `windows-latest` 测试矩阵。
- **理由**：保持零运行时依赖与 POSIX 向后兼容，最小化跨平台差异面，让 Codex Desktop（MSIX）与 Antigravity 在 Windows 上开箱即用。
- **代价**：`AgyRunner` 仍通过 `-p` 传参（实测 `.exe` 正常，`.cmd` 包装器受限于 `cmd.exe` 不支持字面换行）；`eval/` 与 `scripts/demo.sh` 暂维持 POSIX 范围。
- **替代方案**：仅依赖 WSL（增加用户环境门槛）；引入 `cross-spawn` / `tree-kill` 等三方依赖（违背零运行时依赖约束）。

## D25 · Claude Code 适配器：skills-directory plugin 形态 + 独立 Anthropic transcript 解析

- **背景**：Codex 与 Antigravity 之外新增 Claude Code 宿主。Claude Code 的 skills-directory plugin（`~/.claude/skills/<name>/` 内含 `.claude-plugin/plugin.json`）可在不安装 marketplace、不改 `~/.claude/settings.json` 或 `~/.claude.json` 的情况下自动加载 `hooks/hooks.json`、`.mcp.json` 与 `skills/`；SessionStart stdin 结构（`session_id` / `transcript_path` / `cwd` / `hook_event_name`）与 Codex 适配器基本一致；transcript 为 `message.content` 的 Anthropic `text`/`tool_use`/`tool_result` 块结构，与 Antigravity step 格式无共享逻辑。
- **决策**：① 新增 `src/adapters/claude.ts`：安装为 `<claudeHome>/skills/smarter-memory/` 单一 plugin 目录（自动加载、删目录即卸载），并在 `~/.claude/CLAUDE.md` 写同源浅召回托管块；`claude.files[]` 记录 SHA-256，uninstall 只删未修改文件；② Claude transcript 解析器独立实现于 `claude.ts`（只复用 `session-reader.ts` 中格式无关的 `extractText` / `parseCallCommand` / `objectToText` / `extractFilePaths` / `detectExitCode` / `looksFailed`），不跨宿主调用；会话发现扫描 `<claudeHome>/projects/*/*.jsonl`，按记录内 `cwd` 归项目（目录名编码在长路径下会被截断），跳过 `subagents/` 与 `isSidechain`；③ Hook 输出保持静默（Claude Code 会把 SessionStart stdout 注入模型上下文）；MCP 以 `--harness claude` 启动；④ 新增 `ClaudeRunner`（`claude -p --output-format json --json-schema ... --no-session-persistence --strict-mcp-config --disable-slash-commands`，prompt 经 stdin）；不使用 `--bare`（会禁用 OAuth/keychain 认证）；子进程剥离 `CLAUDECODE` / `CLAUDE_CODE_SESSION_ID` 等嵌套标记并设置 `SMARTER_MEMORY_INTERNAL=1`；`SMARTER_MEMORY_LLM` 支持 `claude`，`auto` 顺序为 `codex → agy → claude`；⑤ `--target` 扩展为 `codex|antigravity|claude|all|auto`，新增 `--claude-home` 与 `SMARTER_MEMORY_CLAUDE_HOME` / `_BIN` / `_MODEL` / `_TIMEOUT_MS`。
- **理由**：skills-directory plugin 形态与 Antigravity 原生 Plugin 一样零侵入、可逆，无需合并用户 JSON 配置；独立解析器避免把 Anthropic message 语义耦合进其它宿主适配器；`claude -p` 直接复用用户本机 Claude Code 认证。
- **代价**：plugin 内 skill 带命名空间（`/smarter-memory:smarter-memory`、`/smarter-memory:smarter-memory-ops`）；组织级 managed settings 可能禁用于 skills-dir plugin（届时可改走 `settings.json` 安装）；Claude transcript 变体（compact、subagent 嵌套）覆盖度依赖实测。
- **替代方案**：改 `~/.claude/settings.json` 与 `~/.claude.json` 写 hooks/MCP（侵入性高、需复杂 merge/还原）；让 Claude 适配器复用 `antigravityAdapter.parseTranscript`（格式完全不同，会错误耦合）；`claude --bare` 跑生成（会禁用 OAuth/keychain，破坏大多数用户认证）。

## D26 · YAML 配置化 + 源码提示词文本文件（Supersedes D16 的配置格式与 prompt 来源部分）

- **背景**：D16 的 `config.json` 中页面与字段为 list，嵌套层级与长文本表达差；提示词硬编码在 TS 字符串中且仅 extract/reconcile 可覆盖，batch 与 L2/L3 不可配；guard 与 mock-runner 各自硬编码 L3 章节名并正则解析 prompt 文本，自定义章节标题会导致守卫重复追加或 mock 失效；非法配置被静默丢弃或整体回退默认，生成结果与预期不一致。
- **决策**：① 唯一项目配置改为 `.smemory/config.yaml`，`pages` 与 `fields` 使用 map（key 即 id/字段名），`dream.l3.sections` 声明 L3 章节（含唯一 `kind: wiki_index`），`dream.l2.guidance` 声明 L2 规则；② `resolveMemoryConfig` 严格校验：未知 key / 越界夹取 / 非法正则产生 warning，YAML 语法错误、重复 key、类型错误、非法 page/field、非法 sections 产生 error 并阻止生成，daemon 返回 `INVALID_CONFIG`、doctor 报 FAIL；③ 直接切换 YAML，不兼容旧 `config.json`（拒绝加载/创建并提示迁移）；④ 默认提示词改为源码文本文件 `src/llm/prompts/{system,extract,batch,reconcile}.md` 与 `src/dream/prompts/{system,user}.md`，构建复制到 `dist`，不做项目级 prompt 覆盖，`PageDef.prompt` 与 `config.prompts` 移除；⑤ L3 章节标题由 resolved `dream.l3.sections` 同时传给 prompt、guard 与 mock，guard 的 wiki 索引标题可配置，其余安全不变量（预算、黑名单、slug 限制、受保护兜底）仍由代码维护；⑥ `LLMRequest` 新增结构化 `context`，`MockRunner` 仅从 context 生成输出，移除 prompt 正则解析；⑦ 引入 `yaml` 作为首个运行时依赖（纯 JS、无原生扩展），更新 D24 中零运行时依赖的表述为“零原生依赖”。
- **理由**：YAML 更适合嵌套配置与注释；严格校验让配置错误在生成前暴露；源码文本模板便于统一编辑与评审、随包分发且不依赖项目 `.smemory/` 是否已初始化；结构化 context 让测试与离线 mock 不再耦合 prompt 措辞；guard/prompt/mock 共享同一份 resolved 结构消除标题漂移。
- **代价**：首次引入运行时依赖（`yaml`），安装体积少量增加；旧 `config.json` 项目需要手工迁移为 YAML map；默认提示词变更需随版本发布而非项目内覆盖。
- **替代方案**：手写受限 YAML 解析器（缩进/引号/block scalar 边界多，解析脆弱）；保留 JSON 仅改结构（嵌套与长模板可读性仍差）；项目级 `.smemory/prompts/` 覆盖文件（需在 init/install 生命周期物化并解决默认值升级冻结问题）；引入章节校验但不对配置错误 fail-fast（会延续静默回退问题）。

---

## D27 · 统一接入，分离会话来源和记忆落点（2026-12-29 定稿，T01–T14 已交付）

**背景**　同一目录可被不同宿主打开。用目录统一筛会话会丢失来源边界，按最先启动 daemon 的宿主选择生成通道又会让用户难以判断消耗哪个账户的额度。

**决策**　用户在 CLI 或单一 Skill 选择宿主及其项目和会话，显式指定生成与 Dreaming 共用的模型。来源分别记进度，同落点共享知识。增加受保护的 `memory_add`。Git 忽略改为授权项。

**理由与代价**　无需用户手工匹配跨宿主项目，能独立核对模型、数据和文件改动。代价是适配器要提供项目枚举，进度和修订须保留来源身份，安装器也要支持模块级变更。

**替代方案**　保留 TUI 与双 Skill 将继续维护两套入口。按目录分组或按宿主分库各自丢失独立来源或共享知识的能力。

**Supersedes（已生效）**　D14、D22 的 TUI 引导，D21 的双 Skill，D13 的单一路径，D19 的仅编辑限制和 D20 中不改 Git 忽略规则的部分。保留 D26 的项目 YAML。旧 TUI 代码、`onboarding_*` RPC 与 `meta.onboarding_*` 完成标记已移除，`recent_jobs` 保留给终端状态与历史；无法可靠映射来源的 v2 会话进度会在升级时重建并保留条目与修订。详见[产品设计](superpowers/specs/2026-12-29-onboarding-design.md)和[任务索引](superpowers/plans/2026-12-29-onboarding.md)。


## D28 · 验收修复：按宿主项目多落点接入、当前选择显式保留与按宿主模块授权（2026-12-29）

**背景**　统一接入首版在三处与产品设计不一致：计划按启动目录筛选来源，导致其他目录的宿主项目被 `other_roots_excluded` 排除；手动新项目策略（`autoEnable=false`）同时让当前已选项目变为未启用；终端授权把同一模块值写给全部宿主，重配回车会抹平宿主间差异。确认页还把多落点写成同一目录并重复列出文件。

**决策**　① 来源按宿主发现的项目驱动，不按启动目录筛选；计划以落点（物理目录）分组，同目录多宿主共享一次项目配置与 Git 忽略，不同落点分别读取进度、生成（各自 daemon）、记录启用边界、验证与重试；仅当未发现任何来源项目时把启动目录作为无会话新项目落点，未启用/未授权项目（包括预览后新发现的）不产生落点、不被 `apply` 扩张纳入。`SetupPlan.targets` 与 `SetupVerification.targets` 暴露逐落点信息。② 当前已选项目与以后新发现项目独立：当前选择通过 `overrides[sourceKey]="on"` 显式保留、取消/关闭记为 `"off"`，`autoEnable` 只作用于未设置/未来项目；终端切到手动策略时自动固定当前已选项目，Skill/脚本按同一方案传参并写明来源键取自 `inspect`。③ 终端授权按宿主独立：单宿主保持单个开关；多宿主每模块可回车保留差异、统一开关或按宿主分别设置。确认页按落点展示已选项目、会话数、写入位置与变更，文件清单只列一次且不合并多目录；开头文案改为直接功能与影响说明，CLI 帮助标题覆盖三宿主；Skill 安装说明指向 `npm install -g smarter-memory@alpha`。

**理由与代价**　来源身份仍归宿主项目、知识仍按落点共享，计划、确认与执行范围一致且可按落点定位失败与重试。代价是接入需要管理多个项目落点及其各自 daemon，`apply` 需逐个验证目标项目授权与安装路径；终端多宿主授权与确认输出更复杂。

**替代方案**　继续只处理启动目录会漏掉其他项目或把内容写错目录；按全局目录聚合会丢失跨宿主来源边界；在手动模式下自动把全部发现项目写成 `on` 会绕过"以后新项目按策略"的授权语义。

## D29 · 终端引导视觉与文案规范：行式输出内的轻量美化（2026-12-29）

**背景**　统一接入的七阶段行式引导可完成决策，但实际运行输出存在阶段性说明与正文重复、授权逐模块长问答、确认页重抄前文并展开 20+ 条文件路径、状态枚举与英文指令直出、路径过长等问题，用户反馈「很乱」。全屏 TUI 已在 T14 下线，且中文边框在窄终端与跨平台下易错位。

**决策**　① 保持行式输出与七阶段语义/默认值/机器接口不变，新增零依赖的 `src/terminal-style.ts`（16 色 SGR、CJK 显示宽度、列对齐、路径缩短），颜色仅在真实 TTY 且未设置 `NO_COLOR`、`TERM != dumb` 时启用；② 来源与授权各合并为一屏表格：来源默认全选已检测宿主、编号切换、`p` 按项目调整、`v` 查看会话；授权 Enter 接受全部、编号切换、`e` 按宿主分别设置、`?` 查看写入位置与关闭影响；③ 确认页只保留摘要，完整文件清单按 `v` 展开（多落点分别列出、每个路径只列一次）；④ 执行结果按配置/整理/工具/宿主操作/检索分组，信任与重载步骤用中文且只在确认页与结果页各出现一次；⑤ 界面全中文并统一状态词，不展示内部枚举/字段名（`pending_trust`、`applied`、`first`、`overrides[sourceKey]`、`trigger=`、`not-git`）；⑥ 选项说明文案收敛到 `src/setup.ts` 的 `buildSetupOptions`，终端只消费同一份数据。

**理由与代价**　保留行式输出的可复制、可测试与可管道化特性，同时用视觉层级、折叠与中文化显著降低首次接入的阅读负担；颜色只做增强，状态同时由符号与文字表达。代价是部分偏好单步确认的用户需要适应合并后的授权屏与 `?`/`v` 详情键；在非 TTY 环境下没有颜色与进度动画。

**替代方案**　恢复全屏 TUI（重新引入已下线的交互模型与中文边框对齐问题）；只改文案不改交互（逐模块问答与确认页重复罗列仍然存在）；引入第三方终端 UI 库（违反零运行时原生依赖与体积约束）。

---

## 已知限制（非决策，是当前边界）

| 限制 | 影响 | 备注 |
| --- | --- | --- |
| `eval/` 与 `scripts/demo.sh` 主要面向 POSIX | Windows 上核心包、daemon、hook、MCP 与测试可用 | `eval/` 后续按需适配 |
| 单 daemon 串行处理 job | 生成排队，不影响召回（0-LLM 即时返回） | LLM 调用为异步子进程，不阻塞 Node 事件循环 |
| 项目根按向上查找 `.smemory/` 锚定 | 子目录项目不会再向上合并到父项目；且跳过全局 `SMARTER_MEMORY_HOME` | 首次 `init` 决定归属；删目录即脱离 |
| v1 数据库不迁移 | 旧四类条目保留在 `legacy_v1_*` 表，不被新结构使用 | 需重新 bootstrap |
| Dreaming 仍在开发分支 | L2 `wiki/*.md` 和 L3 `MEMORY.md` 单向派生，手改不会反写 L1 | 见 `PRD.md §4` 与 `TECH_SPEC.md §4` |
| 无单条作废入口 | 人只能编辑或清空项目；作废来自生成侧 reconcile | 见 D19；后续可议 |
| 页内检索为词法打分 | 同义改写召回弱，依赖标题/字段用词 | 由 agent 选页 + 可多次查询缓解 |
| `SMARTER_MEMORY_DEBUG` 未接线 | 无 debug 日志级别 | 预留 |
| `auto` 探测顺序 | 依次探测 `codex` → `agy`（均不可用时回退 `codex` 报错） | 不自动回退 `mock` |
| M4 评测依赖外部条件 | 真实 LLM 实跑/官方 Docker 判分需用户本地 Codex 配置、Docker 与 swebench 包 | 见 eval/README.md；3×3 矩阵仍由多次 run + report 对比 |

## 未决问题（Open Questions）

1. **多宿主扩展**：已落地 Codex + Antigravity（见 D23）与 Claude Code（见 D25）；后续是否继续接入更多宿主？
2. **跨项目记忆**：哪些类型的记忆（如工具链避坑）应该跨项目？隐私与污染如何隔离？
3. **L2/L3 Dreaming 细节**：`MEMORY.md` 的硬预算上限、触发阈值、主题拆分粒度以及 L1 护栏后校验如何设计？
4. **Windows 支持**：已落地（见 D24：`\\.\pipe\sm-<hash>` Named Pipe + PowerShell Hook + stdin prompt + `src/platform.ts`）。
5. **npm 发布**：已发布 `@alpha` 预发版 `0.1.0-alpha.2`；转正 `0.1.0` 节奏视实测与 Dreaming 进展而定。
