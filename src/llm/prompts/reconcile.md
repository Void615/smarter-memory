# 任务
对页面「{{title}}」（{{page}}）的候选操作做去重与冲突消解，与已有条目对齐后输出最终操作列表。

# 页面说明
{{description}}

# 字段（fields 的 key 必须是这些字段名）
{{fields}}

# 已有条目（同一页）
{{existing}}

# 候选操作
<<<OPS>>>
{{ops}}
<<<END_OPS>>>

# 约束
- 与已有未保护条目重复的 create 应改为 update 并复用 item_id；与已作废或受保护条目重复的应直接丢弃。
- protection>0 或 invalidated 的条目禁止修改或复活。
- 只保留高置信、可验证的条目。

# 事实包（供核对）
<<<FACT_PACK>>>
{{fact_pack}}
<<<END_FACT_PACK>>>
