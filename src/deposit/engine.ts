import * as fs from 'node:fs';
import { AppConfig } from '../config';
import { LLMRunner } from '../llm/runner';
import { writeAllMarkdown, syncAllMarkdown } from '../markdown';
import { readTranscript } from '../session-reader';
import { detectSignals, finalizeSignals, CategorySignal } from '../signals';
import { Store } from '../store/store';
import {
  CATEGORIES,
  Category,
  CategoryTrace,
  DepositSummary,
  ResolvedSession,
} from '../types';
import { sha256 } from '../util';
import { buildFactPack, FactPack } from './stage1';
import { DepositCtx, runCategoryDag } from './stage2';

export interface DepositOptions {
  projectKey: string;
  sessions: ResolvedSession[];
  kind: 'bootstrap' | 'deposit';
}

function emptyTrace(category: Category, evidenceCount: number): CategoryTrace {
  return {
    category,
    signal_active: false,
    evidence_count: evidenceCount,
    nodes: [{ name: 'extract', skipped: true, skip_reason: 'no_signal' }],
    applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 },
    guards: [],
    tokens_in: 0,
    tokens_out: 0,
  };
}

/**
 * Cold start / post-task incremental deposit pipeline.
 *  Stage 1 (0-LLM): deterministic transcript cleaning → fact packs
 *  Stage 2 (LLM, partial DAG): only categories with deterministic signals invoke the model
 *  Apply (0-LLM): anti-rollback guarded merge into SQLite, then refresh Markdown views
 */
export async function depositSessions(
  store: Store,
  runner: LLMRunner,
  cfg: AppConfig,
  opts: DepositOptions,
): Promise<DepositSummary> {
  const summary: DepositSummary = {
    project_key: opts.projectKey,
    kind: opts.kind,
    sessions_selected: opts.sessions.length,
    sessions_processed: 0,
    sessions_skipped: [],
    stage1: [],
    categories: [],
    totals: {
      created: 0,
      updated: 0,
      invalidated: 0,
      skipped: 0,
      guards: 0,
      tokens_in: 0,
      tokens_out: 0,
      llm_calls: 0,
    },
  };

  if (opts.sessions.length === 0) {
    summary.note = 'no_history';
    return summary;
  }

  const packs: FactPack[] = [];
  const processed: Array<{ session: ResolvedSession; hash: string }> = [];

  for (const session of opts.sessions) {
    if (!session.transcript_path || !fs.existsSync(session.transcript_path)) {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'transcript_missing' });
      continue;
    }
    let raw: Buffer;
    try {
      raw = fs.readFileSync(session.transcript_path);
    } catch {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'transcript_unreadable' });
      continue;
    }
    const hash = sha256(raw);
    if (store.hasSessionHash(session.session_id, hash)) {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'already_deposited' });
      store.addMetric('deposit_skipped', {
        project_key: opts.projectKey,
        detail: { session_id: session.session_id, reason: 'already_deposited', kind: opts.kind },
      });
      continue;
    }
    let events;
    try {
      events = readTranscript(session.transcript_path);
    } catch {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'transcript_parse_error' });
      continue;
    }
    const pack = buildFactPack(events, session.session_id, session.cwd ?? events.cwd);
    const hasContent =
      events.users.length > 0 ||
      events.assistants.length > 0 ||
      events.commands.length > 0 ||
      events.files.length > 0;
    if (!hasContent) {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'empty_transcript' });
      continue;
    }
    packs.push(pack);
    processed.push({ session, hash });
    summary.stage1.push({
      session_id: session.session_id,
      original_chars: pack.stats.original_chars,
      kept_chars: pack.stats.kept_chars,
      reduction_ratio: pack.stats.reduction_ratio,
    });
  }

  summary.sessions_processed = processed.length;
  if (packs.length === 0) {
    summary.note = 'nothing_to_deposit';
    return summary;
  }

  // Pre-write guard: back-fill human edits in Markdown before we touch anything.
  syncAllMarkdown(store, cfg, opts.projectKey);

  // Aggregate deterministic signals across all fact packs.
  const perPackSignals: Array<Record<Category, CategorySignal>> = packs.map((p) =>
    finalizeSignals(detectSignals(p.text)),
  );
  const combinedFactPack = packs.map((p) => p.text).join('\n\n---\n\n');
  const ctx: DepositCtx = {
    store,
    cfg,
    runner,
    projectKey: opts.projectKey,
    source: opts.kind,
    sessionIds: processed.map((p) => p.session.session_id),
    llmLog: [],
  };

  for (const category of CATEGORIES) {
    const active = perPackSignals.some((s) => s[category].active);
    const evidenceCount = perPackSignals.reduce((n, s) => n + s[category].evidence.length, 0);
    if (!active) {
      summary.categories.push(emptyTrace(category, evidenceCount));
      continue;
    }
    let trace: CategoryTrace;
    try {
      trace = await runCategoryDag(ctx, category, combinedFactPack, evidenceCount);
    } catch (err: any) {
      trace = {
        category,
        signal_active: true,
        evidence_count: evidenceCount,
        nodes: [{ name: 'extract', skipped: true, skip_reason: `error: ${String(err?.message ?? err).slice(0, 200)}` }],
        applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 },
        guards: [],
        tokens_in: 0,
        tokens_out: 0,
      };
    }
    summary.categories.push(trace);
    summary.totals.created += trace.applied.created;
    summary.totals.updated += trace.applied.updated;
    summary.totals.invalidated += trace.applied.invalidated;
    summary.totals.skipped += trace.applied.skipped;
    summary.totals.guards += trace.guards.length;
    summary.totals.tokens_in += trace.tokens_in;
    summary.totals.tokens_out += trace.tokens_out;
  }
  summary.totals.llm_calls = ctx.llmLog.length;

  // Refresh canonical Markdown views from SQLite (source of truth).
  writeAllMarkdown(store, cfg, opts.projectKey);

  // Mark processed sessions so re-runs are idempotent.
  for (const p of processed) {
    store.recordSession({
      session_id: p.session.session_id,
      project_key: opts.projectKey,
      cwd: p.session.cwd,
      transcript_path: p.session.transcript_path,
      transcript_hash: p.hash,
    });
  }

  store.addMetric('deposit', {
    project_key: opts.projectKey,
    tokens_in: summary.totals.tokens_in,
    tokens_out: summary.totals.tokens_out,
    detail: {
      kind: opts.kind,
      sessions_processed: summary.sessions_processed,
      created: summary.totals.created,
      updated: summary.totals.updated,
      invalidated: summary.totals.invalidated,
      guards: summary.totals.guards,
      categories: summary.categories.map((c) => ({
        category: c.category,
        signal: c.signal_active,
        nodes: c.nodes.map((n) => (n.skipped ? `${n.name}:skipped` : n.name)),
        tokens_in: c.tokens_in,
        tokens_out: c.tokens_out,
      })),
    },
  });

  return summary;
}