import { ItemRecord, MemoryConfig, PageDef } from '../types';
import { configLimits } from '../memory-config';
import { clip } from '../util';

export const TAGS = {
  FACT_PACK_OPEN: '<<<FACT_PACK>>>',
  FACT_PACK_CLOSE: '<<<END_FACT_PACK>>>',
  OPS_OPEN: '<<<OPS>>>',
  OPS_CLOSE: '<<<END_OPS>>>',
  pageLine: (p: string) => `PAGE: ${p}`,
};

export const SYSTEM_EXTRACT =
  '你是 Smarter Memory 的记忆提炼器。只输出符合 JSON Schema 的 JSON，不输出任何解释。宁缺毋滥，严格遵守页面边界与字段定义。';

/**
 * Output schema derived from the page's configured business fields (single source of truth:
 * structure / fields / rules all come from `.smarter-memory/config.json`).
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

export const DEFAULT_EXTRACT_PROMPT = [
  '# 任务',
  '从以下会话事实包中，为页面「{{title}}」（{{page}}）提炼第一级 memory 操作（create / update / invalidate）。',
  '',
  '# 页面说明',
  '{{description}}',
  '',
  '# 收录',
  '{{include}}',
  '',
  '# 不收录',
  '{{exclude}}',
  '',
  '# 字段（fields 的 key 必须是这些字段名）',
  '{{fields}}',
  '',
  '# 已有条目（同一页）',
  '{{existing}}',
  '',
  '# 约束',
  '- update / invalidate 必须使用已有 item_id；新建不需要 item_id。',
  '- 已有条目中 protection>0 或 invalidated 的条目禁止修改或复活。',
  '- title ≤ {{title_max}} 字，每个字段 ≤ {{field_max}} 字；不要粘贴大段源码或工具输出。',
  '- 没有值得沉淀的内容就返回 {"operations":[]}。',
  '',
  '# 事实包',
  TAGS.FACT_PACK_OPEN,
  '{{fact_pack}}',
  TAGS.FACT_PACK_CLOSE,
].join('\n');

export const DEFAULT_RECONCILE_PROMPT = [
  '# 任务',
  '对页面「{{title}}」（{{page}}）的候选操作做去重与冲突消解，与已有条目对齐后输出最终操作列表。',
  '',
  '# 页面说明',
  '{{description}}',
  '',
  '# 字段（fields 的 key 必须是这些字段名）',
  '{{fields}}',
  '',
  '# 已有条目（同一页）',
  '{{existing}}',
  '',
  '# 候选操作',
  TAGS.OPS_OPEN,
  '{{ops}}',
  TAGS.OPS_CLOSE,
  '',
  '# 约束',
  '- 与已有未保护条目重复的 create 应改为 update 并复用 item_id；与已作废或受保护条目重复的应直接丢弃。',
  '- protection>0 或 invalidated 的条目禁止修改或复活。',
  '- 只保留高置信、可验证的条目。',
  '',
  '# 事实包（供核对）',
  TAGS.FACT_PACK_OPEN,
  '{{fact_pack}}',
  TAGS.FACT_PACK_CLOSE,
].join('\n');

export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => (key in vars ? vars[key] : ''));
}

export function formatExistingItems(items: ItemRecord[]): string {
  if (!items.length) return '（无）';
  return items
    .map((it) => {
      const flags = `${it.status === 'active' ? 'active' : 'invalidated'}${it.protection > 0 ? ` protection=${it.protection}` : ''}`;
      const fv = Object.entries(it.fields)
        .map(([k, v]) => `${k}=${clip(v.replace(/\n/g, ' '), 80)}`)
        .join('; ');
      return `- [${it.id}] (${flags}) ${it.title} :: ${fv}`;
    })
    .join('\n');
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

export function buildExtractPrompt(input: {
  page: PageDef;
  existing: ItemRecord[];
  factPack: string;
  config: MemoryConfig;
}): string {
  const tpl = input.page.prompt || input.config.prompts?.extract || DEFAULT_EXTRACT_PROMPT;
  const rendered = renderTemplate(tpl, templateVars(input.page, input.existing, input.factPack, input.config));
  const withPack = rendered.includes(TAGS.FACT_PACK_OPEN)
    ? rendered
    : `${rendered}\n\n# 事实包\n${TAGS.FACT_PACK_OPEN}\n${input.factPack}\n${TAGS.FACT_PACK_CLOSE}`;
  // Machine-readable page id header (used by runners to route per-page extraction).
  return `${TAGS.pageLine(input.page.id)}\n${withPack}`;
}

export function buildReconcilePrompt(input: {
  page: PageDef;
  existing: ItemRecord[];
  factPack: string;
  config: MemoryConfig;
  ops: unknown;
}): string {
  const tpl = input.config.prompts?.reconcile || DEFAULT_RECONCILE_PROMPT;
  const vars = templateVars(input.page, input.existing, input.factPack, input.config);
  vars.ops = JSON.stringify(input.ops);
  return renderTemplate(tpl, vars);
}

export function extractTagged(prompt: string, open: string, close: string): string {
  const s = prompt.indexOf(open);
  if (s < 0) return '';
  const e = prompt.indexOf(close, s + open.length);
  if (e < 0) return '';
  return prompt.slice(s + open.length, e).trim();
}
