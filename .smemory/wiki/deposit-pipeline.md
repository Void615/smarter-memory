# 记忆沉淀管线与可观测性

## 核心模块与入口
- **Stage 1 清洗与 FactPack 构建**：位于 `src/deposit/stage1.ts:47-107`（`summarizeCommand`、`buildFactPack`），负责从 L0 会话轨迹提取命令与对话摘要并构建 FactPack [itm_afc9a4c345]。
- **产出物位置**：L3 顶层工作雷达输出至 `.smemory/MEMORY.md`，L2 专题文档输出至 `.smemory/wiki/` [itm_ef3e015499]。

## 触发命令与 agy 超时调优
- **单会话冷启（L1）**：`SMARTER_MEMORY_LLM=agy smarter-memory bootstrap --k 1` [itm_afc9a4c345]
- **L2/L3 整合（Dreaming）**：`smarter-memory dream` [itm_afc9a4c345]
- **agy 批处理超时防护**：通过 `agy` 通道执行多页 `bootstrap` 或 `dream` 耗时常达 4–5 分钟，默认 60s daemon 空闲超时会导致中途断连；执行时需显式设置 `SMARTER_MEMORY_LLM=agy` 并调大 `SMARTER_MEMORY_IDLE_TIMEOUT_MS`（建议 `600000` 或 `900000`） [itm_137c81927f]。

## Stage 1 已知问题与修复要点
1. **命令摘要被时间戳首行吞没** [itm_9c3f37910c]
   - **现象**：Antigravity 会话经 `buildFactPack` 后，命令摘要全部折叠为 `=> OK/FAILED :: Created At: ...`，真实输出与报错丢失。
   - **根因**：`src/deposit/stage1.ts` 中 `summarizeCommand` 仅取 `firstLine(text)`，而 Antigravity 工具日志首行固定为 `Created At: <timestamp>`。
   - **解法**：清洗命令输出时跳过 `Created At:` 元信息头行，再提取真实 stdout 或关键报错行。
2. **长会话截断方向错位** [itm_e01a25e872]
   - **现象**：长会话构建 FactPack 时保留了末尾对话，但后半段真实的改动与验证命令记录丢失。
   - **根因**：`src/deposit/stage1.ts` 对对话取末尾（`users.slice(-5)` / `assistants.slice(-4)`），而对命令等段采用了相反的截断方向。
   - **解法**：统一 FactPack 各段的截断或采样方向，避免丢弃长会话后半段关键改动与验证信息。

## 可观测数据与排查入口
- **核心表与源码位置** [itm_46065a40bc]：
  - 表结构：`src/store/schema.ts:75-85`（记录 9 类事件的 `metrics` 表、异步沉淀任务 `jobs` 表、变更审计 `revisions` 表）。
  - 存储查询：`src/store/store.ts:491-561`。
  - Daemon RPC：`src/daemon/server.ts:493-513`；运行日志位于 `.smemory/runtime/daemon.log`。
- **排查方式**：运行 `smarter-memory status` 查看累计 Metering，或通过 `recent_jobs` RPC / TUI「生成记录」查看异步沉淀任务明细 [itm_46065a40bc]。
