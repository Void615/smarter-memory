import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig } from '../config';
import { ensureProjectConfig, loadMemoryConfig } from '../memory-config';
import { LLMRunner } from '../llm/runner';
import { readTranscript, type TranscriptEvents } from '../session-reader';
import { detectPageSignals } from '../signals';
import { Store } from '../store/store';
import { sessionKey, UNKNOWN_SOURCE_KEY } from '../session-key';
import { DepositSummary, MemoryConfig, PageDef, PageTrace, ResolvedSession } from '../types';
import { clip, sha256 } from '../util';
import { buildFactPack, FactPack } from './stage1';
import { DepositCtx, runBatchPageDags, runPageDag } from './stage2';

export const MAX_COMBINED_FACT_PACK_CHARS = 16_000;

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

/** Cap combined multi-session fact pack size so batched catch-up never blows up context budget. */
export function combineFactPacks(packs: FactPack[], maxChars = MAX_COMBINED_FACT_PACK_CHARS): string {
  const sep = '\n\n---\n\n';
  const joined = packs.map((p) => p.text).join(sep);
  if (joined.length <= maxChars || packs.length === 0) return joined;
  const overhead = sep.length * (packs.length - 1);
  const perPack = Math.max(800, Math.floor((maxChars - overhead) / packs.length));
  return packs.map((p) => clip(p.text, perPack)).join(sep).slice(0, maxChars);
}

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

/**
 * 生成链路（L1）：session → 结构化条目（SQLite）。
 *  Stage 1 (0-LLM): deterministic transcript cleaning → fact packs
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
  let config: MemoryConfig;
  if (opts.config) {
    config = opts.config;
  } else {
    const loaded = loadMemoryConfig(cfg.projectRoot);
    if (!loaded.ok) throw new Error(loaded.error);
    config = loaded.config;
  }

  const packs: FactPack[] = [];
  const processed: Array<{
    session: ResolvedSession;
    transcriptPath: string;
    hash: string;
    key: string;
    sourceKey: string;
  }> = [];

  for (const session of opts.sessions) {
    const sourceKey = session.sourceKey ?? UNKNOWN_SOURCE_KEY;
    const key = sessionKey({ sourceKey, sessionId: session.session_id });
    const transcriptPath = session.transcript_path ? normalizeTranscriptPath(session.transcript_path) : '';
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'transcript_missing' });
      continue;
    }
    let raw: Buffer;
    try {
      raw = fs.readFileSync(transcriptPath);
    } catch {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'transcript_unreadable' });
      continue;
    }
    const hash = sha256(raw);
    if (store.hasSessionHash(key, hash)) {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'already_deposited' });
      store.addMetric('deposit_skipped', {
        project_key: opts.projectKey,
        detail: { session_id: session.session_id, reason: 'already_deposited', kind: opts.kind },
      });
      continue;
    }
    let events;
    try {
      events = readTranscript(transcriptPath);
    } catch {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'transcript_parse_error' });
      continue;
    }
    const pack = buildFactPack(events, session.session_id, session.cwd ?? events.cwd, config.pages);
    const hasContent =
      events.users.length > 0 ||
      events.assistants.length > 0 ||
      events.commands.length > 0 ||
      events.files.length > 0;
    if (!hasContent) {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'empty_transcript' });
      continue;
    }
    if (isLowSignalSession(events, pack, config.pages)) {
      summary.sessions_skipped.push({ session_id: session.session_id, reason: 'low_signal' });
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
    packs.push(pack);
    processed.push({ session, transcriptPath, hash, key, sourceKey });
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

  const combinedFactPack = combineFactPacks(packs);
  const signals = detectPageSignals(config.pages, combinedFactPack);
  const ctx: DepositCtx = {
    store,
    cfg,
    runner,
    projectKey: opts.projectKey,
    source: opts.kind,
    sessionKeys: processed.map((p) => p.key),
    sessionId: processed.length === 1 ? processed[0].session.session_id : null,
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

  for (const page of config.pages) {
    const trace = traceByPage.get(page.id)!;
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
        source_key: p.sourceKey,
        project_key: opts.projectKey,
        cwd: p.session.cwd,
        transcript_path: p.transcriptPath,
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
