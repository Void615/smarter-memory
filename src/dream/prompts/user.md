PROJECT: {{project}} ({{project_key}})
BUDGET: max_lines={{max_lines}}, max_chars={{max_chars}}, max_wiki_pages={{max_wiki_pages}}, wiki_max_lines={{wiki_max_lines}}, wiki_max_chars={{wiki_max_chars}}

# 目标与结构要求
请整合为适合新会话开场快速建立项目视野的中文 Markdown 文档（L3 顶层雷达，不是数据库流水账），并按需生成或归档 L2 专题文档（`wiki_ops`）：
建议 `memory_md` 包含以下章节（按实际有内容的内容精炼输出，不要硬凑空节）：
{{sections}}

# L2 专题文档（wiki_ops）规则
{{l2_guidance}}

# 硬约束（必须遵守）
1. 完整尊重 `PINNED.md` 全部约束，以及所有 `protection=2`（人工）与 `protection=1`（Agent）条目，并在对应条目后标注其 ID（形如 `[itm_xxxxxxxx]`）。
2. 严禁重新引入或暗示 `INVALIDATED_BLACKLIST` 中已作废的任何事实、标题或 ID。
3. **过滤无关全局偏好与瞬时过程状态**：不要将与当前项目无关的全局个人工具偏好、或会话中途尚未收尾的瞬时状态（如“已启动后台任务待验收”）晋升为项目红线或长期主线。
4. 严格控制篇幅：`memory_md` 总行数 ≤ {{max_lines}} 行，总字符数 ≤ {{max_chars}} 字。
5. `cited_item_ids` 填写正文中实际引用的 active 条目 ID 列表；`summary` 用 1 句话总结本次整合重点。

# 人工置顶规则（PINNED.md，最高权威）
{{pinned_block}}

# L1 页目录
{{pages_block}}

# L1 活跃条目（按 protection / use_count / updated_at 排序）{{active_header_note}}
{{l1_items_block}}

# 已作废黑名单（严禁复活）
{{invalidated_block}}

# 现有 L2 专题文档（.smemory/wiki/*.md，供增量维护/归档参考）
{{existing_wiki_block}}

# 上一版 MEMORY.md（供增量演进参考，不要盲目保留已作废内容）
{{previous_memory_block}}
