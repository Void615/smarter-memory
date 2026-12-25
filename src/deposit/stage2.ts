import { AppConfig } from '../config';
import { Store } from '../store/store';
import { Category, ItemRecord, Triggers } from '../types';
import { clip, normalizeTitle, uniq, estimateTokens } from '../util';
import {
  buildExtractPrompt,
  buildReconcilePrompt,
  DEPOSIT_OPS_SCHEMA,
  SYSTEM_EXTRACT,
  TAGS,
} from '../llm/prompts';
import { LLMRunner } from '../llm/runner';
import { CategoryTrace } from '../types';

export interface DepositOp {
  op: 'create' | 'update' | 'invalidate';
  category?: Category;
  item_id?: string;
  title?: string;
  content?: string;
  triggers?: Triggers;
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

/** Schema-level validation: drop malformed ops instead of trusting LLM output blindly. */
export function validateOps(raw: unknown, expectedCategory: Category): DepositOp[] {
  const list = (raw as any)?.operations;
  if (!Array.isArray(list)) return [];
  const out: DepositOp[] = [];
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const op = (o as any).op;
    if (op !== 'create' && op !== 'update' && op !== 'invalidate') continue;
    const cat = (o as any).category;
    if (cat !== undefined && cat !== expectedCategory) continue;
    const title = typeof (o as any).title === 'string' ? (o as any).title.trim().slice(0, 120) : undefined;
    const content = typeof (o as any).content === 'string' ? (o as any).content.trim().slice(0, 600) : undefined;
    const item_id = typeof (o as any).item_id === 'string' ? (o as any).item_id.trim() : undefined;
    if (op === 'create' && (!title || !content)) continue;
    if (op === 'update' && !item_id) continue;
    if (op === 'invalidate' && !item_id) continue;
    const t = (o as any).triggers;
    const triggers: Triggers | undefined = t && typeof t === 'object' ? cleanTriggers(t) : undefined;
    out.push({
      op,
      category: expectedCategory,
      item_id,
      title,
      content,
      triggers,
      reason: typeof (o as any).reason === 'string' ? (o as any).reason.slice(0, 200) : undefined,
    });
  }
  return out;
}

function cleanTriggers(t: any): Triggers {
  const arr = (v: unknown): string[] =>
    Array.isArray(v)
      ? uniq(v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 120)))
      : [];
  return {
    paths: arr(t.paths),
    commands: arr(t.commands),
    keywords: arr(t.keywords),
    error_fingerprints: arr(t.error_fingerprints),
  };
}

function mergeTriggers(a: Triggers, b?: Triggers): Triggers {
  if (!b) return a;
  return {
    paths: uniq([...(a.paths ?? []), ...(b.paths ?? [])]),
    commands: uniq([...(a.commands ?? []), ...(b.commands ?? [])]),
    keywords: uniq([...(a.keywords ?? []), ...(b.keywords ?? [])]),
    error_fingerprints: uniq([...(a.error_fingerprints ?? []), ...(b.error_fingerprints ?? [])]),
  };
}

/**
 * Apply deposit operations with deterministic anti-rollback guards:
 *  - protected (agent-corrected / human-edited) items can never be overwritten or invalidated by deposit
 *  - invalidated items can never be resurrected by a re-deposit of old sessions
 *  - a `create` colliding with an active, unprotected title degrades into an update (merge)
 */
export function applyOps(
  store: Store,
  projectKey: string,
  category: Category,
  ops: DepositOp[],
  opts: { source: string; sessionIds: string[]; reason?: string },
): ApplyStats {
  const stats: ApplyStats = { created: 0, updated: 0, invalidated: 0, skipped: 0, guards: [] };
  const sessionId = opts.sessionIds[0] ?? null;

  for (const op of ops) {
    if (op.op === 'create') {
      const title = (op.title ?? '').trim();
      const content = (op.content ?? '').trim();
      if (!title || !content) {
        stats.skipped++;
        continue;
      }
      const all = store.listItems(projectKey, { category, includeInvalidated: true });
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
        const mergedContent =
          activeMatch.content.includes(content) || content.length === 0
            ? activeMatch.content
            : clip(`${activeMatch.content}\n${content}`, 600);
        store.updateItem(activeMatch.id, {
          title: activeMatch.title,
          content: mergedContent,
          triggers: mergeTriggers(activeMatch.triggers, op.triggers),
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
        category,
        title,
        content,
        triggers: op.triggers,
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
      if (!target || target.project_key !== projectKey) {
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
        content: op.content || target.content,
        triggers: mergeTriggers(target.triggers, op.triggers),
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
      if (!target || target.project_key !== projectKey) {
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

function summarizeTraceTokens(trace: CategoryTrace): void {
  trace.tokens_in = trace.nodes.reduce((s, n) => s + (n.tokens_in ?? 0), 0);
  trace.tokens_out = trace.nodes.reduce((s, n) => s + (n.tokens_out ?? 0), 0);
}

/**
 * Stage 2 — per-category local DAG:
 *   extract (LLM) -> [reconcile (LLM) only when needed] -> applyOps (deterministic guards)
 * The reconcile node is conditional: simple, conflict-free extractions skip it (cost control).
 */
export async function runCategoryDag(
  ctx: DepositCtx,
  category: Category,
  factPack: string,
  evidenceCount: number,
): Promise<CategoryTrace> {
  const trace: CategoryTrace = {
    category,
    signal_active: true,
    evidence_count: evidenceCount,
    nodes: [],
    applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 },
    guards: [],
    tokens_in: 0,
    tokens_out: 0,
  };
  const existing = ctx.store.listItems(ctx.projectKey, { category, includeInvalidated: true });

  // Node 1: extract
  const extractPrompt = buildExtractPrompt({ category, existing, factPack });
  const extractRes = await callLLM(ctx.store, ctx.runner, ctx.projectKey, {
    purpose: 'deposit_extract',
    system: SYSTEM_EXTRACT,
    prompt: extractPrompt,
    outputSchema: DEPOSIT_OPS_SCHEMA,
  });
  const ops1 = validateOps(extractRes.json, category);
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
      category,
      existing,
      factPack,
      ops: { operations: ops1 },
    });
    const recRes = await callLLM(ctx.store, ctx.runner, ctx.projectKey, {
      purpose: 'deposit_reconcile',
      system: SYSTEM_EXTRACT,
      prompt: recPrompt,
      outputSchema: DEPOSIT_OPS_SCHEMA,
    });
    const ops2 = validateOps(recRes.json, category);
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
  const applied = applyOps(ctx.store, ctx.projectKey, category, ops, {
    source: ctx.source,
    sessionIds: ctx.sessionIds,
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

export function opsDebug(ops: DepositOp[]): string {
  return JSON.stringify(ops.map((o) => ({ ...o, triggers: o.triggers ? Object.keys(o.triggers) : undefined })));
}