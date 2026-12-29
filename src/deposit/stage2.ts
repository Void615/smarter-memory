import { AppConfig } from '../config';
import { cleanPageFields, configLimits } from '../memory-config';
import { Store } from '../store/store';
import { ItemRecord, MemoryConfig, PageDef, PageTrace } from '../types';
import { clip, estimateTokens, normalizeTitle, tokenize } from '../util';
import {
  buildBatchExtractPrompt,
  buildBatchOpsSchema,
  buildExtractPrompt,
  buildOpsSchema,
  buildReconcilePrompt,
  SYSTEM_EXTRACT,
} from '../llm/prompts';
import { isUsageUnknown, LLMRequest, LLMResult, LLMRunner } from '../llm/runner';

export interface DepositOp {
  op: 'create' | 'update' | 'invalidate';
  item_id?: string;
  title?: string;
  fields?: Record<string, string>;
  reason?: string;
}

export interface ApplyStats {
  created: number;
  updated: number;
  invalidated: number;
  skipped: number;
  guards: string[];
}

export interface LLMCallRecord {
  purpose: string;
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  channel: string;
  model?: string;
}

export interface DepositCtx {
  store: Store;
  cfg: AppConfig;
  runner: LLMRunner;
  projectKey: string;
  source: 'bootstrap' | 'deposit';
  /** Source-qualified keys of all sessions in this batch (batch provenance). */
  sessionKeys: string[];
  /** Single precise host session ID; null when the batch spans multiple sessions. */
  sessionId: string | null;
  llmLog: LLMCallRecord[];
  config: MemoryConfig;
}

function recordLLMMetric(store: Store, projectKey: string | null, req: LLMRequest, res: LLMResult): void {
  store.addMetric('llm_call', {
    project_key: projectKey,
    tokens_in: res.usage.input_tokens ?? 0,
    tokens_out: res.usage.output_tokens ?? 0,
    latency_ms: res.duration_ms,
    detail: {
      purpose: req.purpose,
      channel: res.channel,
      model: res.model ?? null,
      ...(isUsageUnknown(res.usage) ? { usage_unknown: true } : {}),
      ...(res.usage.cache_read_tokens !== undefined ? { cache_read_tokens: res.usage.cache_read_tokens } : {}),
      ...(res.usage.thinking_tokens !== undefined ? { thinking_tokens: res.usage.thinking_tokens } : {}),
    },
  });
}

async function invokeLLM(
  runner: LLMRunner,
  req: LLMRequest,
  meter?: ExtractCallMeter,
): Promise<LLMResult> {
  const res = await runner.run(req);
  if (meter) recordLLMMetric(meter.store, meter.projectKey, req, res);
  return res;
}

/** Call the runner and record precise token/latency metering into the metrics table. */
export async function callLLM(
  store: Store,
  runner: LLMRunner,
  projectKey: string | null,
  req: Parameters<LLMRunner['run']>[0],
): Promise<{ json: unknown; tokens_in: number; tokens_out: number; latency_ms: number; channel: string }> {
  const res = await invokeLLM(runner, req, { store, projectKey });
  return {
    json: res.json,
    tokens_in: res.usage.input_tokens ?? 0,
    tokens_out: res.usage.output_tokens ?? 0,
    latency_ms: res.duration_ms,
    channel: res.channel,
  };
}

/** Optional metrics sink; trial omits it so no project storage is touched. */
export interface ExtractCallMeter {
  store: Store;
  projectKey: string | null;
}

export interface ExtractCallResult {
  ops: DepositOp[];
  /** Provider-reported usage; null means unknown (never coerced to zero). */
  tokens_in: number | null;
  tokens_out: number | null;
  usage_unknown: boolean;
  latency_ms: number;
  channel: string;
  model?: string;
  prompt: string;
}

export interface ExtractBatchCallResult {
  opsByPage: Record<string, DepositOp[]>;
  tokens_in: number | null;
  tokens_out: number | null;
  usage_unknown: boolean;
  latency_ms: number;
  channel: string;
  model?: string;
  prompt: string;
}

/**
 * Single-page extraction shared by formal generation and trial: builds the same prompt/schema and
 * validates operations, without reconcile or apply. Callers decide whether metrics are recorded.
 */
