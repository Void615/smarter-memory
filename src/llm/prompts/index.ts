import * as fs from 'node:fs';
import * as path from 'node:path';
import { ItemRecord, MemoryConfig, PageDef } from '../../types';
import { configLimits } from '../../memory-config';
import { clip } from '../../util';

export const TAGS = {
  FACT_PACK_OPEN: '<<<FACT_PACK>>>',
  FACT_PACK_CLOSE: '<<<END_FACT_PACK>>>',
  OPS_OPEN: '<<<OPS>>>',
  OPS_CLOSE: '<<<END_OPS>>>',
  pageLine: (p: string) => `PAGE: ${p}`,
  pagesLine: (pages: string[]) => `PAGES: ${pages.join(', ')}`,
};

function loadPromptFile(name: string): string {
  const raw = fs.readFileSync(path.join(__dirname, name), 'utf8');
  return raw.replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
}

export const SYSTEM_EXTRACT = loadPromptFile('system.md');

export const PROMPT_PLACEHOLDERS = {
  extract: ['page', 'title', 'description', 'include', 'exclude', 'fields', 'existing', 'fact_pack', 'title_max', 'field_max'],
  batch: ['pages_block', 'fact_pack', 'title_max', 'field_max'],
  reconcile: ['page', 'title', 'description', 'include', 'exclude', 'fields', 'existing', 'fact_pack', 'ops', 'title_max', 'field_max'],
} as const;

/**
 * Output schema derived from the page's configured business fields (single source of truth:
 * structure / fields / rules all come from `.smemory/config.yaml`).
 */
export function buildOpsSchema(page: PageDef): Record<string, unknown> {
  const fieldProps: Record<string, unknown> = {};
  for (const f of page.fields) fieldProps[f.name] = { type: 'string' };
  return {
    type: 'object',
    required: ['operations'],
    additionalProperties: false,
    properties: {
      operations: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            op: { type: 'string', enum: ['create', 'update', 'invalidate'] },
            item_id: { type: 'string' },
            title: { type: 'string' },
            fields: {
              type: 'object',
              additionalProperties: false,
              properties: fieldProps,
            },
            reason: { type: 'string' },
          },
          required: ['op'],
        },
      },
    },
  };
}

/**
 * Output schema for batched multi-page extraction: each operation specifies target `page`.
 * Uses the union of declared fields across participating pages for broad provider compatibility;
 * downstream `validateOpsByPage` strictly filters fields per target page.
 */
export function buildBatchOpsSchema(pages: PageDef[]): Record<string, unknown> {
  const pageIds = pages.map((p) => p.id);
  const fieldProps: Record<string, unknown> = {};
  for (const p of pages) {
    for (const f of p.fields) fieldProps[f.name] = { type: 'string' };
  }
  return {
    type: 'object',
    required: ['operations'],
    additionalProperties: false,
    properties: {
      operations: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            page: { type: 'string', enum: pageIds },
            op: { type: 'string', enum: ['create', 'update', 'invalidate'] },
            item_id: { type: 'string' },
            title: { type: 'string' },
            fields: {
              type: 'object',
              additionalProperties: false,
              properties: fieldProps,
            },
            reason: { type: 'string' },
          },
          required: ['page', 'op'],
        },
      },
    },
  };
}

export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => (key in vars ? vars[key] : ''));
}

