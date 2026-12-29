import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionRef } from './discovery';
import { isLowSignalSession } from './deposit/engine';
import { buildFactPack } from './deposit/stage1';
import { extractBatchPageOps, extractPageOps } from './deposit/stage2';
import { LLMRunner } from './llm/runner';
import { loadMemoryConfig } from './memory-config';
import { findProjectRoot } from './project-resolver';
import type { TrialItem, TrialResult, TrialStatus } from './protocol';
import { readTranscript, type TranscriptEvents } from './session-reader';
import { detectPageSignals } from './signals';
import type { ItemRecord, MemoryConfig } from './types';

export type { TrialItem, TrialResult, TrialStatus } from './protocol';

export interface TrialOptions {
  /** Pre-resolved project memory config; when omitted it is read from the session project read-only. */
  config?: MemoryConfig;
  /** Fallback cwd for read-only project config lookup when the transcript records none. */
  cwd?: string;
}

interface TrialCallUsage {
  tokens_in: number | null;
  tokens_out: number | null;
  usage_unknown: boolean;
  latency_ms: number;
  channel: string;
  model?: string;
}

function safeErrorText(err: unknown, max = 300): string {
  let text = String((err as { message?: unknown })?.message ?? err);
  text = text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]');
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

function resolveTrialConfig(
  events: TranscriptEvents,
  options: TrialOptions,
): { config?: MemoryConfig; error?: string } {
  if (options.config) return { config: options.config };
  const home = process.env.SMARTER_MEMORY_HOME || path.join(os.homedir(), '.smarter-memory');
  const cwd = options.cwd || events.cwd || process.cwd();
  const loaded = loadMemoryConfig(findProjectRoot(cwd, home));
  if (!loaded.ok) return { error: loaded.error };
  return { config: loaded.config };
}

function hasTranscriptContent(events: TranscriptEvents): boolean {
  return (
    events.users.length > 0 ||
    events.assistants.length > 0 ||
    events.commands.length > 0 ||
    events.files.length > 0
  );
}

function finish(result: TrialResult, status: TrialStatus, startedAt: number, extra: Partial<TrialResult> = {}): TrialResult {
  return { ...result, ...extra, status, duration_ms: Date.now() - startedAt };
}

function applyUsage(result: TrialResult, usage: TrialCallUsage): void {
  result.tokens_in = usage.tokens_in;
  result.tokens_out = usage.tokens_out;
  result.usage_known = !usage.usage_unknown;
  result.model_duration_ms = usage.latency_ms;
  result.channel = usage.channel;
  if (usage.model) result.model = usage.model;
}

/**
 * One-off trial extraction for onboarding: builds the same Stage1 fact pack and single extraction
 * request as formal generation, returns temporary sample operations, and never runs reconcile,
 * apply, Dreaming, host changes or formal progress writes. On request failure it reports the error
 * once without retrying or switching to another session.
 */
export async function runTrial(
  ref: SessionRef,
  runner: LLMRunner,
  options: TrialOptions = {},
): Promise<TrialResult> {
  const startedAt = Date.now();
  const result: TrialResult = {
    ok: false,
    status: 'failed',
    session: {
      sourceKey: ref.sourceKey,
      sessionId: ref.sessionId,
      path: ref.path,
      lastActiveMs: ref.lastActiveMs,
    },
    items: [],
    pages: [],
    calls: [],
    call_count: 0,
    duration_ms: 0,
    model_duration_ms: null,
    tokens_in: null,
    tokens_out: null,
    usage_known: false,
  };

  if (!ref.path || !fs.existsSync(ref.path)) {
    return finish(result, 'failed', startedAt, { error: 'transcript_missing' });
  }
  let events: TranscriptEvents;
  try {
    events = readTranscript(ref.path);
  } catch (err) {
    return finish(result, 'failed', startedAt, { error: `transcript_unreadable: ${safeErrorText(err)}` });
  }
  if (!hasTranscriptContent(events)) {
    return finish(result, 'empty', startedAt, { note: 'empty_session' });
  }

  const loaded = resolveTrialConfig(events, options);
  if (!loaded.config) {
    return finish(result, 'failed', startedAt, { error: `config_invalid: ${safeErrorText(loaded.error)}` });
  }
  const config = loaded.config;
  const pack = buildFactPack(events, ref.sessionId, events.cwd ?? options.cwd, config.pages);
  if (isLowSignalSession(events, pack, config.pages)) {
    return finish(result, 'low_signal', startedAt, { note: 'low_signal' });
  }
  const signals = detectPageSignals(config.pages, pack.text);
  const pages = config.pages.filter((page) => (signals[page.id] ?? { active: false }).active);
  if (pages.length === 0) {
    return finish(result, 'no_signal', startedAt, { note: 'no_signal' });
  }

  // Single extraction only: every attempt is recorded before the call so failures report one call.
  result.calls = ['deposit_extract'];
  result.call_count = 1;
  try {
    if (pages.length === 1) {
      const page = pages[0];
      const extracted = await extractPageOps(runner, config, page, [], pack.text);
      result.pages = [{ page: page.id, op_count: extracted.ops.length }];
      result.items = extracted.ops.map((op): TrialItem => ({ page: page.id, ...op }));
      applyUsage(result, extracted);
    } else {
      const existingByPage: Record<string, ItemRecord[]> = {};
      for (const page of pages) existingByPage[page.id] = [];
      const extracted = await extractBatchPageOps(runner, config, pages, existingByPage, pack.text);
      result.pages = pages.map((page) => ({
        page: page.id,
        op_count: (extracted.opsByPage[page.id] ?? []).length,
      }));
      result.items = pages.flatMap((page) =>
        (extracted.opsByPage[page.id] ?? []).map((op): TrialItem => ({ page: page.id, ...op })),
      );
      applyUsage(result, extracted);
    }
    return finish(result, 'extracted', startedAt, { ok: true });
  } catch (err) {
    result.tokens_in = null;
    result.tokens_out = null;
    result.usage_known = false;
    result.model_duration_ms = null;
    return finish(result, 'failed', startedAt, { error: safeErrorText(err) });
  }
}
