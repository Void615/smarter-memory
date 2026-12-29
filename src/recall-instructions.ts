export const AGENTS_BLOCK_START = '<!-- >>> smarter-memory (managed) >>> -->';
export const AGENTS_BLOCK_END = '<!-- <<< smarter-memory (managed) <<< -->';
export const RULE_MARKER = 'smarter-memory-managed-rule';

/**
 * Single source of truth for shallow recall guidance shared by:
 *  - MCP `initialize.instructions`
 *  - Codex `~/.codex/AGENTS.md` managed block
 *  - Antigravity plugin `rules/AGENTS.md`
 */
export const RECALL_INSTRUCTIONS = [
  '使用 Smarter Memory（项目本地 `.smemory/`）时遵守以下流程：',
  '- 若项目内存在 `.smemory/MEMORY.md`（以及 `.smemory/wiki/*.md`），优先用原生读文件工具快速建立项目整体上下文，再按需下钻到结构化条目。',
  '- 开始或续做任务遇到不熟悉的模块/入口、项目约定、历史避坑、近期决策或环境限制时，先调用 `memory_pages` 查看页目录与 L2/L3 入口索引（`memory_md` / `wiki`，零注入只读元信息；跳过 `count=0` 的页），再按页调用 `memory_search(page, query?)` 检索（`query` 可省略或为空，直接列出页内高权威/最新条目）；引用条目时带上 `id`。在 Antigravity / Claude Code 全局插件或多工作区场景下，调用 `memory_pages` / `memory_search` / `memory_add` / `memory_edit` 时传入当前工作区绝对路径 `cwd`。',
  '- 真相优先级：当前代码与测试 > 用户明确指令 > 记忆；行动前先用当前代码/命令核对记忆是否仍然成立。',
  '- 发现条目过时或与当前代码/用户指令冲突时，调用 `memory_edit` 就地纠偏并填写 `reason`（说明依据），不要默默忽略。',
  '- 用户明确要求记住某条项目事实（如「帮我记住…」）时，先在相关页用 `memory_search` 确认是否已有条目：已有则按需 `memory_edit` 纠偏，没有则调用 `memory_add({page, title, fields, reason?, cwd?})` 新增条目；成功后立即返回条目 ID，其他宿主可查，该条目 `protection=1`，自动沉淀不会同名合并、更新或作废它。',
  '- 边界：`memory_edit` 只能编辑已有 active 条目，`memory_add` 只能按有效页与声明字段新增受保护条目（均不能删除、作废或复活）；不要写入密钥/凭据/个人通用风格；除非用户明确要求，不要修改 `protection=2` 的人工锁定条目。',
].join('\n');

export function renderAgentsManagedBlock(): string {
  return [
    AGENTS_BLOCK_START,
    '## Smarter Memory',
    '',
    RECALL_INSTRUCTIONS,
    AGENTS_BLOCK_END,
  ].join('\n');
}

export function renderPluginRuleFile(): string {
  return [
    '# Smarter Memory',
    '',
    RECALL_INSTRUCTIONS,
    '',
    `<!-- ${RULE_MARKER}: installed by \`smarter-memory install --target antigravity\`; reinstall updates this file, edits are preserved by uninstall -->`,
    '',
  ].join('\n');
}

/** Upsert the managed guidance block, preserving surrounding user content verbatim. */
export function withAgentsManagedBlock(text: string): string {
  const stripped = removeAgentsManagedBlock(text).text.trimEnd();
  const block = renderAgentsManagedBlock();
  return stripped.length > 0 ? `${stripped}\n\n${block}\n` : `${block}\n`;
}

export function removeAgentsManagedBlock(text: string): { text: string; removed: boolean } {
  const start = text.indexOf(AGENTS_BLOCK_START);
  const end = text.indexOf(AGENTS_BLOCK_END);
  if (start < 0 || end < 0 || end < start) return { text, removed: false };
  const before = text.slice(0, start);
  const after = text.slice(end + AGENTS_BLOCK_END.length);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const merged = (before + after).replace(/(?:\r?\n){3,}/g, eol + eol).trimEnd();
  return { text: merged, removed: true };
}
