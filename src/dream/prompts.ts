import { ItemRecord, PageCatalogEntry } from '../types';
import { clip, iso } from '../util';

export const DREAM_TAGS = {
  L1_ITEMS_OPEN: '<<<L1_ITEMS>>>',
  L1_ITEMS_CLOSE: '<<<END_L1_ITEMS>>>',
  INVALIDATED_OPEN: '<<<INVALIDATED_BLACKLIST>>>',
  INVALIDATED_CLOSE: '<<<END_INVALIDATED_BLACKLIST>>>',
  PINNED_OPEN: '<<<PINNED_MD>>>',
  PINNED_CLOSE: '<<<END_PINNED_MD>>>',
  PREVIOUS_OPEN: '<<<PREVIOUS_MEMORY_MD>>>',
  PREVIOUS_CLOSE: '<<<END_PREVIOUS_MEMORY_MD>>>',
  EXISTING_WIKI_OPEN: '<<<EXISTING_WIKI>>>',
  EXISTING_WIKI_CLOSE: '<<<END_EXISTING_WIKI>>>',
  PAGES_OPEN: '<<<PAGES_CATALOG>>>',
  PAGES_CLOSE: '<<<END_PAGES_CATALOG>>>',
} as const;

export const DREAM_MAX_ACTIVE_ITEMS = 120;
export const DREAM_MAX_INVALIDATED_ITEMS = 30;
export const DREAM_MAX_PINNED_CHARS = 4000;
export const DREAM_MAX_PREVIOUS_CHARS = 6000;
export const DREAM_MAX_WIKI_EXCERPT_TOTAL_CHARS = 16000;

export const DREAM_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['memory_md', 'wiki_ops', 'cited_item_ids', 'summary'],
  properties: {
    memory_md: { type: 'string' },
    wiki_ops: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['slug', 'action', 'title', 'summary', 'content', 'cited_item_ids'],
        properties: {
          slug: { type: 'string' },
          action: { type: 'string', enum: ['upsert', 'archive'] },
          title: { type: 'string' },
          summary: { type: 'string' },
          content: { type: 'string' },
          cited_item_ids: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    cited_item_ids: {
      type: 'array',
      items: { type: 'string' },
    },
    summary: { type: 'string' },
  },
};

export const SYSTEM_DREAM = [
  '你是 Smarter Memory 的 L2/L3 记忆整合器（Dreaming Engine）。',
  '你的任务是从 L1 结构化事实条目与可选的 PINNED.md 人工置顶规则中，单向提炼：',
  '1) 有篇幅上限的项目级工作雷达（L3 `.smemory/MEMORY.md`）；',
  '2) 按需自然涌现的专题文档变更（L2 `.smemory/wiki/<slug>.md` `wiki_ops`）。',
  '只输出符合 JSON Schema 的 JSON，不输出任何额外解释或代码块包裹。',
  '严禁 1:1 逐条照抄数据库；严禁把 L1 的 9 个页面 1:1 镜像成 wiki；严禁复活已作废黑名单中的任何旧结论；严禁遗漏 PINNED.md 或 protection=2（人工锁定）/ protection=1（Agent 纠偏）的核心约束。',
].join('');

/** Sort items by authority & utility: protection DESC, use_count DESC, updated_at DESC, id ASC. */
export function sortItemsForDream(items: ItemRecord[]): ItemRecord[] {
  return [...items].sort((a, b) => {
    if (b.protection !== a.protection) return b.protection - a.protection;
    if (b.use_count !== a.use_count) return b.use_count - a.use_count;
    if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
    return a.id.localeCompare(b.id);
  });
}

function formatFieldSummary(fields: Record<string, string>, maxPerField = 240): string {
  return Object.entries(fields)
    .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
    .map(([k, v]) => `${k}=${clip(v.replace(/\r?\n/g, ' ').trim(), maxPerField)}`)
    .join('; ');
}

function formatActiveItems(items: ItemRecord[]): string {
  if (!items.length) return '（无）';
  return items
    .map((it) => {
      const protLabel =
        it.protection >= 2 ? 'protection=2/human' : it.protection === 1 ? 'protection=1/agent' : 'protection=0';
      const meta = `page=${it.page} ${protLabel} uses=${it.use_count} updated=${iso(it.updated_at)}`;
      const fv = formatFieldSummary(it.fields);
      return `- [${it.id}] (${meta}) ${it.title}${fv ? ` :: ${fv}` : ''}`;
    })
    .join('\n');
}

function formatInvalidatedItems(items: ItemRecord[]): string {
  if (!items.length) return '（无）';
  return items
    .map((it) => {
      const reason = it.invalidated_reason ? ` reason=${clip(it.invalidated_reason.replace(/\r?\n/g, ' '), 80)}` : '';
      return `- [${it.id}] (page=${it.page}${reason}) ${it.title}`;
    })
    .join('\n');
}

