import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig } from '../config';
import { ensureProjectConfig, loadMemoryConfig } from '../memory-config';
import { LLMRunner } from '../llm/runner';
import { readTranscript, type TranscriptEvents } from '../session-reader';
import { detectPageSignals } from '../signals';
import { Store } from '../store/store';
import { sessionKey, UNKNOWN_SOURCE_KEY } from '../session-key';
import {
  DepositSummary,
  GenerationBatchSummary,
  MemoryConfig,
  PageDef,
  PageTrace,
  ResolvedSession,
  SessionGenerationOutcome,
} from '../types';
import { nowMs, sha256 } from '../util';
import { buildFactPack, FactPack } from './stage1';
import { DepositCtx, runBatchPageDags, runPageDag } from './stage2';
import {
  combineFactPacks,
  MAX_COMBINED_FACT_PACK_CHARS,
  packPresentInRendered,
  partitionPacks,
} from './batches';

export { combineFactPacks, MAX_COMBINED_FACT_PACK_CHARS, partitionPacks } from './batches';
export { FACT_PACK_SEPARATOR } from './batches';

/**
 * 0-LLM trivial-session gate: skip single-turn sessions that have no failed commands,
 * no touched files, and no non-`nav` page signals (e.g. greetings or bare `ls`/`git status`).
 */
export function isLowSignalSession(events: TranscriptEvents, pack: FactPack, pages: PageDef[]): boolean {
  if (events.files.length > 0) return false;
  if (events.commands.some((c) => c.failed)) return false;
  if (events.users.length > 1) return false;
  const nonNavPages = pages.filter((p) => p.id !== 'nav');
  if (nonNavPages.length === 0) return false;
  const sigs = detectPageSignals(nonNavPages, pack.text);
  return !Object.values(sigs).some((s) => s.active);
}

export interface DepositOptions {
  projectKey: string;
  sessions: ResolvedSession[];
  kind: 'bootstrap' | 'deposit';
  config?: MemoryConfig;
  /** Override fact-pack batch budget (defaults to MAX_COMBINED_FACT_PACK_CHARS). */
  maxBatchChars?: number;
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

function errorTrace(page: string, evidenceCount: number, errMsg: string): PageTrace {
  return {
    page,
    signal_active: true,
    evidence_count: evidenceCount,
    nodes: [{ name: 'extract', skipped: true, skip_reason: `error: ${errMsg}` }],
    applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 },
    guards: [],
    tokens_in: 0,
    tokens_out: 0,
    error: errMsg,
  };
}

function cloneTrace(trace: PageTrace): PageTrace {
  return {
    ...trace,
    nodes: trace.nodes.map((n) => ({ ...n })),
    applied: { ...trace.applied },
    guards: [...trace.guards],
  };
}

function mergeTrace(agg: PageTrace, trace: PageTrace): void {
  agg.signal_active = agg.signal_active || trace.signal_active;
  agg.evidence_count += trace.evidence_count;
  agg.applied.created += trace.applied.created;
  agg.applied.updated += trace.applied.updated;
  agg.applied.invalidated += trace.applied.invalidated;
  agg.applied.skipped += trace.applied.skipped;
  agg.guards.push(...trace.guards);
  agg.tokens_in += trace.tokens_in;
  agg.tokens_out += trace.tokens_out;
  agg.nodes.push(...trace.nodes.map((n) => ({ ...n })));
  if (trace.error) {
    agg.error = agg.error ? `${agg.error}; ${trace.error}`.slice(0, 400) : trace.error;
  }
}

/** Prefer sibling compact `transcript.jsonl` over `transcript_full.jsonl` so hook & bootstrap hash identically. */
function normalizeTranscriptPath(transcriptPath: string): string {
  if (path.basename(transcriptPath) === 'transcript_full.jsonl') {
    const compact = path.join(path.dirname(transcriptPath), 'transcript.jsonl');
    try {
      fs.accessSync(compact, fs.constants.R_OK);
      return compact;
    } catch {
      /* fall back to original transcript_full.jsonl */
    }
  }
  return transcriptPath;
}

interface PreparedSession {
  session: ResolvedSession;
  transcriptPath: string;
  hash: string;
  key: string;
  sourceKey: string;
  pack: FactPack;
  outcome: SessionGenerationOutcome;
}

/**
 * 生成链路（L1）：sessions → 按 fact-pack 预算分批 → 结构化条目（SQLite）。
 *  Stage 1 (0-LLM): deterministic transcript cleaning → fact packs
 *  Batch: partition by fact-pack + separator length; each batch is an independent failure unit
 *  Stage 2 (LLM, per-page DAG): only pages whose configured signals fire invoke the model
 *  Apply (0-LLM): anti-rollback guarded merge into SQLite
 * 结构 / 字段 / 规则 / prompt 全部来自 `.smemory/config.yaml`（默认 9 页预设）。
 */