export async function extractPageOps(
  runner: LLMRunner,
  config: MemoryConfig,
  page: PageDef,
  existing: ItemRecord[],
  factPack: string,
  meter?: ExtractCallMeter,
): Promise<ExtractCallResult> {
  const limits = configLimits(config);
  const schema = buildOpsSchema(page);
  const prompt = buildExtractPrompt({ page, existing, factPack, config });
  const res = await invokeLLM(
    runner,
    {
      purpose: 'deposit_extract',
      system: SYSTEM_EXTRACT,
      prompt,
      outputSchema: schema,
      context: {
        kind: 'l1_extract',
        page,
        existing,
        factPack,
        limits,
      },
    },
    meter,
  );
  return {
    ops: validateOps(res.json, page, limits),
    tokens_in: res.usage.input_tokens,
    tokens_out: res.usage.output_tokens,
    usage_unknown: isUsageUnknown(res.usage),
    latency_ms: res.duration_ms,
    channel: res.channel,
    model: res.model,
    prompt,
  };
}

/**
 * Batched extraction shared by formal generation and trial: one model call across multiple
 * signaled pages. Token usage is partitioned later by callers that build per-page traces.
 */
export async function extractBatchPageOps(
  runner: LLMRunner,
  config: MemoryConfig,
  pages: PageDef[],
  existingByPage: Record<string, ItemRecord[]>,
  factPack: string,
  meter?: ExtractCallMeter,
): Promise<ExtractBatchCallResult> {
  const limits = configLimits(config);
  const schema = buildBatchOpsSchema(pages);
  const prompt = buildBatchExtractPrompt({ pages, existingByPage, factPack, config });
  const res = await invokeLLM(
    runner,
    {
      purpose: 'deposit_extract',
      system: SYSTEM_EXTRACT,
      prompt,
      outputSchema: schema,
      context: {
        kind: 'l1_batch_extract',
        pages: pages.map((page) => ({ page, existing: existingByPage[page.id] ?? [] })),
        factPack,
        limits,
      },
    },
    meter,
  );
  return {
    opsByPage: validateOpsByPage(res.json, pages, limits),
    tokens_in: res.usage.input_tokens,
    tokens_out: res.usage.output_tokens,
    usage_unknown: isUsageUnknown(res.usage),
    latency_ms: res.duration_ms,
    channel: res.channel,
    model: res.model,
    prompt,
  };
}

/** Schema-level validation: drop malformed ops and unknown fields instead of trusting LLM output blindly. */
export function validateOps(raw: unknown, page: PageDef, limits: { title_max: number; field_max: number }): DepositOp[] {
  const list = (raw as any)?.operations;
  if (!Array.isArray(list)) return [];
  const out: DepositOp[] = [];
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const op = (o as any).op;
    if (op !== 'create' && op !== 'update' && op !== 'invalidate') continue;
    const title = typeof (o as any).title === 'string' && (o as any).title.trim() ? (o as any).title.trim().slice(0, limits.title_max) : undefined;
    const fields = cleanPageFields(page, (o as any).fields, limits);
    const item_id = typeof (o as any).item_id === 'string' ? (o as any).item_id.trim() : undefined;
    if (op === 'create' && (!title || Object.keys(fields).length === 0)) continue;
    if (op === 'update' && (!item_id || (!title && Object.keys(fields).length === 0))) continue;
    if (op === 'invalidate' && !item_id) continue;
    out.push({
      op,
      item_id,
      title,
      fields: Object.keys(fields).length ? fields : undefined,
      reason: typeof (o as any).reason === 'string' ? (o as any).reason.slice(0, 200) : undefined,
    });
  }
  return out;
}

function tokenCoverage(needle: string, haystack: string): number {
  const a = tokenize(needle);
  if (!a.length) return 0;
  const b = new Set(tokenize(haystack));
  let hits = 0;
  for (const tok of a) {
    if (b.has(tok)) hits++;
  }
  return hits / a.length;
}

export function mergeFields(
  target: Record<string, string>,
  incoming: Record<string, string> | undefined,
  fieldMax: number,
  mode: 'update' | 'merge' = 'merge',
): Record<string, string> {
  if (!incoming) return target;
  const out: Record<string, string> = { ...target };
  for (const [k, raw] of Object.entries(incoming)) {
    const v = raw?.trim();
    if (!v) continue;
    const prev = out[k];
    if (!prev) {
      out[k] = clip(v, fieldMax);
      continue;
    }
    if (mode === 'update') {
      out[k] = clip(v, fieldMax);
      continue;
    }
    const normPrev = normalizeTitle(prev);
    const normV = normalizeTitle(v);
    if (prev.includes(v) || (normV && normPrev.includes(normV))) continue;
    if (v.includes(prev) || (normPrev && normV.includes(normPrev))) {
      out[k] = clip(v, fieldMax);
      continue;
    }
    // Skip near-duplicate merges instead of stacking paraphrased paragraphs with newlines.
    if (tokenCoverage(v, prev) >= 0.8) {
      if (tokenCoverage(prev, v) >= 0.8 && v.length > prev.length) {
        out[k] = clip(v, fieldMax);
      }
      continue;
    }
    if (prev.length + 1 + v.length > fieldMax) continue;
    out[k] = `${prev}\n${v}`;
  }
  return out;
}