function formatPagesCatalog(catalog: PageCatalogEntry[]): string {
  if (!catalog.length) return '（无）';
  return catalog
    .map((c) => `- ${c.page} (${c.title}): active=${c.count} fields=[${c.fields.join(', ')}] — ${clip(c.description.replace(/\r?\n/g, ' '), 80)}`)
    .join('\n');
}

export interface ExistingWikiPage {
  slug: string;
  title: string;
  line_count: number;
  char_count: number;
  excerpt: string;
}

function formatExistingWiki(pages: ExistingWikiPage[]): string {
  if (!pages.length) return '（无）';
  let remaining = DREAM_MAX_WIKI_EXCERPT_TOTAL_CHARS;
  const blocks: string[] = [];
  for (const p of pages) {
    const header = `- ${p.slug} (${p.title}, lines=${p.line_count}, chars=${p.char_count})`;
    if (remaining <= 0) {
      blocks.push(header);
      continue;
    }
    const perPageBudget = Math.min(remaining, Math.max(200, Math.floor(DREAM_MAX_WIKI_EXCERPT_TOTAL_CHARS / pages.length)));
    const excerpt = clip(p.excerpt.replace(/\r?\n/g, '\n').trim(), perPageBudget);
    remaining -= excerpt.length;
    blocks.push(excerpt ? `${header}\n  ${excerpt.replace(/\n/g, '\n  ')}` : header);
  }
  return blocks.join('\n');
}

export interface BuildDreamPromptInput {
  projectName: string;
  projectKey: string;
  activeItems: ItemRecord[];
  invalidatedItems: ItemRecord[];
  catalog: PageCatalogEntry[];
  pinnedMd: string;
  previousMemoryMd: string;
  existingWikiPages?: ExistingWikiPage[];
  maxLines: number;
  maxChars: number;
  maxWikiPages?: number;
  wikiMaxLines?: number;
  wikiMaxChars?: number;
  disallowedWikiSlugs?: string[];
}

