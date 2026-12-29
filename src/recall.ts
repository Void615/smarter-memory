import { configLimits, findPage, pageFieldNames } from './memory-config';
import { Store } from './store/store';
import {
  ItemRecord,
  MemoryConfig,
  PageCatalogEntry,
  SearchHit,
  SearchResult,
} from './types';
import { clip, normalizeTitle, nowMs, tokenize } from './util';

export class RecallError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * 召回第一步：页目录。让 agent 先知道「有哪些页、每页做什么、有哪些字段、各多少条」。
 * 纯配置 + 计数，0-LLM。
 */
export function listPageCatalog(store: Store, config: MemoryConfig, projectKey: string): PageCatalogEntry[] {
  const counts = store.pageCounts(projectKey);
  return config.pages.map((p) => ({
    page: p.id,
    title: p.title,
    description: p.description,
    fields: pageFieldNames(p),
    count: counts[p.id]?.active ?? 0,
  }));
}

function protectionBoost(protection: number): number {
  if (protection >= 2) return 1.0;
  if (protection === 1) return 0.5;
  return 0;
}

function scoreItem(item: ItemRecord, tokens: string[], rawQuery: string): number {
  const title = item.title.toLowerCase();
  const values = Object.values(item.fields).map((v) => v.toLowerCase());
  let score = 0;
  const q = rawQuery.trim().toLowerCase();
  if (q && title.includes(q)) score += 6;
  if (q && values.some((v) => v.includes(q))) score += 4;
  for (const t of tokens) {
    if (title.includes(t)) score += 3;
    else if (values.some((v) => v.includes(t))) score += 1.5;
  }
  if (score > 0) score += protectionBoost(item.protection);
  return Math.round(score * 100) / 100;
}

/**
 * 召回第二步：页内检索（0-LLM 词法打分）。只搜 active 条目；命中即 markItemUsed。
 * query 为空/省略时列出页内条目，按权威度（protection DESC）→ updated_at DESC → id ASC 排序。
 */
export function searchPage(
  store: Store,
  config: MemoryConfig,
  projectKey: string,
  pageId: string,
  query?: string,
  limit?: number,
): SearchResult {
  const started = nowMs();
  const page = findPage(config, pageId);
  if (!page) {
    throw new RecallError('unknown_page', `未知页面 "${pageId}"，可用页面：${config.pages.map((p) => p.id).join(', ')}`);
  }
  const active = store.listItems(projectKey, { page: pageId, includeInvalidated: false });
  const q = (query ?? '').trim();
  const tokens = tokenize(q);
  const max = Math.max(1, Math.min(limit ?? 5, 50));

  let scored: Array<{ item: ItemRecord; score: number }>;
  if (!tokens.length) {
    scored = active.map((item) => ({ item, score: 0 }));
    scored.sort(
      (a, b) =>
        b.item.protection - a.item.protection ||
        b.item.updated_at - a.item.updated_at ||
        a.item.id.localeCompare(b.item.id),
    );
  } else {
    scored = active
      .map((item) => ({ item, score: scoreItem(item, tokens, q) }))
      .filter((s) => s.score > 0);
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.item.protection - a.item.protection ||
        b.item.updated_at - a.item.updated_at ||
        a.item.id.localeCompare(b.item.id),
    );
  }
  const picked = scored.slice(0, max);

  for (const p of picked) store.markItemUsed(p.item.id);

  const items: SearchHit[] = picked.map(({ item, score }) => ({
    id: item.id,
    page: item.page,
    title: item.title,
    fields: item.fields,
    score,
    updated_at: item.updated_at,
  }));
  const latency = Math.max(1, nowMs() - started);
  store.addMetric('search', {
    project_key: projectKey,
    latency_ms: latency,
    detail: { page: pageId, query: clip(q, 120), candidate_count: active.length, result_count: items.length },
  });
  return {
    project_key: projectKey,
    page: pageId,
    query: q,
    candidate_count: active.length,
    result_count: items.length,
    latency_ms: latency,
    items,
  };
}

export interface AddInput {
  page: string;
  title?: string;
  fields?: Record<string, string>;
  reason?: string;
}

/**
 * 主动写入（仅新增受保护条目，不覆盖、不复活、不删除）：
 *  - page 必须是当前配置声明的页；title 截断到 limits.title_max 且不能为空
 *  - fields 至少一个键，key 必须属于该页声明的业务字段，长度受 config limits 约束
 *  - 同页同名（归一化后，含已作废）已有条目返回 conflict 并附已有 ID，交由查询或编辑流程处理
 *  - 新条目固定 protection=1、source=agent，并记录 create 修订
 */
