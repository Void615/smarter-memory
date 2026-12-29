/**
 * Batched generation contracts:
 *  1. `partitionPacks` keeps input order/completeness (`flat()` equals input); batches never exceed
 *     `maxChars` including `FACT_PACK_SEPARATOR` lengths. A single over-long pack stays alone and is
 *     compressed by the existing `combineFactPacks` rule instead of being dropped.
 *  2. `normalizeGenerateSessions` preserves each selected item's source key and incremental boundary.
 *  3. `groupSelectedByRoot` dispatches one root's selected sessions to the daemon serving that landing
 *     root without merging different agent sources.
 *  4. A session whose fact pack was entirely truncated (or whose incremental slice is empty) is never
 *     reported as processed; report job results keep legacy top-level fields plus per-batch/session detail.
 */
import { getConfig } from '../config';
import { callDaemon } from '../daemon/client';
import type { SelectedSession, Selection, SkippedSession } from '../selection';
import type { SourceProject } from '../discovery';
import { UNKNOWN_SOURCE_KEY, sessionKeyOf } from '../session-key';
import type {
  DepositSummary,
  GenerationBatchSummary,
  GenerationDream,
  GenerationError,
  GenerationExtraction,
  GenerationMode,
  GenerationReport,
  GenerationStatus,
  GenerationTrigger,
  PageTrace,
  ResolvedProject,
  ResolvedSession,
  SelectionSkippedEcho,
} from '../types';
import type { FactPack } from './stage1';

export const FACT_PACK_SEPARATOR = '\n\n---\n\n';
export const MAX_COMBINED_FACT_PACK_CHARS = 16_000;

function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, max);
  return s.slice(0, max - 1) + '…';
}

/** Cap combined multi-session fact pack size (single-session and over-long packs keep their head). */
export function combineFactPacks(packs: FactPack[], maxChars = MAX_COMBINED_FACT_PACK_CHARS): string {
  const sep = FACT_PACK_SEPARATOR;
  const joined = packs.map((p) => p.text).join(sep);
  if (joined.length <= maxChars || packs.length === 0) return joined;
  const overhead = sep.length * (packs.length - 1);
  const perPack = Math.max(800, Math.floor((maxChars - overhead) / packs.length));
  return packs.map((p) => clipText(p.text, perPack)).join(sep).slice(0, maxChars);
}

/**
 * Greedy ordered partition by fact pack + separator lengths.
 * Returns `[]` for empty input; never reorders or drops packs.
 */