export function formatExistingItems(items: ItemRecord[], maxItems = 40): string {
  if (!items.length) return '（无）';
  const shown =
    items.length <= maxItems
      ? items
      : [...items]
          .sort((a, b) => {
            const pDiff = (b.protection > 0 ? 1 : 0) - (a.protection > 0 ? 1 : 0);
            if (pDiff !== 0) return pDiff;
            const sDiff = (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1);
            if (sDiff !== 0) return sDiff;
            return (b.updated_at ?? 0) - (a.updated_at ?? 0);
          })
          .slice(0, maxItems);
  const lines = shown.map((it) => {
    const flags = `${it.status === 'active' ? 'active' : 'invalidated'}${it.protection > 0 ? ` protection=${it.protection}` : ''}`;
    const fv = Object.entries(it.fields)
      .map(([k, v]) => `${k}=${clip(v.replace(/\n/g, ' '), 160)}`)
      .join('; ');
    return `- [${it.id}] (${flags}) ${it.title} :: ${fv}`;
  });
  if (items.length > shown.length) {
    lines.push(`- …（共 ${items.length} 条，仅展示高保护/最近的 ${shown.length} 条）`);
  }
  return lines.join('\n');
}

function formatPageSection(page: PageDef, existing: ItemRecord[]): string {
  return [
    `## PAGE: ${page.id}（${page.title}）`,
    `- 说明：${page.description || '（无）'}`,
    `- 收录：${page.include || '（未限定）'}`,
    `- 不收录：${page.exclude || '（未限定）'}`,
    '- 字段（fields 的 key 必须是这些字段名）：',
    formatFields(page),
    '- 已有条目：',
    formatExistingItems(existing),
  ].join('\n');
}

function formatFields(page: PageDef): string {
  return page.fields.map((f) => `- ${f.name}：${f.description ?? ''}`).join('\n');
}

function templateVars(page: PageDef, existing: ItemRecord[], factPack: string, config: MemoryConfig): Record<string, string> {
  const limits = configLimits(config);
  return {
    page: page.id,
    title: page.title,
    description: page.description || '（无）',
    include: page.include || '（未限定）',
    exclude: page.exclude || '（未限定）',
    fields: formatFields(page),
    existing: formatExistingItems(existing),
    fact_pack: factPack,
    title_max: String(limits.title_max),
    field_max: String(limits.field_max),
  };
}

function ensureFactPack(rendered: string, factPack: string): string {
  if (rendered.includes(TAGS.FACT_PACK_OPEN)) return rendered;
  return `${rendered}\n\n# 事实包\n${TAGS.FACT_PACK_OPEN}\n${factPack}\n${TAGS.FACT_PACK_CLOSE}`;
}

export function buildExtractPrompt(input: {
  page: PageDef;
  existing: ItemRecord[];
  factPack: string;
  config: MemoryConfig;
}): string {
  const rendered = renderTemplate(loadPromptFile('extract.md'), templateVars(input.page, input.existing, input.factPack, input.config));
  return `${TAGS.pageLine(input.page.id)}\n${ensureFactPack(rendered, input.factPack)}`;
}

export function buildBatchExtractPrompt(input: {
  pages: PageDef[];
  existingByPage: Record<string, ItemRecord[]>;
  factPack: string;
  config: MemoryConfig;
}): string {
  const limits = configLimits(input.config);
  const pagesBlock = input.pages
    .map((p) => formatPageSection(p, input.existingByPage[p.id] ?? []))
    .join('\n\n');
  const rendered = renderTemplate(loadPromptFile('batch.md'), {
    pages_block: pagesBlock,
    fact_pack: input.factPack,
    title_max: String(limits.title_max),
    field_max: String(limits.field_max),
  });
  return `${TAGS.pagesLine(input.pages.map((p) => p.id))}\n${ensureFactPack(rendered, input.factPack)}`;
}

export function buildReconcilePrompt(input: {
  page: PageDef;
  existing: ItemRecord[];
  factPack: string;
  config: MemoryConfig;
  ops: unknown;
}): string {
  const vars = templateVars(input.page, input.existing, input.factPack, input.config);
  vars.ops = JSON.stringify(input.ops);
  return renderTemplate(loadPromptFile('reconcile.md'), vars);
}

export function extractTagged(prompt: string, open: string, close: string): string {
  const s = prompt.indexOf(open);
  if (s < 0) return '';
  const e = prompt.indexOf(close, s + open.length);
  if (e < 0) return '';
  return prompt.slice(s + open.length, e).trim();
}