/**
 * Apply deposit operations with deterministic anti-rollback guards:
 *  - protected (agent-edited / human-edited) items can never be overwritten or invalidated by deposit
 *  - invalidated items can never be resurrected by a re-deposit of old sessions
 *  - a `create` colliding with an active, unprotected title degrades into a merge
 */
export function applyOps(
  store: Store,
  projectKey: string,
  page: PageDef,
  ops: DepositOp[],
  opts: { source: string; sessionKeys: string[]; sessionId?: string | null; reason?: string; field_max: number },
): ApplyStats {
  const stats: ApplyStats = { created: 0, updated: 0, invalidated: 0, skipped: 0, guards: [] };
  const sessionId = opts.sessionId ?? null;
  const sessionKeys = opts.sessionKeys;

  for (const op of ops) {
    if (op.op === 'create') {
      const title = (op.title ?? '').trim();
      const fields = op.fields ?? {};
      if (!title || Object.keys(fields).length === 0) {
        stats.skipped++;
        continue;
      }
      const all = store.listItems(projectKey, { page: page.id, includeInvalidated: true });
      const norm = normalizeTitle(title);
      const sameTitle = all.filter((it) => normalizeTitle(it.title) === norm);

      const invalidatedMatch = sameTitle.find((it) => it.status === 'invalidated');
      if (invalidatedMatch) {
        stats.skipped++;
        stats.guards.push(`blocked_resurrect:${invalidatedMatch.id}`);
        continue;
      }
      const protectedMatch = sameTitle.find((it) => it.status === 'active' && it.protection > 0);
      if (protectedMatch) {
        stats.skipped++;
        stats.guards.push(`blocked_protected:${protectedMatch.id}`);
        continue;
      }
      const activeMatch = sameTitle.find((it) => it.status === 'active');
      if (activeMatch) {
        store.updateItem(activeMatch.id, {
          title: activeMatch.title,
          fields: mergeFields(activeMatch.fields, fields, opts.field_max, 'merge'),
          protection: 0,
          source: opts.source,
          action: 'merge',
          reason: op.reason ?? 'duplicate title merge',
          session_id: sessionId,
          session_keys: sessionKeys,
        });
        stats.updated++;
        continue;
      }
      store.createItem({
        project_key: projectKey,
        page: page.id,
        title,
        fields,
        protection: 0,
        source: opts.source,
        reason: op.reason ?? opts.reason,
        session_id: sessionId,
        session_keys: sessionKeys,
      });
      stats.created++;
      continue;
    }

    if (op.op === 'update') {
      const target = op.item_id ? store.getItem(op.item_id) : null;
      if (!target || target.project_key !== projectKey || target.page !== page.id) {
        stats.skipped++;
        stats.guards.push(`missing_item:${op.item_id ?? 'none'}`);
        continue;
      }
      if (target.protection > 0) {
        stats.skipped++;
        stats.guards.push(`blocked_protected:${target.id}`);
        continue;
      }
      if (target.status === 'invalidated') {
        stats.skipped++;
        stats.guards.push(`blocked_resurrect:${target.id}`);
        continue;
      }
      store.updateItem(target.id, {
        title: op.title || target.title,
        fields: mergeFields(target.fields, op.fields, opts.field_max, 'update'),
        protection: 0,
        source: opts.source,
        action: 'update',
        reason: op.reason ?? opts.reason,
        session_id: sessionId,
        session_keys: sessionKeys,
      });
      stats.updated++;
      continue;
    }

    if (op.op === 'invalidate') {
      const target = op.item_id ? store.getItem(op.item_id) : null;
      if (!target || target.project_key !== projectKey || target.page !== page.id) {
        stats.skipped++;
        stats.guards.push(`missing_item:${op.item_id ?? 'none'}`);
        continue;
      }
      if (target.protection > 0) {
        stats.skipped++;
        stats.guards.push(`blocked_protected:${target.id}`);
        continue;
      }
      if (target.status === 'invalidated') {
        stats.skipped++;
        continue;
      }
      store.updateItem(target.id, {
        status: 'invalidated',
        protection: 0,
        source: opts.source,
        action: 'invalidate',
        reason: op.reason ?? opts.reason ?? 'invalidated by deposit',
        session_id: sessionId,
        session_keys: sessionKeys,
      });
      stats.invalidated++;
    }
  }
  return stats;
}