export function partitionPacks(packs: FactPack[], maxChars: number = MAX_COMBINED_FACT_PACK_CHARS): FactPack[][] {
  if (packs.length === 0) return [];
  const budget =
    Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_COMBINED_FACT_PACK_CHARS;
  const batches: FactPack[][] = [];
  let current: FactPack[] = [];
  let currentLen = 0;
  for (const pack of packs) {
    const packLen = pack.text.length;
    const extra = current.length === 0 ? packLen : FACT_PACK_SEPARATOR.length + packLen;
    if (current.length > 0 && currentLen + extra > budget) {
      batches.push(current);
      current = [pack];
      currentLen = packLen;
    } else {
      current.push(pack);
      currentLen += extra;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** True when the rendered batch still contains this pack's session header (not wholly clipped). */
export function packPresentInRendered(pack: FactPack, rendered: string): boolean {
  return rendered.includes(`# SESSION ${pack.session_id}`);
}

function invalidArgument(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
}

/**
 * Normalize `generate` RPC sessions from T05 `selected` items (or explicit ResolvedSession-shaped input).
 * Preserves source keys and `incrementalFromMs`; duplicate source-qualified keys are collapsed once.
 */
export function normalizeGenerateSessions(params: Record<string, unknown>): ResolvedSession[] {
  const selectionObj =
    params.selection && typeof params.selection === 'object' && !Array.isArray(params.selection)
      ? (params.selection as Record<string, unknown>)
      : null;
  const raw = Array.isArray(params.selected)
    ? params.selected
    : Array.isArray(params.sessions)
      ? params.sessions
      : selectionObj && Array.isArray(selectionObj.selected)
        ? selectionObj.selected
        : null;
  if (!raw) throw invalidArgument('selected must be an array of selected sessions');
  const out: ResolvedSession[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalidArgument(`selected[${i}] must be an object`);
    }
    const o = item as Record<string, unknown>;
    const sessionId =
      typeof o.sessionId === 'string'
        ? o.sessionId
        : typeof o.session_id === 'string'
          ? o.session_id
          : '';
    if (!sessionId) throw invalidArgument(`selected[${i}].sessionId is required`);
    const transcriptPath =
      typeof o.path === 'string'
        ? o.path
        : typeof o.transcript_path === 'string'
          ? o.transcript_path
          : '';
    if (!transcriptPath) throw invalidArgument(`selected[${i}].path is required`);
    const sourceKey =
      typeof o.sourceKey === 'string'
        ? o.sourceKey
        : typeof o.source_key === 'string'
          ? o.source_key
          : undefined;
    const incrementalRaw = o.incrementalFromMs ?? o.incremental_from_ms;
    const incrementalFromMs =
      typeof incrementalRaw === 'number' && Number.isFinite(incrementalRaw) ? incrementalRaw : undefined;
    const session: ResolvedSession = {
      session_id: sessionId,
      ...(sourceKey !== undefined ? { sourceKey } : {}),
      transcript_path: transcriptPath,
      ...(typeof o.cwd === 'string' && o.cwd ? { cwd: o.cwd } : {}),
      ...(incrementalFromMs !== undefined ? { incrementalFromMs } : {}),
    };
    const key = sessionKeyOf(session);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(session);
  }
  return out;
}

/** Keep `selection_skipped` echo safe/serializable for reports and job history. */
export function normalizeSelectionSkipped(raw: unknown): SelectionSkippedEcho[] {
  if (!Array.isArray(raw)) return [];
  const out: SelectionSkippedEcho[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const sourceKey = typeof o.sourceKey === 'string' ? o.sourceKey : typeof o.source_key === 'string' ? o.source_key : '';
    const sessionId = typeof o.sessionId === 'string' ? o.sessionId : typeof o.session_id === 'string' ? o.session_id : '';
    const reason = typeof o.reason === 'string' ? o.reason : '';
    if (!sessionId && !reason) continue;
    const echo: SelectionSkippedEcho = { sourceKey, sessionId, reason };
    if (typeof o.path === 'string') echo.path = o.path;
    if (typeof o.lastActiveMs === 'number' && Number.isFinite(o.lastActiveMs)) echo.lastActiveMs = o.lastActiveMs;
    out.push(echo);
  }
  return out;
}

export interface RootSelectionGroup {
  root: string;
  selected: SelectedSession[];
  source_keys: string[];
}

/** Group a cross-source selection by landing root so each root's daemon receives only its items. */
export function groupSelectedByRoot(projects: SourceProject[], selected: SelectedSession[]): RootSelectionGroup[] {
  const rootBySource = new Map<string, string>();
  for (const project of projects) rootBySource.set(project.sourceKey, project.root);
  const groups = new Map<string, RootSelectionGroup>();
  for (const item of selected) {
    const root = rootBySource.get(item.sourceKey);
    if (root === undefined) {
      throw invalidArgument(`selected session source is not in projects: ${item.sourceKey}`);
    }
    let group = groups.get(root);
    if (!group) {
      group = { root, selected: [], source_keys: [] };
      groups.set(root, group);
    }
    group.selected.push(item);
    if (!group.source_keys.includes(item.sourceKey)) group.source_keys.push(item.sourceKey);
  }
  return [...groups.values()];
}

export function toSelectedSessionPayload(item: SelectedSession | ResolvedSession): Record<string, unknown> {
  if ('sessionId' in item) {
    return {
      sourceKey: item.sourceKey,
      sessionId: item.sessionId,
      path: item.path,
      lastActiveMs: item.lastActiveMs,
      ...(item.incrementalFromMs !== undefined ? { incrementalFromMs: item.incrementalFromMs } : {}),
    };
  }
  return {
    sourceKey: item.sourceKey ?? UNKNOWN_SOURCE_KEY,
    sessionId: item.session_id,
    path: item.transcript_path,
    ...(item.cwd ? { cwd: item.cwd } : {}),
    ...(item.incrementalFromMs !== undefined ? { incrementalFromMs: item.incrementalFromMs } : {}),
  };
}

export interface GenerateByRootOptions {
  mode?: GenerationMode;
  trigger?: GenerationTrigger;
  timeoutMs?: number;
  /** Override transport for tests/callers. */
  dispatch?: (
    root: string,
    params: Record<string, unknown>,
  ) => Promise<GenerationReport>;
}

/** Dispatch each landing root's selected sessions to the daemon responsible for that root. */
export async function generateSelectionByRoot(
  projects: SourceProject[],
  selection: Pick<Selection, 'mode' | 'selected' | 'skipped'>,
  opts: GenerateByRootOptions = {},
): Promise<GenerationReport[]> {
  const groups = groupSelectedByRoot(projects, selection.selected);
  const reports: GenerationReport[] = [];
  for (const group of groups) {
    const params: Record<string, unknown> = {
      cwd: group.root,
      mode: opts.mode ?? selection.mode,
      trigger: opts.trigger ?? 'manual',
      selected: group.selected.map((s) => toSelectedSessionPayload(s)),
    };
    const skipped: SkippedSession[] | SelectionSkippedEcho[] = selection.skipped.filter((s) =>
      group.source_keys.includes(s.sourceKey),
    );
    if (skipped.length) params.selection_skipped = skipped;
    if (opts.dispatch) {
      reports.push(await opts.dispatch(group.root, params));
      continue;
    }
    const cfg = getConfig({ cwd: group.root });
    reports.push(
      await callDaemon<GenerationReport>(cfg, 'generate', params, {
        timeoutMs: opts.timeoutMs ?? 600_000,
      }),
    );
  }
  return reports;
}

export function extractionStatusFromSummary(summary: DepositSummary): GenerationStatus {
  const batches = summary.batches ?? [];
  if (batches.length === 0) return 'empty';
  if (batches.every((b) => b.status === 'failed')) return 'failed';
  if (batches.some((b) => b.status !== 'done')) return 'partial';
  return 'done';
}

export function extractionFromSummary(summary: DepositSummary, durationMs: number): GenerationExtraction {
  const batches = summary.batches ?? [];
  const sessions = summary.sessions ?? [];
  const sessionsFailed =
    summary.sessions_failed !== undefined
      ? summary.sessions_failed
      : sessions.filter((s) => s.status === 'failed').length;
  const status = extractionStatusFromSummary(summary);
  return {
    status,
    sessions_selected: summary.sessions_selected,
    sessions_processed: summary.sessions_processed,
    sessions_failed: sessionsFailed,
    sessions_skipped: summary.sessions_skipped,
    sessions,
    batches,
    pages: summary.pages,
    totals: summary.totals,
    duration_ms: durationMs,
    ...(summary.note ? { note: summary.note } : {}),
  };
}

export function collectGenerationErrors(extraction: GenerationExtraction): GenerationError[] {
  const errors: GenerationError[] = [];
  const seen = new Set<string>();
  const push = (entry: GenerationError): void => {
    const key = JSON.stringify(entry);
    if (seen.has(key)) return;
    seen.add(key);
    errors.push(entry);
  };
  for (const batch of extraction.batches) {
    if (batch.error) push({ batch_index: batch.index, error: batch.error });
    for (const page of batch.pages) {
      if (page.error) push({ batch_index: batch.index, page: page.page, error: page.error });
    }
  }
  for (const session of extraction.sessions) {
    if (session.status !== 'failed') continue;
    push({
      ...(session.batch_index !== null && session.batch_index !== undefined
        ? { batch_index: session.batch_index }
        : {}),
      session_id: session.session_id,
      source_key: session.source_key,
      session_key: session.session_key,
      error: session.error ?? session.reason ?? 'batch_failed',
    });
  }
  if (extraction.batches.length === 0) {
    for (const page of extraction.pages) {
      if (page.error) push({ page: page.page, error: page.error });
    }
  }
  return errors;
}

function summarizeErrors(status: GenerationStatus, extraction: GenerationExtraction, errors: GenerationError[]): string | undefined {
  if (status !== 'failed' && status !== 'partial') return undefined;
  const first = errors[0]?.error ?? extraction.note ?? 'unknown error';
  if (status === 'failed') {
    if (extraction.batches.length > 1) {
      return `all ${extraction.batches.length} batches failed (${first})`.slice(0, 500);
    }
    return `all signaled pages failed (${first})`.slice(0, 500);
  }
  const failedBatches = extraction.batches.filter((b) => b.status !== 'done').length;
  if (failedBatches > 0) {
    return `${failedBatches} of ${extraction.batches.length} batch(es) incomplete (${first})`.slice(0, 500);
  }
  return `partial failure (${first})`.slice(0, 500);
}

function uniqueSourceKeys(sessions: Array<{ source_key: string }> | undefined): string[] {
  const keys: string[] = [];
  for (const s of sessions ?? []) {
    if (s.source_key === UNKNOWN_SOURCE_KEY) continue;
    if (!keys.includes(s.source_key)) keys.push(s.source_key);
  }
  return keys;
}

export function buildGenerationReport(opts: {
  project: ResolvedProject;
  mode: GenerationMode;
  trigger: GenerationTrigger;
  summary: DepositSummary;
  dream: GenerationDream;
  durationMs: number;
  jobId?: number | null;
  selectionSkipped?: SelectionSkippedEcho[];
}): GenerationReport {
  const extraction = extractionFromSummary(opts.summary, opts.durationMs);
  const errors = collectGenerationErrors(extraction);
  const error = summarizeErrors(extraction.status, extraction, errors);
  const report: GenerationReport = {
    project: opts.project,
    mode: opts.mode,
    trigger: opts.trigger,
    job_id: opts.jobId ?? null,
    status: extraction.status,
    extraction,
    dream: opts.dream,
    duration_ms: opts.durationMs,
    tokens_in: extraction.totals.tokens_in,
    tokens_out: extraction.totals.tokens_out,
    usage: {
      tokens_in: extraction.totals.tokens_in,
      tokens_out: extraction.totals.tokens_out,
      llm_calls: extraction.totals.llm_calls,
    },
    source_keys: uniqueSourceKeys(extraction.sessions),
    errors,
    selection_skipped: opts.selectionSkipped ?? [],
  };
  if (error) report.error = error;
  return report;
}

export interface JobResultFromSummaryOptions {
  mode: GenerationMode;
  trigger: GenerationTrigger;
  durationMs: number;
  sourceKeys?: string[];
  dream?: GenerationDream;
  selectionSkipped?: SelectionSkippedEcho[];
}

/** Build the persisted `jobs.payload.result` payload (legacy TUI fields + batch/session detail). */
export function buildJobResultFromSummary(
  summary: DepositSummary,
  opts: JobResultFromSummaryOptions,
): Record<string, unknown> {
  const extraction = extractionFromSummary(summary, opts.durationMs);
  const errors = collectGenerationErrors(extraction);
  const error = summarizeErrors(extraction.status, extraction, errors);
  const sourceKeys =
    opts.sourceKeys && opts.sourceKeys.length > 0
      ? [...new Set(opts.sourceKeys.filter((k) => k !== UNKNOWN_SOURCE_KEY))]
      : uniqueSourceKeys(extraction.sessions);
  const result: Record<string, unknown> = {
    mode: opts.mode,
    trigger: opts.trigger,
    source_keys: sourceKeys,
    status: extraction.status,
    sessions_selected: summary.sessions_selected,
    sessions_processed: summary.sessions_processed,
    sessions_failed: extraction.sessions_failed,
    sessions_skipped: summary.sessions_skipped,
    sessions: extraction.sessions,
    batches: extraction.batches,
    totals: extraction.totals,
    pages: extraction.pages.map(pageResultView),
    extraction,
    duration_ms: opts.durationMs,
    tokens_in: extraction.totals.tokens_in,
    tokens_out: extraction.totals.tokens_out,
    usage: {
      tokens_in: extraction.totals.tokens_in,
      tokens_out: extraction.totals.tokens_out,
      llm_calls: extraction.totals.llm_calls,
    },
    errors,
  };
  if (opts.dream) result.dream = opts.dream;
  if (opts.selectionSkipped && opts.selectionSkipped.length > 0) {
    result.selection_skipped = opts.selectionSkipped;
  }
  if (summary.note) result.note = summary.note;
  if (error) result.error = error;
  return result;
}

export function pageResultView(trace: PageTrace): Record<string, unknown> {
  return {
    ...trace,
    signal: trace.signal_active,
  };
}

export function buildJobResultFromReport(report: GenerationReport): Record<string, unknown> {
  const extraction = report.extraction;
  const result: Record<string, unknown> = {
    mode: report.mode,
    trigger: report.trigger,
    source_keys: report.source_keys,
    status: report.status,
    sessions_selected: extraction.sessions_selected,
    sessions_processed: extraction.sessions_processed,
    sessions_failed: extraction.sessions_failed,
    sessions_skipped: extraction.sessions_skipped,
    sessions: extraction.sessions,
    batches: extraction.batches,
    totals: extraction.totals,
    pages: extraction.pages.map(pageResultView),
    extraction,
    dream: report.dream,
    duration_ms: report.duration_ms,
    tokens_in: report.tokens_in,
    tokens_out: report.tokens_out,
    usage: report.usage,
    errors: report.errors,
  };
  if (report.selection_skipped.length > 0) result.selection_skipped = report.selection_skipped;
  if (report.error) result.error = report.error;
  if (extraction.note) result.note = extraction.note;
  return result;
}
