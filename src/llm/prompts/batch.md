# 任务
从以下会话事实包中，一次性为下列多个页面提炼第一级 memory 操作（create / update / invalidate），每条操作必须带 page 字段指明目标页面 id。

# 页面定义与已有条目
{{pages_block}}

# 约束
- 每条操作必须包含 page 字段，且值必须是上述列出的页面 id 之一；fields 的 key 必须属于对应页面声明的字段名。
- update / invalidate 必须使用目标页面已有的 item_id；新建不需要 item_id。
- 已有条目中 protection>0 或 invalidated 的条目禁止修改或复活。
- 项目作用域边界：只沉淀当前项目特有的事实；忽略来自全局规则或通用个人习惯（如与当前项目无关的全局 CLI 偏好）的内容。
- 过滤瞬时过程状态：不要沉淀尚未结束的会话中途状态（如“已启动后台任务待验收”）。
- 动态时效收口（如 recent 等动态类条目）：发现旧动态已完成、已合入或被新进展覆盖时，主动使用 update 或 invalidate 更新/作废对应 item_id。
- title ≤ {{title_max}} 字，每个字段 ≤ {{field_max}} 字；不要粘贴大段源码或工具输出。
- 没有值得沉淀的内容就返回 {"operations":[]}。

# 事实包
<<<FACT_PACK>>>
{{fact_pack}}
<<<END_FACT_PACK>>>
