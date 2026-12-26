# Smarter Memory（面向 Codex 的本地业务记忆）V1 技术架构方案（Tech Spec）

> **版本**：V1.0（架构定稿）  
> **日期**：2026-12-24  
> **关联 PRD**：[PRD.md](file:///Users/bytedance/dev/Smarter-Memory/PRD.md)（飞书版：`Smarter Memory V1 产品需求文档`）  
> **适用范围**：总体技术形态、模块边界、核心链路、成本与稳定性设计（本阶段聚焦高层架构，暂不展开底层数据库 DDL 与细粒度同步实现）

---

## 1. 背景、约束与已核实底座

### 1.1 目标与核心约束
本方案面向个人开发者构建一款**轻量、可插拔的 Codex 本地业务记忆插件/进程**，在保持非侵入共存的前提下，实现结构化业务记忆的冷启沉淀、任务期精准消费、全链路溯源与 Agent 自主纠偏，并满足以下四条硬约束：

1. **体验红线**：Hook 同步路径必须低延迟（P95 < 20ms）且严格克制上下文注入体量，不拖慢 Codex 主交互、不在 TUI 中刷屏。
2. **成本红线**：全链路净总成本（在线任务消耗 + 离线沉淀/精排额外消耗）V1 目标与 Codex Native Memory 基本持平。
3. **非侵入红线**：绝不修改用户项目源码、Git 历史、指令文件（`AGENTS.md` / `CLAUDE.md` 等）与仓库既有文档；不强制关闭或改写 Codex 原生记忆配置。
4. **单包可插拔**：以单一 TypeScript npm 包交付，安装与卸载完全可逆，复用本机 Codex 既有登录态与模型配置，零额外 API Key 门槛。

### 1.2 已核实的本机运行环境（基于 `codex-cli 0.180.0` / `Node v22.23.4`）
为避免方案建立在臆测之上，以下运行时事实已完成实测核验：

* **Hook 与 MCP 扩展口**：`hooks` 与 `mcp` 均为 `stable`；但 `plugin_hooks` 标志已为 `removed = false`，故**不可依赖 Codex Plugin 清单自动挂载 Hook**，须通过安装器向 `~/.codex/hooks.json` 增量注册 Hook 并配置本地 `stdio` MCP Server。
* **Hook 上下文与渲染特性**：Codex Hook 通过 `stdin` 提供 `session_id`、`cwd`、`transcript_path`、`prompt`、`tool_name` / `tool_input` / `tool_response`，通过 `stdout` 的 `hookSpecificOutput.additionalContext` 注入上下文。由于 Codex TUI 会显式渲染 `additionalContext`，注入内容必须极度精简。
* **Codex 原生项目与会话存储**：本机 `~/.codex/state_<N>.sqlite` 原生维护 `projects`、`project_roots`、`threads`（含 `project_id`、`cwd`、`rollout_path`、`recency_at_ms`）；原始对话日志存放于 `~/.codex/sessions/` JSONL。只读访问即可对齐 Codex 项目边界并毫秒级定位最近 $k$ 个历史会话。
* **本机免鉴权 LLM 通道**：`codex exec` 原生支持 `--ephemeral`（不落盘）、`--disable hooks`（禁递归）、`--no-read-memories`（防原生记忆干扰）、`--sandbox read-only`、`--output-schema <file>`（强结构化 JSON）与 `--json`（精确 token 统计）。
* **零原生编译底座**：Node v22 内置 `node:sqlite`，单 npm 包无需编译 `better-sqlite3` 等 C++ 扩展。

---

## 2. 关键技术选型与权衡（Trade-offs）

| 决策域 | 备选方案 | 最终选型 | 选型理由与代价权衡 |
| :--- | :--- | :--- | :--- |
| **运行形态** | A. 纯无状态 CLI（每次 Hook 现起进程）<br>B. 极薄转发壳 + 按需懒启动本地轻 Daemon | **方案 B（薄壳 + 懒启动 Daemon）** | 消除高频 Hook 冷启动延迟（压至 <15ms）；统一串行化本地写操作防锁冲突；`Stop` 事件 5ms 入队后异步沉淀不阻塞 Codex。Daemon 空闲超时自动退出，无常驻负担。 |
| **开发语言与分发** | A. TypeScript（单 npm 包）<br>B. Python<br>C. Go / Rust | **方案 A（TypeScript 单 npm 包）** | 开发者一行 `npm`/`npx` 即可插拔安装；Node 22 原生内置 SQLite，零编译依赖；MCP SDK、结构化 Schema 校验与本地 Daemon 开发迭代效率最高。 |
| **LLM 调用通道** | A. 独立配置外部 API Key<br>B. 复用本机 Codex 鉴权（默认 `codex exec` 通道 + 抽象接口） | **方案 B（复用 Codex，默认 `codex exec`）** | 零配置兼容所有 Codex 登录态（OAuth/DPoP/自定义 Provider），原生带 `--output-schema` 与 token 统计。代价是子进程冷启动有几百毫秒级延迟，通过**读路径 0-LLM + Rerank 短路阀**吸收；底层保留 `LLMRunner` 接口以便未来按需扩展直连 HTTP 通道。 |
| **项目作用域对齐** | A. 仅按 Git Root 推导<br>B. 优先只读对齐 Codex 原生项目表，缺省降级 Git Root，无项目归 `default` | **方案 B（对齐 Codex 项目，无项目归 `default`）** | 精确匹配用户的 Codex 项目心智（含多根目录项目），且可直接索引最近 $k$ 个历史会话；保留配置与目录扫描降级路径，防范 Codex 升级改表结构。 |
| **存储与真源边界** | A. 纯 Markdown 文件<br>B. SQLite 结构化真源 + Markdown 同步可读视图 | **方案 B（SQLite 真源 + Markdown 视图）** | SQLite 承载结构化索引、条目状态、变更溯源与防回滚锁；Markdown 作为人类可读可改的同步视图（检测人工修改并回填加锁）。本阶段仅锁定分工边界，具体表结构与同步细节留待下一阶段展开。 |

---

## 3. 总体架构设计

系统由**单一 npm 包**交付，运行期拆分为**极薄接入壳**与**本地懒启动 Daemon** 两层，所有状态读写与外部模型调用全部收敛在 Daemon 内完成。

```mermaid
flowchart TB
    subgraph Codex["1. Codex 运行时（不强改原生记忆配置）"]
        H["Lifecycle Hooks<br/>SessionStart / UserPrompt / PreTool / PostTool / Stop"]
        M["MCP Client (stdio)"]
    end

    subgraph Pkg["2. Smarter Memory 单 npm 包（极薄接入壳）"]
        CLI["CLI 管理入口<br/>install / uninstall / bootstrap / status"]
        HB["Hook Bridge<br/>本地转发 (15ms 内 · Fail-open)"]
        MB["MCP Bridge<br/>memory_search / memory_mutate"]
    end

    subgraph Daemon["3. Local Memory Daemon（懒启动 · 空闲退出 · Unix Socket）"]
        PR["项目与会话解析器<br/>对齐 Codex 项目 / 兜底 default"]
        RE["在线消费引擎<br/>轻 Push (0-LLM) + 深 Pull (三段检索)"]
        WE["异步沉淀与自愈引擎<br/>冷启 / 轨迹压缩 / 局部 DAG / 纠偏防回滚"]
        MET["计量观测模块<br/>Token / 耗时 / 命中与纠偏统计"]
    end

    subgraph Infra["4. 底层依赖与本地数据面"]
        DB["SQLite 真源<br/>条目 / 索引 / 溯源 / 锁"]
        MD["Markdown 页面视图<br/>导航 / 约定 / 避坑 / 动态"]
        LLM["LLMRunner 统一接口<br/>codex exec --ephemeral --disable hooks"]
        CS["~/.codex/ 本地只读状态<br/>state_*.sqlite / sessions/*.jsonl"]
    end

    H --> HB
    M --> MB
    HB --> RE
    HB --> WE
    MB --> RE
    MB --> WE
    CLI --> PR
    CLI --> WE
    PR -.只读.-> CS
    RE --> DB
    WE --> DB
    DB <--> MD
    WE --> LLM
    RE -.仅歧义深查.-> LLM
    RE --> MET
    WE --> MET
```

### 核心模块职责
1. **接入适配层（CLI / Hook Bridge / MCP Bridge）**：
   * `CLI`：负责可逆安装/卸载（增量合并 `~/.codex/hooks.json` 与 MCP 配置）、冷启动触发（`bootstrap --k`）与状态观测。
   * `Hook Bridge`：仅做 `stdin` 透传、Unix Socket 通信与 `stdout` 输出；若 Daemon 不可达或超时，静默放行（Fail-open），绝不阻塞 Codex 正常工作。
   * `MCP Bridge`：仅暴露极简工具面（`memory_search` 深查、`memory_mutate` 纠偏/作废），压低工具定义本身的上下文开销。
2. **项目与会话解析器（Project & Session Resolver）**：
   * 实时请求按 `session_id` / `cwd` 优先查询 Codex `state_<N>.sqlite`（只读 URI 模式）获取 Codex `project_id`；未命中时降级匹配 `[projects]` / Git Root；均无归属则落 `default`。
   * 冷启动时直接按 `project_id` 拉取最近 $k$ 个非归档交互会话的 `rollout_path`，数据库不可用时回退扫描 `~/.codex/sessions/` JSONL。
3. **在线消费引擎（Read Engine）**：
   * **轻 Push（Hook 侧，100% 0-LLM）**：通过规则/路径匹配与本地全文索引完成毫秒级召回，带会话级去重（已推条目不重复刷屏）。
   * **深 Pull（MCP 侧，三段式检索）**：语义分类路由锁定目标业务页 → 页内关键词与预设同义触发词定位候选 → 带短路阀的判断器精排（Judge Rerank），返回精炼内容、条目 ID 与来源溯源。
4. **异步沉淀与自愈引擎（Write & Self-Healing Engine）**：
   * **两阶段增量 DAG**：冷启动与任务后沉淀共用同一管线——Stage 1 确定性清洗压缩（剔除冗长工具输出，提取高密度事实包，0-LLM）→ Stage 2 按 4 类业务页面路由，**仅对有新信号的分类页执行局部合并更新**。
   * **自主纠偏与防回滚**：接收 `memory_mutate` 后写入变更溯源并提升条目保护级别；任何后续沉淀或冷启重跑均不得用更早会话的旧陈述覆盖已纠偏或人工修改的条目。
5. **LLMRunner 与全链路计量模块**：
   * 统一封装模型调用，强制注入防递归与隔离参数，并记录在线注入量、检索耗时、离线沉淀 Token 与命中/纠偏事件，直接输出 3×3 评测总账。

---

## 4. 核心链路与契约边界

### 4.1 读写与自愈核心时序
下图展示单次 Codex 会话内同步快返路径与后台异步沉淀路径的边界划分：

```mermaid
sequenceDiagram
    participant C as Codex Runtime
    participant B as Hook / MCP Bridge
    participant D as Local Daemon
    participant S as SQLite & Markdown
    participant L as LLMRunner (codex exec)

    Note over C,D: 1. 任务开始（0-LLM 静态前缀，保 Prompt Cache）
    C->>B: SessionStart (session_id, cwd)
    B->>D: Unix Socket 请求 (<15ms)
    D->>S: 解析项目 & 读极简导航概览
    D-->>C: additionalContext (稳定导航摘要)

    Note over C,D: 2. 关键节点轻触达（0-LLM + 会话内去重）
    C->>B: PreToolUse / UserPromptSubmit
    B->>D: 路径/命令/关键词匹配
    D->>S: 本地索引检索 & 去重校验
    alt 高置信命中红线或坑点
        D-->>C: 2~4 行极简 additionalContext
    else 无高置信命中
        D-->>C: 空返回（静默，零打扰）
    end

    Note over C,L: 3. 复杂问题主动深查（三段检索 + 短路阀）
    C->>B: MCP memory_search(query)
    B->>D: 语义分类路由 → 页内关键词匹配
    D->>S: 拉取候选条目
    alt 候选多且存在歧义
        D->>L: Judge Rerank (--ephemeral --disable hooks)
        L-->>D: 精排结果 + Token 计量
    end
    D-->>C: 精炼条目 + item_id + 来源溯源

    Note over C,S: 4. 发现不符时 Agent 自主纠偏
    C->>B: MCP memory_mutate(item_id, update/invalidate, reason)
    B->>D: 校验并更新条目
    D->>S: 落库 + 写变更溯源 + 加纠偏锁 + 刷新 Markdown
    D-->>C: 确认结果

    Note over C,L: 5. 任务结束异步增量沉淀（不阻塞主流程）
    C->>B: Stop (session_id, transcript_path)
    B->>D: 事件入队 (<5ms 立即返回)
    D-->>C: exit 0
    D->>D: 空闲防抖 → Stage 1 确定性清洗压缩 (0-LLM)
    D->>L: Stage 2 局部 DAG 更新有变动分类页 (--ephemeral --disable hooks)
    L-->>D: 结构化增量 + Token 计量
    D->>S: 防回滚校验 → 落库溯源 → 同步刷新 Markdown
```

### 4.2 生命周期接入契约与预算控制

| 接入点 | 类型 | 延迟预算 | LLM 使用策略 | 输出与注入约束 |
| :--- | :--- | :--- | :--- | :--- |
| **`SessionStart`** | Hook | < 20ms | **0-LLM** | 仅输出极简项目导航概览（固定结构、严格控字数），保证会话前缀稳定以保护 Prompt Cache |
| **`PreToolUse`** | Hook | < 15ms | **0-LLM** | 按文件路径/命令特征匹配高优业务约定与坑点；会话内去重，未高置信命中则静默 |
| **`UserPromptSubmit`** | Hook | < 20ms | **0-LLM** | 本地全文检索匹配近期动态/约束；严控最多 1~2 条极简提示，规避 TUI 刷屏 |
| **`PostToolUse`** | Hook | < 10ms | **0-LLM** | 仅轻量记录关键失败/通过信号；高置信匹配历史报错指纹时可附极简避坑提示 |
| **`Stop`** | Hook | < 10ms | **0-LLM（仅入队）** | 立即返回不阻塞交互；Daemon 防抖合并后在后台异步跑增量沉淀 DAG |
| **`memory_search`** | MCP Tool | 常规 < 50ms；精排 1~2s | **短路阀 + 按需轻量精排** | 语义路由 → 关键词/别名定位 → 歧义时调 Judge Rerank；返回带 `item_id` 与溯源标识 |
| **`memory_mutate`** | MCP Tool | < 30ms | **0-LLM** | 支持 `update` / `invalidate`；强制记录原因与会话溯源，提升保护锁防旧历史回滚 |

---

## 5. 成本控制、稳定性与风险兜底

### 5.1 守住「V1 净成本 ≈ Codex Native」的四道杠杆
1. **读路径 0-LLM 为主**：全部生命周期 Hook 零模型调用，MCP 深查通过短路阀避免对明确结果重复调用 Judge。
2. **保护 Prompt Cache**：`SessionStart` 注入前缀在单会话内绝对静态；运行中 `additionalContext` 严格去重且极简，避免破坏缓存命中率。
3. **写前确定性压缩**：Stage 1 先用纯本地规则剥离 Codex rollout 中占比 70%~85% 的冗长工具输出与重复上下文，仅把高密事实包送入 LLM。
4. **局部 DAG 按需计算**：只对本次有增量信号的分类页触发合并节点，无变动页面零开销；默认使用轻量模型/低推理档位（`--effort low`）。

### 5.2 异常场景与工程风险兜底矩阵

| 风险 / 异常场景 | 潜在影响 | 架构级兜底与防控策略 |
| :--- | :--- | :--- |
| **Daemon 异常或启动超时** | Hook 阻塞导致 Codex 卡死 | Hook Bridge 设极短超时（如 300ms）且严格 **Fail-open**，失败静默放行，不影响 Codex 主流程 |
| **内部 LLM 调用引发 Hook 递归** | `codex exec` 再次触发本插件 Hook 形成死循环或脏会话 | `LLMRunner` 强制固定传入 `--ephemeral --disable hooks --no-read-memories --sandbox read-only`，同时环境变量打内部标记双保险 |
| **Codex 升级变更 `state_*.sqlite` 结构** | 无法识别 Codex 项目或找不到历史会话 | 动态发现最新 `state_<N>.sqlite` 并严格只读打开；查询失败自动降级读取 `config.toml` `[projects]` 并扫描 `~/.codex/sessions/` JSONL |
| **多终端并行写冲突** | 同项目多会话并发沉淀写坏本地文件 | 所有写操作收敛到单实例 Local Daemon 串行队列；文件刷新采用原子替换（写临时文件后 rename） |
| **`codex exec` 子进程延迟偏高** | MCP 在线精排等待感明显 | 短路阀拦截大部分无需精排的查询；`LLMRunner` 接口与具体通道解耦，必要时可无感扩展直连 Provider HTTP Adapter |
| **TUI 显式渲染 `additionalContext` 刷屏** | 开发者体验受损、关闭插件 | 严格限制 Hook 输出条数与字符预算，无高置信命中强制静默，厚重内容一律下沉到 MCP Pull |
| **用户手改 Markdown 与自动沉淀冲突** | 人工修正被系统覆盖，信任崩塌 | 写前校验 Markdown 变更时间戳/哈希，检测到人工修改先回填并加最高保护锁，严禁自动沉淀覆盖 |

### 5.3 3×3 评测内建计量支撑
Daemon 内置独立计量日志，每次运行自动记录以下原子指标，确保 3×3 对照（无 Memory / Codex Native / Smarter Memory）可直接出客观报表：
* **在线侧**：每次会话总轮数、首次编辑前工具调用与读文件次数、Hook 注入字符/Token 估算、MCP 检索次数与耗时。
* **离线侧**：冷启动与任务后沉淀各阶段输入/输出 Token（直接解析 `codex exec --json` 原始计量）与调用次数。
* **质量侧**：记忆命中次数、Agent 主动发起 `memory_mutate`（修正/作废）次数与溯源明细。

---

## 6. V1 开发里程碑（收敛路径）

| 阶段 | 核心交付目标 | 关键验收点 |
| :--- | :--- | :--- |
| **M1：底座与可插拔骨架** | 单 npm 包脚手架、懒启动 Daemon（Unix Socket）、`install/uninstall`、Codex 项目/会话解析器、最小存储骨架 | 安装不破坏已有 `hooks.json` 与原生配置；卸载干净还原；Hook 转发 P95 < 15ms 且 Fail-open 验证通过 |
| **M2：冷启与增量沉淀 DAG** | `LLMRunner`（`codex exec` 封装）、Stage 1 轨迹清洗压缩、Stage 2 四分类局部 DAG、`bootstrap --k` 与 `Stop` 异步队列 | 可从真实项目最近 $k$ 个会话产出 4 张可读 Markdown 页面；验证零递归污染与 Token 计量准确 |
| **M3：在线消费与自愈闭环** | 生命周期轻 Push（带去重与字数红线）、MCP `memory_search`（三段检索+短路阀）与 `memory_mutate`（纠偏/作废/防回滚） | 命中红线可精准低打扰触达；Agent 自主修正/作废后重跑沉淀不被旧历史覆写 |
| **M4：3×3 评测验证与调优** | 基于备选基准（优先 `SWE-Bench-CL` 子集 + 专项规则/防腐用例）跑通三组对照，完成效果/效率/成本调优 | 效果与摸排效率稳定领先无 Memory 与 Codex Native；V1 净总成本与 Codex Native 持平 |