export async function depositSessions(
  store: Store,
  runner: LLMRunner,
  cfg: AppConfig,
  opts: DepositOptions,
): Promise<DepositSummary> {
  const startedAt = nowMs();
  const summary: DepositSummary = {
    project_key: opts.projectKey,
    kind: opts.kind,
    sessions_selected: opts.sessions.length,
    sessions_processed: 0,
    sessions_failed: 0,
    sessions_skipped: [],
    sessions: [],
    batches: [],
    duration_ms: 0,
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

  const finish = (): DepositSummary => {
    summary.duration_ms = nowMs() - startedAt;
    return summary;
  };

  if (opts.sessions.length === 0) {
    summary.note = 'no_history';
    return finish();
  }

  // Materialize the project-level config with the default 9-page preset on first generation.
  ensureProjectConfig(cfg.projectRoot);
  let config: MemoryConfig;
  if (opts.config) {
    config = opts.config;
  } else {
    const loaded = loadMemoryConfig(cfg.projectRoot);
    if (!loaded.ok) throw new Error(loaded.error);
    config = loaded.config;
  }

  const outcomes: SessionGenerationOutcome[] = [];
  summary.sessions = outcomes;
  const recordSkip = (
    session: ResolvedSession,
    sourceKey: string,
    key: string,
    reason: string,
    extra: Partial<SessionGenerationOutcome> = {},
  ): void => {
    summary.sessions_skipped.push({ session_id: session.session_id, reason });
    outcomes.push({
      session_id: session.session_id,
      source_key: sourceKey,
      session_key: key,
      status: 'skipped',
      reason,
      ...extra,
    });
  };

  const packs: FactPack[] = [];
  const preparedByPack = new Map<FactPack, PreparedSession>();

  for (const session of opts.sessions) {
    const sourceKey = session.sourceKey ?? UNKNOWN_SOURCE_KEY;
    const key = sessionKey({ sourceKey, sessionId: session.session_id });
    const transcriptPath = session.transcript_path ? normalizeTranscriptPath(session.transcript_path) : '';
    const baseExtra: Partial<SessionGenerationOutcome> = {
      ...(session.incrementalFromMs !== undefined ? { incremental_from_ms: session.incrementalFromMs } : {}),
      ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
    };
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      recordSkip(session, sourceKey, key, 'transcript_missing', baseExtra);
      continue;
    }
    let raw: Buffer;
    try {
      raw = fs.readFileSync(transcriptPath);
    } catch {
      recordSkip(session, sourceKey, key, 'transcript_unreadable', baseExtra);
      continue;
    }
    const hash = sha256(raw);
    if (store.hasSessionHash(key, hash)) {
      recordSkip(session, sourceKey, key, 'already_deposited', { ...baseExtra, transcript_hash: hash });
      store.addMetric('deposit_skipped', {
        project_key: opts.projectKey,
        detail: { session_id: session.session_id, reason: 'already_deposited', kind: opts.kind },
      });
      continue;
    }
    let events;
    try {
      events = readTranscript(
        transcriptPath,
        session.incrementalFromMs !== undefined ? { afterMs: session.incrementalFromMs } : undefined,
      );
    } catch {
      recordSkip(session, sourceKey, key, 'transcript_parse_error', { ...baseExtra, transcript_hash: hash });
      continue;
    }
    const pack = buildFactPack(events, session.session_id, session.cwd ?? events.cwd, config.pages);
    const hasContent =
      events.users.length > 0 ||
      events.assistants.length > 0 ||
      events.commands.length > 0 ||
      events.files.length > 0;
    if (!hasContent) {
      // Includes incremental slices with no post-boundary content; never mark these as processed.
      recordSkip(session, sourceKey, key, 'empty_transcript', { ...baseExtra, transcript_hash: hash });
      continue;
    }
    if (isLowSignalSession(events, pack, config.pages)) {
      recordSkip(session, sourceKey, key, 'low_signal', { ...baseExtra, transcript_hash: hash });
      store.recordSession({
        session_id: session.session_id,
        source_key: sourceKey,
        project_key: opts.projectKey,
        cwd: session.cwd,
        transcript_path: transcriptPath,
        transcript_hash: hash,
      });
      store.addMetric('deposit_skipped', {
        project_key: opts.projectKey,
        detail: { session_id: session.session_id, reason: 'low_signal', kind: opts.kind },
      });
      continue;
    }
    const outcome: SessionGenerationOutcome = {
      session_id: session.session_id,
      source_key: sourceKey,
      session_key: key,
      status: 'skipped',
      reason: 'pending',
      transcript_path: transcriptPath,
      transcript_hash: hash,
      ...(session.incrementalFromMs !== undefined ? { incremental_from_ms: session.incrementalFromMs } : {}),
    };
    outcomes.push(outcome);
    const prepared: PreparedSession = { session, transcriptPath, hash, key, sourceKey, pack, outcome };
    packs.push(pack);
    preparedByPack.set(pack, prepared);
    summary.stage1.push({
      session_id: session.session_id,
      original_chars: pack.stats.original_chars,
      kept_chars: pack.stats.kept_chars,
      reduction_ratio: pack.stats.reduction_ratio,
    });
  }

  if (packs.length === 0) {
    summary.note = 'nothing_to_deposit';
    return finish();
  }

  const maxChars =
    opts.maxBatchChars !== undefined && Number.isFinite(opts.maxBatchChars) && opts.maxBatchChars > 0
      ? opts.maxBatchChars
      : MAX_COMBINED_FACT_PACK_CHARS;
  const packBatches = partitionPacks(packs, maxChars);
  const batchSummaries: GenerationBatchSummary[] = [];
  const aggregateTraces = new Map<string, PageTrace>();
  let totalFailedPages = 0;

  for (const batchPacks of packBatches) {
    const batchStart = nowMs();
    let active = batchPacks
      .map((pack) => ({ pack, prepared: preparedByPack.get(pack)! }))
      .filter((x): x is { pack: FactPack; prepared: PreparedSession } => Boolean(x.prepared));
    let rendered = combineFactPacks(
      active.map((x) => x.pack),
      maxChars,
    );
    const truncated = active.filter((x) => !packPresentInRendered(x.pack, rendered));
    if (truncated.length > 0) {
      for (const { prepared } of truncated) {
        prepared.outcome.status = 'skipped';
        prepared.outcome.reason = 'truncated';
        prepared.outcome.batch_index = null;
        delete prepared.outcome.error;
        summary.sessions_skipped.push({ session_id: prepared.session.session_id, reason: 'truncated' });
      }
      active = active.filter((x) => packPresentInRendered(x.pack, rendered));
      if (active.length === 0) continue;
      rendered = combineFactPacks(
        active.map((x) => x.pack),
        maxChars,
      );
    }
    if (!rendered) {
      for (const { prepared } of active) {
        prepared.outcome.status = 'skipped';
        prepared.outcome.reason = 'truncated';
        prepared.outcome.batch_index = null;
        summary.sessions_skipped.push({ session_id: prepared.session.session_id, reason: 'truncated' });
      }
      continue;
    }

    const batchIndex = batchSummaries.length;
    const activePrepared = active.map((x) => x.prepared);
    const combinedFactPack = rendered;
    const signals = detectPageSignals(config.pages, combinedFactPack);
    const ctx: DepositCtx = {
      store,
      cfg,
      runner,
      projectKey: opts.projectKey,
      source: opts.kind,
      sessionKeys: activePrepared.map((p) => p.key),
      sessionId: activePrepared.length === 1 ? activePrepared[0].session.session_id : null,
      llmLog: [],
      config,
    };

    const candidates: Array<{ page: PageDef; evidenceCount: number }> = [];
    const traceByPage = new Map<string, PageTrace>();

    for (const page of config.pages) {
      const sig = signals[page.id] ?? { active: false, evidence: [] };
      if (!sig.active) {
        traceByPage.set(page.id, emptyTrace(page.id, sig.evidence.length));
        continue;
      }
      candidates.push({ page, evidenceCount: sig.evidence.length });
    }

    const signaledPages = candidates.length;
    let failedPages = 0;

    if (candidates.length >= 2) {
      try {
        const batchTraces = await runBatchPageDags(ctx, candidates, combinedFactPack);
        for (const trace of batchTraces) {
          if (trace.error) failedPages++;
          traceByPage.set(trace.page, trace);
        }
      } catch (err: any) {
        const errMsg = String(err?.message ?? err).slice(0, 200);
        for (const c of candidates) {
          failedPages++;
          traceByPage.set(c.page.id, errorTrace(c.page.id, c.evidenceCount, errMsg));
        }
      }
    } else if (candidates.length === 1) {
      const c = candidates[0];
      try {
        const trace = await runPageDag(ctx, c.page, combinedFactPack, c.evidenceCount);
        traceByPage.set(c.page.id, trace);
      } catch (err: any) {
        const errMsg = String(err?.message ?? err).slice(0, 200);
        failedPages++;
        traceByPage.set(c.page.id, errorTrace(c.page.id, c.evidenceCount, errMsg));
      }
    }

    const pageTraces = config.pages.map((page) => traceByPage.get(page.id)!);
    const allSignaledFailed = signaledPages > 0 && failedPages === signaledPages;
    const batchPartial = !allSignaledFailed && failedPages > 0;
    const failedTrace = pageTraces.find((t) => t.error);
    const batchError = allSignaledFailed || batchPartial
      ? failedTrace?.error ?? `all ${signaledPages} signaled page(s) failed`
      : undefined;
    const batchStatus: GenerationBatchSummary['status'] = allSignaledFailed
      ? 'failed'
      : batchPartial
        ? 'partial'
        : 'done';

    const batchTokensIn = pageTraces.reduce((s, t) => s + t.tokens_in, 0);
    const batchTokensOut = pageTraces.reduce((s, t) => s + t.tokens_out, 0);
    const batchLlmCalls = ctx.llmLog.length;
    const batchDuration = nowMs() - batchStart;

    for (const p of activePrepared) {
      p.outcome.batch_index = batchIndex;
      if (allSignaledFailed) {
        p.outcome.status = 'failed';
        p.outcome.reason = 'batch_failed';
        p.outcome.error = batchError;
      } else {
        p.outcome.status = 'processed';
        delete p.outcome.reason;
        delete p.outcome.error;
      }
    }

    if (!allSignaledFailed) {
      // Mark processed sessions only when this batch did not fail across every signaled page,
      // so failed batches stay retryable while successful batches are skipped on retry.
      for (const p of activePrepared) {
        store.recordSession({
          session_id: p.session.session_id,
          source_key: p.sourceKey,
          project_key: opts.projectKey,
          cwd: p.session.cwd,
          transcript_path: p.transcriptPath,
          transcript_hash: p.hash,
        });
      }
      summary.sessions_processed += activePrepared.length;
    }

    for (const page of config.pages) {
      const trace = traceByPage.get(page.id)!;
      const existing = aggregateTraces.get(page.id);
      if (!existing) {
        aggregateTraces.set(page.id, cloneTrace(trace));
      } else {
        mergeTrace(existing, trace);
      }
    }

    summary.totals.created += pageTraces.reduce((s, t) => s + t.applied.created, 0);
    summary.totals.updated += pageTraces.reduce((s, t) => s + t.applied.updated, 0);
    summary.totals.invalidated += pageTraces.reduce((s, t) => s + t.applied.invalidated, 0);
    summary.totals.skipped += pageTraces.reduce((s, t) => s + t.applied.skipped, 0);
    summary.totals.guards += pageTraces.reduce((s, t) => s + t.guards.length, 0);
    summary.totals.tokens_in += batchTokensIn;
    summary.totals.tokens_out += batchTokensOut;
    summary.totals.llm_calls += batchLlmCalls;
    totalFailedPages += failedPages;

    batchSummaries.push({
      index: batchIndex,
      session_keys: activePrepared.map((p) => p.key),
      session_ids: activePrepared.map((p) => p.session.session_id),
      source_keys: [...new Set(activePrepared.map((p) => p.sourceKey).filter((k) => k !== UNKNOWN_SOURCE_KEY))],
      chars: combinedFactPack.length,
      status: batchStatus,
      ...(batchError ? { error: batchError } : {}),
      duration_ms: batchDuration,
      tokens_in: batchTokensIn,
      tokens_out: batchTokensOut,
      llm_calls: batchLlmCalls,
      pages: pageTraces,
    });
  }

  summary.sessions_failed = outcomes.filter((o) => o.status === 'failed').length;
  summary.totals.errors = totalFailedPages;
  summary.batches = batchSummaries;
  summary.pages = config.pages.map((page) => aggregateTraces.get(page.id) ?? emptyTrace(page.id, 0));

  if (batchSummaries.length === 0) {
    summary.note = 'nothing_to_deposit';
    return finish();
  }

  const failedBatches = batchSummaries.filter((b) => b.status === 'failed').length;
  const partialBatches = batchSummaries.filter((b) => b.status === 'partial').length;
  if (failedBatches === batchSummaries.length) {
    summary.note = 'all_pages_failed';
  } else if (failedBatches > 0 || partialBatches > 0) {
    summary.note = 'partial_failure';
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
      errors: totalFailedPages,
      batches: batchSummaries.length,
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

  return finish();
}
