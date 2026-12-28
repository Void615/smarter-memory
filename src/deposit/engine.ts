import * as fs from 'node:fs';
import { AppConfig } from '../config';
import { ensureProjectConfig, loadMemoryConfig } from '../memory-config';
import { LLMRunner } from '../llm/runner';
import { readTranscript } from '../session-reader';
import { detectPageSignals } from '../signals';
import { Store } from '../store/store';
import { DepositSummary, MemoryConfig, PageTrace, ResolvedSession } from '../types';
import { sha256 } from '../util';
import { buildFactPack, FactPack } from './stage1';
import { DepositCtx, runPageDag } from './stage2';

export interface DepositOptions {
  projectKey: string;
  sessions: ResolvedSession[];
  kind: 'bootstrap' | 'deposit';
  config?: MemoryConfig;
}

function emptyTrace(page: string, evidenceCount: number): PageTrace {
  return {
    page,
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
 * 生成链路（L1）：session → 结构化条目（SQLite）。
 *  Stage 1 (0-LLM): deterministic transcript cleaning → fact packs
 *  Stage 2 (LLM, per-page DAG): only pages whose configured signals fire invoke the model
 *  Apply (0-LLM): anti-rollback guarded merge into SQLite
 * 结构 / 字段 / 规则 / prompt 全部来自 `.smemory/config.json`（默认 9 页预设）。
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
    pages: [],
    totals: {
      created: 0,
      updated: 0,
      invalidated: 0,
      skipped: 0,
      guards: 0,
      errors: 0,
      tokens_in: 0,
      tokens_out: 0,
      llm_calls: 0,
    },
  };

  if (opts.sessions.length === 0) {
    summary.note = 'no_history';
    return summary;
  }

  // Materialize the project-level config with the default 9-page preset on first generation.
  ensureProjectConfig(cfg.projectRoot);
  const config = opts.config ?? loadMemoryConfig(cfg.projectRoot).config;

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

  const combinedFactPack = packs.map((p) => p.text).join('\n\n---\n\n');
  const signals = detectPageSignals(config.pages, combinedFactPack);
  const ctx: DepositCtx = {
    store,
    cfg,
    runner,
    projectKey: opts.projectKey,
    source: opts.kind,
    sessionIds: processed.map((p) => p.session.session_id),
    llmLog: [],
    config,
  };

  let signaledPages = 0;
  let failedPages = 0;

  for (const page of config.pages) {
    const sig = signals[page.id] ?? { active: false, evidence: [] };
    if (!sig.active) {
      summary.pages.push(emptyTrace(page.id, sig.evidence.length));
      continue;
    }
    signaledPages++;
    let trace: PageTrace;
    try {
      trace = await runPageDag(ctx, page, combinedFactPack, sig.evidence.length);
    } catch (err: any) {
      const errMsg = String(err?.message ?? err).slice(0, 200);
      failedPages++;
      trace = {
        page: page.id,
        signal_active: true,
        evidence_count: sig.evidence.length,
        nodes: [{ name: 'extract', skipped: true, skip_reason: `error: ${errMsg}` }],
        applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 },
        guards: [],
        tokens_in: 0,
        tokens_out: 0,
        error: errMsg,
      };
    }
    summary.pages.push(trace);
    summary.totals.created += trace.applied.created;
    summary.totals.updated += trace.applied.updated;
    summary.totals.invalidated += trace.applied.invalidated;
    summary.totals.skipped += trace.applied.skipped;
    summary.totals.guards += trace.guards.length;
    summary.totals.tokens_in += trace.tokens_in;
    summary.totals.tokens_out += trace.tokens_out;
  }
  summary.totals.errors = failedPages;
  summary.totals.llm_calls = ctx.llmLog.length;

  const allSignaledFailed = signaledPages > 0 && failedPages === signaledPages;
  if (allSignaledFailed) {
    summary.note = 'all_pages_failed';
  } else {
    // Mark processed sessions only when deposit did not fail across every signaled page,
    // so transient LLM / auth failures remain retryable once fixed.
    for (const p of processed) {
      store.recordSession({
        session_id: p.session.session_id,
        project_key: opts.projectKey,
        cwd: p.session.cwd,
        transcript_path: p.session.transcript_path,
        transcript_hash: p.hash,
      });
    }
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
      errors: failedPages,
      pages: summary.pages
        .filter((p) => p.signal_active)
        .map((p) => ({
          page: p.page,
          nodes: p.error
            ? ['extract:error']
            : p.nodes.map((n) => (n.skipped ? `${n.name}:skipped` : n.name)),
          ...(p.error ? { error: p.error } : {}),
          tokens_in: p.tokens_in,
          tokens_out: p.tokens_out,
        })),
    },
  });

  return summary;
}