function needsReconcile(ops: DepositOp[], existing: ItemRecord[]): boolean {
  if (ops.length === 0) return false;
  if (ops.some((o) => o.op !== 'create')) return true;
  const titles = ops.map((o) => normalizeTitle(o.title ?? ''));
  if (new Set(titles).size !== titles.length) return true;
  const existingActive = new Map(
    existing.filter((e) => e.status === 'active').map((e) => [normalizeTitle(e.title), e]),
  );
  return titles.some((t) => existingActive.has(t));
}

function summarizeTraceTokens(trace: PageTrace): void {
  trace.tokens_in = trace.nodes.reduce((s, n) => s + (n.tokens_in ?? 0), 0);
  trace.tokens_out = trace.nodes.reduce((s, n) => s + (n.tokens_out ?? 0), 0);
}

async function finishPageDag(
  ctx: DepositCtx,
  page: PageDef,
  existing: ItemRecord[],
  ops1: DepositOp[],
  factPack: string,
  trace: PageTrace,
): Promise<PageTrace> {
  const limits = configLimits(ctx.config);
  const schema = buildOpsSchema(page);
  let ops = ops1;

  // Node 2: reconcile (conditional)
  if (needsReconcile(ops1, existing)) {
    const recPrompt = buildReconcilePrompt({
      page,
      existing,
      factPack,
      config: ctx.config,
      ops: { operations: ops1 },
    });
    const recRes = await callLLM(ctx.store, ctx.runner, ctx.projectKey, {
      purpose: 'deposit_reconcile',
      system: SYSTEM_EXTRACT,
      prompt: recPrompt,
      outputSchema: schema,
      context: {
        kind: 'l1_reconcile',
        page,
        existing,
        factPack,
        ops: { operations: ops1 },
        limits,
      },
    });
    const ops2 = validateOps(recRes.json, page, limits);
    ops = ops2;
    trace.nodes.push({
      name: 'reconcile',
      tokens_in: recRes.tokens_in || estimateTokens(recPrompt),
      tokens_out: recRes.tokens_out,
      latency_ms: recRes.latency_ms,
      op_count: ops2.length,
    });
    ctx.llmLog.push({
      purpose: 'deposit_reconcile',
      tokens_in: recRes.tokens_in,
      tokens_out: recRes.tokens_out,
      latency_ms: recRes.latency_ms,
      channel: recRes.channel,
    });
  } else {
    trace.nodes.push({ name: 'reconcile', skipped: true, skip_reason: 'no conflict or duplicate' });
  }

  // Node 3: deterministic apply with anti-rollback guards
  const applied = applyOps(ctx.store, ctx.projectKey, page, ops, {
    source: ctx.source,
    sessionKeys: ctx.sessionKeys,
    sessionId: ctx.sessionId,
    field_max: limits.field_max,
  });
  trace.applied = {
    created: applied.created,
    updated: applied.updated,
    invalidated: applied.invalidated,
    skipped: applied.skipped,
  };
  trace.guards = applied.guards;
  trace.nodes.push({ name: 'apply', op_count: ops.length });
  summarizeTraceTokens(trace);
  return trace;
}

/** Validate batch operations grouped by target page id. */
export function validateOpsByPage(
  raw: unknown,
  pages: PageDef[],
  limits: { title_max: number; field_max: number },
): Record<string, DepositOp[]> {
  const out: Record<string, DepositOp[]> = {};
  const pageMap = new Map<string, PageDef>();
  const grouped = new Map<string, unknown[]>();
  for (const p of pages) {
    out[p.id] = [];
    pageMap.set(p.id, p);
    grouped.set(p.id, []);
  }
  const list = (raw as any)?.operations;
  if (!Array.isArray(list)) return out;
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const pid = typeof (o as any).page === 'string' ? (o as any).page.trim() : '';
    if (!pageMap.has(pid)) continue;
    grouped.get(pid)!.push(o);
  }
  for (const p of pages) {
    const ops = grouped.get(p.id)!;
    if (ops.length) out[p.id] = validateOps({ operations: ops }, p, limits);
  }
  return out;
}

