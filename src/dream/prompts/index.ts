import * as fs from 'node:fs';
import * as path from 'node:path';
import { DreamConfig, ItemRecord, PageCatalogEntry } from '../../types';
import { renderTemplate } from '../../llm/prompts';
import { clip, iso } from '../../util';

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

function loadPromptFile(name: string): string {
  const raw = fs.readFileSync(path.join(__dirname, name), 'utf8');
  return raw.replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
}

export const SYSTEM_DREAM = loadPromptFile('system.md');

export const DREAM_USER_PLACEHOLDERS = [
  'project',
  'project_key',
  'max_lines',
  'max_chars',
  'max_wiki_pages',
  'wiki_max_lines',
  'wiki_max_chars',
  'sections',
  'l2_guidance',
  'pinned_block',
  'pages_block',
  'active_header_note',
  'l1_items_block',
  'invalidated_block',
  'existing_wiki_block',
  'previous_memory_block',
] as const;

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
    .map(
      (c) =>
        `- ${c.page} (${c.title}): active=${c.count} fields=[${c.fields.join(', ')}] — ${clip(c.description.replace(/\r?\n/g, ' '), 80)}`,
    )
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

function formatSections(dream: DreamConfig): string {
  return dream.l3.sections
    .map((s, i) => `${i + 1}. \`## ${s.heading}\`：${s.guidance}`)
    .join('\n');
}

function formatL2Guidance(dream: DreamConfig, disallowedSlugs: string[]): string {
  const vars = {
    disallowed_slugs: disallowedSlugs.join(', ') || '（无）',
    max_wiki_pages: String(dream.max_wiki_pages),
    wiki_max_lines: String(dream.wiki_max_lines),
    wiki_max_chars: String(dream.wiki_max_chars),
  };
  return dream.l2.guidance.map((rule) => `- ${renderTemplate(rule, vars)}`).join('\n');
}

function tagBlock(open: string, close: string, content: string): string {
  return `${open}\n${content || '（无）'}\n${close}`;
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
  dream: DreamConfig;
  disallowedWikiSlugs?: string[];
}

export function buildDreamPrompt(input: BuildDreamPromptInput): { system: string; prompt: string } {
  const { dream } = input;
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
  const disallowedSlugs = input.disallowedWikiSlugs ?? input.catalog.map((c) => c.page);

  const omittedActive = Math.max(0, sortedActive.length - cappedActive.length);
  const headerNote = omittedActive > 0 ? `\n（共 ${sortedActive.length} 条 active，已按保护级别与使用热度截取前 ${cappedActive.length} 条）` : '';

  const vars: Record<string, string> = {
    project: input.projectName,
    project_key: input.projectKey,
    max_lines: String(dream.max_lines),
    max_chars: String(dream.max_chars),
    max_wiki_pages: String(dream.max_wiki_pages),
    wiki_max_lines: String(dream.wiki_max_lines),
    wiki_max_chars: String(dream.wiki_max_chars),
    sections: formatSections(dream),
    l2_guidance: formatL2Guidance(dream, disallowedSlugs),
    pinned_block: tagBlock(DREAM_TAGS.PINNED_OPEN, DREAM_TAGS.PINNED_CLOSE, pinnedCapped),
    pages_block: tagBlock(DREAM_TAGS.PAGES_OPEN, DREAM_TAGS.PAGES_CLOSE, formatPagesCatalog(input.catalog)),
    active_header_note: headerNote,
    l1_items_block: tagBlock(DREAM_TAGS.L1_ITEMS_OPEN, DREAM_TAGS.L1_ITEMS_CLOSE, formatActiveItems(cappedActive)),
    invalidated_block: tagBlock(
      DREAM_TAGS.INVALIDATED_OPEN,
      DREAM_TAGS.INVALIDATED_CLOSE,
      formatInvalidatedItems(sortedInvalidated),
    ),
    existing_wiki_block: tagBlock(DREAM_TAGS.EXISTING_WIKI_OPEN, DREAM_TAGS.EXISTING_WIKI_CLOSE, formatExistingWiki(existingWiki)),
    previous_memory_block: tagBlock(DREAM_TAGS.PREVIOUS_OPEN, DREAM_TAGS.PREVIOUS_CLOSE, previousCapped),
  };

  return { system: SYSTEM_DREAM, prompt: renderTemplate(loadPromptFile('user.md'), vars) };
}