export function buildDreamPrompt(input: BuildDreamPromptInput): { system: string; prompt: string } {
  const sortedActive = sortItemsForDream(input.activeItems);
  const cappedActive = sortedActive.slice(0, DREAM_MAX_ACTIVE_ITEMS);
  const sortedInvalidated = [...input.invalidatedItems]
    .sort((a, b) => (b.invalidated_at ?? b.updated_at) - (a.invalidated_at ?? a.updated_at))
    .slice(0, DREAM_MAX_INVALIDATED_ITEMS);
  const pinnedCapped = input.pinnedMd ? input.pinnedMd.replace(/\r\n/g, '\n').trim().slice(0, DREAM_MAX_PINNED_CHARS) : '';
  const previousCapped = input.previousMemoryMd
    ? input.previousMemoryMd.replace(/\r\n/g, '\n').trim().slice(0, DREAM_MAX_PREVIOUS_CHARS)
    : '';
  const existingWiki = input.existingWikiPages ?? [];
  const maxWikiPages = input.maxWikiPages ?? 6;
  const wikiMaxLines = input.wikiMaxLines ?? 160;
  const wikiMaxChars = input.wikiMaxChars ?? 8000;
  const disallowedSlugs = input.disallowedWikiSlugs ?? input.catalog.map((c) => c.page);

  const omittedActive = Math.max(0, sortedActive.length - cappedActive.length);
  const headerNote = omittedActive > 0 ? `\n（共 ${sortedActive.length} 条 active，已按保护级别与使用热度截取前 ${cappedActive.length} 条）` : '';

  const prompt = [
    `PROJECT: ${input.projectName} (${input.projectKey})`,
    `BUDGET: max_lines=${input.maxLines}, max_chars=${input.maxChars}, max_wiki_pages=${maxWikiPages}, wiki_max_lines=${wikiMaxLines}, wiki_max_chars=${wikiMaxChars}`,
    '',
    '# 目标与结构要求',
    '请整合为适合新会话开场快速建立项目视野的中文 Markdown 文档（L3 顶层雷达，不是数据库流水账），并按需生成或归档 L2 专题文档（`wiki_ops`）：',
    '建议 `memory_md` 包含以下章节（按实际有内容的内容精炼输出，不要硬凑空节）：',
    '1. `## 项目脉络`：一句话到几句话概括项目定位、核心模块、入口与关键构建/测试命令。',
    '2. `## 核心红线与约定`：置顶 `PINNED.md` 与 `protection=2`（人工锁定）、`protection=1`（Agent 纠偏）的关键规则，引用 `[itm_xxxxxxxx]`。',
    '3. `## 高频避坑与环境`：反复出现或代价高的坑点根因、解法与工具链/平台限制，引用 `[itm_xxxxxxxx]`。',
    '4. `## 近期主线`：最新关键决策、做到哪、待续事项，引用 `[itm_xxxxxxxx]`。',
    '5. `## L2 专题文档`：若有活跃的 `.smemory/wiki/<slug>.md`，列出向下指针（`- .smemory/wiki/<slug>.md — 简短主题`）。',
    '6. `## L1 页目录速查`：简短指出各页有几条 active 条目，提示 Agent 细节请通过 `memory_pages` + `memory_search` 按页下钻。',
    '',
    '# L2 专题文档（wiki_ops）规则',
    `- 仅当某个真实模块/领域具备稠密的跨条目知识（通常 >= 2 条相关 L1 条目或复杂的架构/避坑脉络）时，才通过 \`wiki_ops\` 创建或更新 \`.smemory/wiki/<slug>.md\`；条目稀疏或 \`max_wiki_pages=0\` 时返回 \`wiki_ops: []\`。`,
    `- **严禁 1:1 镜像 L1 页面**：禁止使用以下 L1 页面 ID 作为 slug：${disallowedSlugs.join(', ') || '（无）'}。请使用真实领域名 slug（仅小写字母、数字和连字符 \`[a-z0-9-]\`，如 \`windows-support\`、\`ipc-daemon\`、\`auth-flow\`）。`,
    `- 活跃专题总数不超过 ${maxWikiPages} 个；每个专题正文总行数 ≤ ${wikiMaxLines} 行、总字符数 ≤ ${wikiMaxChars} 字。`,
    '- 过时或不再值得单独维护的旧专题可使用 `action: "archive"` 归档。',
    '- **多轮增量保真**：更新已有专题时保留其中仍然成立的深度细节，不因改写而丢失已有高价值排查步骤或边界说明。',
    '- 所有活跃的 `.smemory/wiki/<slug>.md` 都应在 `memory_md` 中作为向下指针被提及。',
    '',
    '# 硬约束（必须遵守）',
    `1. 完整尊重 \`PINNED.md\` 全部约束，以及所有 \`protection=2\`（人工）与 \`protection=1\`（Agent）条目，并在对应条目后标注其 ID（形如 \`[itm_xxxxxxxx]\`）。`,
    '2. 严禁重新引入或暗示 `INVALIDATED_BLACKLIST` 中已作废的任何事实、标题或 ID。',
    '3. **过滤无关全局偏好与瞬时过程状态**：不要将与当前项目无关的全局个人工具偏好、或会话中途尚未收尾的瞬时状态（如“已启动后台任务待验收”）晋升为项目红线或长期主线。',
    `4. 严格控制篇幅：\`memory_md\` 总行数 ≤ ${input.maxLines} 行，总字符数 ≤ ${input.maxChars} 字。`,
    '5. `cited_item_ids` 填写正文中实际引用的 active 条目 ID 列表；`summary` 用 1 句话总结本次整合重点。',
    '',
    '# 人工置顶规则（PINNED.md，最高权威）',
    DREAM_TAGS.PINNED_OPEN,
    pinnedCapped || '（无）',
    DREAM_TAGS.PINNED_CLOSE,
    '',
    '# L1 页目录',
    DREAM_TAGS.PAGES_OPEN,
    formatPagesCatalog(input.catalog),
    DREAM_TAGS.PAGES_CLOSE,
    '',
    `# L1 活跃条目（按 protection / use_count / updated_at 排序）${headerNote}`,
    DREAM_TAGS.L1_ITEMS_OPEN,
    formatActiveItems(cappedActive),
    DREAM_TAGS.L1_ITEMS_CLOSE,
    '',
    '# 已作废黑名单（严禁复活）',
    DREAM_TAGS.INVALIDATED_OPEN,
    formatInvalidatedItems(sortedInvalidated),
    DREAM_TAGS.INVALIDATED_CLOSE,
    '',
    '# 现有 L2 专题文档（.smemory/wiki/*.md，供增量维护/归档参考）',
    DREAM_TAGS.EXISTING_WIKI_OPEN,
    formatExistingWiki(existingWiki),
    DREAM_TAGS.EXISTING_WIKI_CLOSE,
    '',
    '# 上一版 MEMORY.md（供增量演进参考，不要盲目保留已作废内容）',
    DREAM_TAGS.PREVIOUS_OPEN,
    previousCapped || '（无）',
    DREAM_TAGS.PREVIOUS_CLOSE,
  ].join('\n');

  return { system: SYSTEM_DREAM, prompt };
}