function splitExact(total: number, parts: number, index: number): number {
  const base = Math.floor(total / parts);
  return base + (index < total % parts ? 1 : 0);
}

/**
 * Stage 2 — per-page local DAG driven by `.smemory/config.yaml`:
 *   extract (LLM) -> [reconcile (LLM) only when needed] -> applyOps (deterministic guards)
 * Output schema, field validation and prompts are all derived from the page definition.
 */
export async function runPageDag(
  ctx: DepositCtx,
  page: PageDef,
  factPack: string,
  evidenceCount: number,
): Promise<PageTrace> {
  const trace: PageTrace = {
    page: page.id,
    signal_active: true,
    evidence_count: evidenceCount,
    nodes: [],
    applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 },
    guards: [],
    tokens_in: 0,
    tokens_out: 0,
  };
  const existing = ctx.store.listItems(ctx.projectKey, { page: page.id, includeInvalidated: true });

  // Node 1: extract (shared with trial; only formal generation records metrics)
  const extractRes = await extractPageOps(ctx.runner, ctx.config, page, existing, factPack, {
    store: ctx.store,
    projectKey: ctx.projectKey,
  });
  const ops1 = extractRes.ops;
  const tokensIn = extractRes.tokens_in ?? 0;
  const tokensOut = extractRes.tokens_out ?? 0;
  trace.nodes.push({
    name: 'extract',
    tokens_in: tokensIn || estimateTokens(extractRes.prompt),
    tokens_out: tokensOut,
    latency_ms: extractRes.latency_ms,
    op_count: ops1.length,
  });
  ctx.llmLog.push({
    purpose: 'deposit_extract',
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: extractRes.latency_ms,
    channel: extractRes.channel,
  });

  return finishPageDag(ctx, page, existing, ops1, factPack, trace);
}

/**
 * Stage 2 (batched extract) — merge extract across multiple default-prompt signaled pages into
 * 1 LLM call, then dispatch each page to conditional reconcile + deterministic applyOps.
 * Token usage from the single extract call is partitioned exactly across participating PageTraces
 * so totals sum cleanly without double counting.
 */
export async function runBatchPageDags(
  ctx: DepositCtx,
  items: Array<{ page: PageDef; evidenceCount: number }>,
  factPack: string,
): Promise<PageTrace[]> {
  if (items.length === 0) return [];
  if (items.length === 1) {
    return [await runPageDag(ctx, items[0].page, factPack, items[0].evidenceCount)];
  }
  const pages = items.map((it) => it.page);
  const existingByPage: Record<string, ItemRecord[]> = {};
  for (const page of pages) {
    existingByPage[page.id] = ctx.store.listItems(ctx.projectKey, { page: page.id, includeInvalidated: true });
  }

  const extractRes = await extractBatchPageOps(
    ctx.runner,
    ctx.config,
    pages,
    existingByPage,
    factPack,
    { store: ctx.store, projectKey: ctx.projectKey },
  );
  const totalIn = (extractRes.tokens_in ?? 0) || estimateTokens(extractRes.prompt);
  const totalOut = extractRes.tokens_out ?? 0;
  ctx.llmLog.push({
    purpose: 'deposit_extract',
    tokens_in: extractRes.tokens_in ?? 0,
    tokens_out: extractRes.tokens_out ?? 0,
    latency_ms: extractRes.latency_ms,
    channel: extractRes.channel,
  });

  const traces: PageTrace[] = [];
  for (let i = 0; i < items.length; i++) {
    const { page, evidenceCount } = items[i];
    const ops1 = extractRes.opsByPage[page.id] ?? [];
    const trace: PageTrace = {
      page: page.id,
      signal_active: true,
      evidence_count: evidenceCount,
      nodes: [
        {
          name: 'extract',
          tokens_in: splitExact(totalIn, items.length, i),
          tokens_out: splitExact(totalOut, items.length, i),
          latency_ms: extractRes.latency_ms,
          op_count: ops1.length,
        },
      ],
      applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 },
      guards: [],
      tokens_in: 0,
      tokens_out: 0,
    };
    try {
      traces.push(await finishPageDag(ctx, page, existingByPage[page.id], ops1, factPack, trace));
    } catch (err: any) {
      trace.error = String(err?.message ?? err).slice(0, 200);
      trace.nodes.push({ name: 'reconcile', skipped: true, skip_reason: `error: ${trace.error}` });
      summarizeTraceTokens(trace);
      traces.push(trace);
    }
  }
  return traces;
}