export function addItem(
  store: Store,
  config: MemoryConfig,
  projectKey: string,
  input: AddInput,
): ItemRecord {
  const pageId = typeof input.page === 'string' ? input.page.trim() : '';
  const page = findPage(config, pageId);
  if (!page) {
    throw new RecallError('unknown_page', `未知页面 "${pageId}"，可用页面：${config.pages.map((p) => p.id).join(', ')}`);
  }
  const limits = configLimits(config);
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, limits.title_max) : '';
  if (!title) throw new RecallError('empty_title', 'title 不能为空');

  const rawFields = input.fields && typeof input.fields === 'object' && !Array.isArray(input.fields) ? input.fields : undefined;
  if (!rawFields) throw new RecallError('bad_field', 'fields 必须是对象');
  const allowed = new Set(pageFieldNames(page));
  const entries = Object.entries(rawFields);
  if (entries.length === 0) throw new RecallError('empty_fields', 'fields 至少需要一个业务字段');
  const fields: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!allowed.has(k)) {
      throw new RecallError('unknown_field', `页面 ${pageId} 不存在字段 "${k}"，可用字段：${[...allowed].join(', ')}`);
    }
    if (typeof v !== 'string') throw new RecallError('bad_field', `字段 "${k}" 的值必须是字符串`);
    fields[k] = v.trim().slice(0, limits.field_max);
  }

  const norm = normalizeTitle(title);
  const existing = store
    .listItems(projectKey, { page: pageId, includeInvalidated: true })
    .find((it) => normalizeTitle(it.title) === norm);
  if (existing) {
    throw new RecallError(
      'conflict',
      `conflict: 页面 ${pageId} 已存在同名条目 ${existing.id}（${existing.status}），请查询或用 memory_edit 编辑已有条目`,
    );
  }

  const item = store.createItem({
    project_key: projectKey,
    page: pageId,
    title,
    fields,
    protection: 1,
    source: 'agent',
    reason: input.reason,
    session_id: null,
    action: 'create',
  });
  store.addMetric('mutation', {
    project_key: projectKey,
    detail: { item_id: item.id, actor: 'agent', action: 'add' },
  });
  return item;
}

export interface EditInput {
  title?: string;
  fields?: Record<string, string>;
  reason?: string;
}

/**
 * 反馈工具（只编辑，不新增、不直删、不复活）：
 *  - 只能编辑 active 条目；invalidated 条目拒绝编辑
 *  - fields 的 key 必须属于该页声明的业务字段，长度受 config limits 约束
 *  - 编辑后 protection 提升（agent=1 / human=2），后续生成不得覆盖
 */
export function editItem(
  store: Store,
  config: MemoryConfig,
  projectKey: string,
  itemId: string,
  input: EditInput,
  actor: 'agent' | 'human',
): ItemRecord {
  const item = store.getItem(itemId);
  if (!item || item.project_key !== projectKey) {
    throw new RecallError('not_found', `条目不存在：${itemId}`);
  }
  if (item.status === 'invalidated') {
    throw new RecallError('invalidated', `条目已作废，不能编辑：${itemId}`);
  }
  const page = findPage(config, item.page);
  const limits = configLimits(config);
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, limits.title_max) : undefined;
  const rawFields = input.fields && typeof input.fields === 'object' ? input.fields : undefined;
  if (!title && (!rawFields || Object.keys(rawFields).length === 0)) {
    throw new RecallError('empty_edit', '至少提供 title 或 fields 之一');
  }
  let nextFields: Record<string, string> | undefined;
  if (rawFields) {
    const allowed = new Set(page ? pageFieldNames(page) : Object.keys(item.fields));
    nextFields = { ...item.fields };
    for (const [k, v] of Object.entries(rawFields)) {
      if (!allowed.has(k)) {
        throw new RecallError('unknown_field', `页面 ${item.page} 不存在字段 "${k}"，可用字段：${[...allowed].join(', ')}`);
      }
      if (typeof v !== 'string') throw new RecallError('bad_field', `字段 "${k}" 的值必须是字符串`);
      nextFields[k] = v.trim().slice(0, limits.field_max);
    }
  }
  const updated = store.updateItem(item.id, {
    title: title || undefined,
    fields: nextFields,
    protection: actor === 'human' ? 2 : 1,
    source: actor,
    action: `${actor}_edit`,
    reason: input.reason ?? null,
    session_id: null,
  });
  store.addMetric('mutation', { project_key: projectKey, detail: { item_id: item.id, actor, action: 'edit' } });
  return updated!;
}
