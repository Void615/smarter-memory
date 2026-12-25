import { Category, CATEGORY_META, ItemRecord } from '../types';
import { clip } from '../util';

export const TAGS = {
  FACT_PACK_OPEN: '<<<FACT_PACK>>>',
  FACT_PACK_CLOSE: '<<<END_FACT_PACK>>>',
  OPS_OPEN: '<<<OPS>>>',
  OPS_CLOSE: '<<<END_OPS>>>',
  QUERY_OPEN: '<<<QUERY>>>',
  QUERY_CLOSE: '<<<END_QUERY>>>',
  CANDIDATES_OPEN: '<<<CANDIDATES>>>',
  CANDIDATES_CLOSE: '<<<END_CANDIDATES>>>',
  categoryLine: (c: Category) => `CATEGORY: ${c}`,
};

export const TRIGGERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    paths: { type: 'array', items: { type: 'string' } },
    commands: { type: 'array', items: { type: 'string' } },
    keywords: { type: 'array', items: { type: 'string' } },
    error_fingerprints: { type: 'array', items: { type: 'string' } },
  },
};

export const DEPOSIT_OPS_SCHEMA: Record<string, unknown> = {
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
          category: { type: 'string', enum: ['nav', 'convention', 'pitfall', 'recent'] },
          item_id: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          triggers: TRIGGERS_SCHEMA,
          reason: { type: 'string' },
        },
        required: ['op'],
      },
    },
  },
};

export const JUDGE_RERANK_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['ranked'],
  additionalProperties: false,
  properties: {
    ranked: {
      type: 'array',
      items: {
        type: 'object',
        required: ['item_id', 'relevance'],
        additionalProperties: false,
        properties: {
          item_id: { type: 'string' },
          relevance: { type: 'number' },
        },
      },
    },
  },
};

export const SYSTEM_EXTRACT =
  '你是 Smarter Memory 的记忆提炼器。只输出符合 JSON Schema 的 JSON，不输出任何解释。宁缺毋滥，严格遵守分类准入与禁入边界。';
export const SYSTEM_JUDGE =
  '你是 Smarter Memory 的检索判断器。只输出符合 JSON Schema 的 JSON。根据查询判断候选记忆的相关性。';

export function formatExistingItems(items: ItemRecord[]): string {
  if (!items.length) return '（无）';
  return items
    .map((it) => {
      const flags = `${it.status === 'active' ? 'active' : 'invalidated'}${it.protection > 0 ? ` protection=${it.protection}` : ''}`;
      return `- [${it.id}] (${flags}) ${it.title} :: ${clip(it.content.replace(/\n/g, ' '), 160)}`;
    })
    .join('\n');
}

export function buildExtractPrompt(input: {
  category: Category;
  existing: ItemRecord[];
  factPack: string;
}): string {
  const meta = CATEGORY_META[input.category];
  return [
    '# 任务',
    `从以下会话事实包中，为分类「${meta.title}」提炼业务记忆操作（create/update/invalidate）。`,
    TAGS.categoryLine(input.category),
    '',
    '# 分类边界',
    `- 目标：${meta.goal}`,
    `- 准入：${meta.admit}`,
    `- 禁入：${meta.deny}`,
    '',
    '# 已有条目（同分类）',
    formatExistingItems(input.existing),
    '',
    '# 约束',
    '- update / invalidate 必须使用已有 item_id；新建不需要 item_id。',
    '- 已有条目中 protection>0 或 invalidated 的条目禁止修改或复活。',
    '- content 精炼（≤200字），不要粘贴大段源码或工具输出。',
    '- 为每条生成 triggers：paths（文件/目录前缀）、commands（命令）、keywords（中文/英文关键词）、error_fingerprints（报错指纹）。',
    '- 没有值得沉淀的内容就返回 {"operations":[]}。',
    '',
    '# 事实包',
    TAGS.FACT_PACK_OPEN,
    input.factPack,
    TAGS.FACT_PACK_CLOSE,
  ].join('\n');
}

export function buildReconcilePrompt(input: {
  category: Category;
  existing: ItemRecord[];
  factPack: string;
  ops: unknown;
}): string {
  const meta = CATEGORY_META[input.category];
  return [
    '# 任务',
    `对分类「${meta.title}」的候选操作做去重与冲突消解，与已有条目对齐后输出最终操作列表。`,
    TAGS.categoryLine(input.category),
    '',
    '# 分类边界',
    `- 准入：${meta.admit}`,
    `- 禁入：${meta.deny}`,
    '',
    '# 已有条目（同分类）',
    formatExistingItems(input.existing),
    '',
    '# 候选操作',
    TAGS.OPS_OPEN,
    JSON.stringify(input.ops),
    TAGS.OPS_CLOSE,
    '',
    '# 约束',
    '- 与已有未保护条目重复的 create 应改为 update 并复用 item_id；与已作废或受保护条目重复的应直接丢弃。',
    '- protection>0 或 invalidated 的条目禁止修改或复活。',
    '- 只保留高置信、可验证的条目。',
    '',
    '# 事实包（供核对）',
    TAGS.FACT_PACK_OPEN,
    input.factPack,
    TAGS.FACT_PACK_CLOSE,
  ].join('\n');
}

export interface JudgeCandidate {
  item_id: string;
  category: Category;
  title: string;
  content: string;
  triggers?: unknown;
}

export function buildJudgePrompt(query: string, candidates: JudgeCandidate[]): string {
  return [
    '# 任务',
    '判断候选记忆与查询的相关性，给出 0~1 的相关度并排序。',
    '',
    '# 查询',
    TAGS.QUERY_OPEN,
    query,
    TAGS.QUERY_CLOSE,
    '',
    '# 候选',
    TAGS.CANDIDATES_OPEN,
    JSON.stringify(candidates),
    TAGS.CANDIDATES_CLOSE,
    '',
    '只返回相关度 >= 0.3 的条目；都不相关返回 {"ranked":[]}。',
  ].join('\n');
}

export function extractTagged(prompt: string, open: string, close: string): string {
  const s = prompt.indexOf(open);
  if (s < 0) return '';
  const e = prompt.indexOf(close, s + open.length);
  if (e < 0) return '';
  return prompt.slice(s + open.length, e).trim();
}