import { AppConfig } from '../config';
import { cleanPageFields, configLimits } from '../memory-config';
import { Store } from '../store/store';
import { ItemRecord, MemoryConfig, PageDef, PageTrace } from '../types';
import { clip, estimateTokens, normalizeTitle } from '../util';
import {
  buildExtractPrompt,
  buildOpsSchema,
  buildReconcilePrompt,
  SYSTEM_EXTRACT,
} from '../llm/prompts';
import { LLMRunner } from '../llm/runner';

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
  sessionIds: string[];
  llmLog: LLMCallRecord[];
  config: MemoryConfig;
}

/** Call the runner and record precise token/latency metering into the metrics table. */
export async function callLLM(
  store: Store,
  runner: LLMRunner,
  projectKey: string | null,
  req: Parameters<LLMRunner['run']>[0],
): Promise<{ json: unknown; tokens_in: number; tokens_out: number; latency_ms: number; channel: string }> {
  const res = await runner.run(req);
  store.addMetric('llm_call', {
    project_key: projectKey,
    tokens_in: res.usage.input_tokens,
    tokens_out: res.usage.output_tokens,
    latency_ms: res.duration_ms,
    detail: { purpose: req.purpose, channel: res.channel, model: res.model ?? null },
  });
  return {
    json: res.json,
    tokens_in: res.usage.input_tokens,
    tokens_out: res.usage.output_tokens,
    latency_ms: res.duration_ms,
    channel: res.channel,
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

function mergeFields(target: Record<string, string>, incoming: Record<string, string> | undefined, fieldMax: number): Record<string, string> {
  if (!incoming) return target;
  const out: Record<string, string> = { ...target };
  for (const [k, v] of Object.entries(incoming)) {
    if (!v) continue;
    const prev = out[k];
    if (!prev) out[k] = v;
    else if (prev.includes(v)) continue;
    else out[k] = clip(`${prev}\n${v}`, fieldMax);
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
  opts: { source: string; sessionIds: string[]; reason?: string; field_max: number },
): ApplyStats {
  const stats: ApplyStats = { created: 0, updated: 0, invalidated: 0, skipped: 0, guards: [] };
  const sessionId = opts.sessionIds[0] ?? null;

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
          fields: mergeFields(activeMatch.fields, fields, opts.field_max),
          protection: 0,
          source: opts.source,
          action: 'merge',
          reason: op.reason ?? 'duplicate title merge',
          session_id: sessionId,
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
        fields: mergeFields(target.fields, op.fields, opts.field_max),
        protection: 0,
        source: opts.source,
        action: 'update',
        reason: op.reason ?? opts.reason,
        session_id: sessionId,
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

/**
 * Stage 2 — per-page local DAG driven by `.smarter-memory/config.json`:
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
  const limits = configLimits(ctx.config);
  const schema = buildOpsSchema(page);
  const existing = ctx.store.listItems(ctx.projectKey, { page: page.id, includeInvalidated: true });

  // Node 1: extract
  const extractPrompt = buildExtractPrompt({ page, existing, factPack, config: ctx.config });
  const extractRes = await callLLM(ctx.store, ctx.runner, ctx.projectKey, {
    purpose: 'deposit_extract',
    system: SYSTEM_EXTRACT,
    prompt: extractPrompt,
    outputSchema: schema,
  });
  const ops1 = validateOps(extractRes.json, page, limits);
  trace.nodes.push({
    name: 'extract',
    tokens_in: extractRes.tokens_in || estimateTokens(extractPrompt),
    tokens_out: extractRes.tokens_out,
    latency_ms: extractRes.latency_ms,
    op_count: ops1.length,
  });
  ctx.llmLog.push({
    purpose: 'deposit_extract',
    tokens_in: extractRes.tokens_in,
    tokens_out: extractRes.tokens_out,
    latency_ms: extractRes.latency_ms,
    channel: extractRes.channel,
  });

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
    sessionIds: ctx.sessionIds,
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
