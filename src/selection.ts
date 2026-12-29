import * as fs from 'node:fs';
import type { SessionRef, SourceProject } from './discovery';
import { INTERNAL_PROMPT_MARKER } from './llm/agy-runner';
import { sessionKey } from './session-key';
import type { ColdStartRule, Settings } from './types';
import { sha256 } from './util';

/**
 * Unified session selection for cold start, incremental runs and manual backfill.
 * Contracts:
 *  - 1. Filtering happens before the per-source cap: source enable state, internal/current sessions,
 *       unchanged processed hashes, mode eligibility (window/enable boundary/request list), then cap.
 *  - 2. Project order follows the input; sessions are ordered by lastActiveMs desc then sessionId.
 *  - 3. Skipping history only empties the cold plan; incremental plans still use the enable boundary.
 *  - 4. Incremental items carry `incrementalFromMs` = enable time. Transcript readers drop records at or
 *       before it, so reopening an old session never re-extracts its pre-enable history from mtime alone.
 *  - 5. Explicit one-off picks bypass the window/cap/history-skip and read the full transcript.
 */

export const SELECTION_WINDOW_DAYS = 7;
export const SELECTION_LIMIT = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const INTERNAL_SCAN_BYTES = 64 * 1024;

export type SelectionMode = 'cold' | 'incremental' | 'manual';

export type SelectionSkipReason =
  | 'source_disabled'
  | 'not_enabled'
  | 'internal'
  | 'current_session'
  | 'unchanged'
  | 'history_skipped'
  | 'before_enable'
  | 'out_of_window'
  | 'not_requested'
  | 'limit_exceeded';

export type SelectionPointer = string | Pick<SessionRef, 'sourceKey' | 'sessionId'>;

export type SelectionSettings = Pick<Settings, 'sources' | 'autoEnable' | 'overrides' | 'windowDays' | 'coldStart'>;

export interface SelectionPolicy {
  mode: SelectionMode;
  /** Rolling window in days; defaults to policy.coldStart.windowDays, settings.windowDays, or 7. */
  windowDays?: number;
  /** Per-source cap for cold `recent` mode; defaults to settings.coldStart.limit or 5. */
  limit?: number;
  /** Shared cold-start rule; `skip` only empties the cold plan. */
  coldStart?: ColdStartRule;
  /** Epoch ms when sources were enabled; a per-source map is also accepted. Required for incremental mode. */
  enabledAt?: number | Record<string, number>;
  /** Session key of the triggering session; excluded from every plan. */
  currentSession?: SelectionPointer;
  /** One-off explicit session keys; bypass window/cap/history-skip and read the full transcript. */
  explicitSessions?: SelectionPointer[];
  /** Already-deposited full transcript hashes keyed by sessionKey; equal content is skipped as unchanged. */
  processedHashes?: Record<string, string>;
  /** User settings supplying enable precedence and cold-start/window defaults. */
  settings?: SelectionSettings;
}

export interface SelectedSession extends SessionRef {
  /**
   * Incremental plans only: transcript records timestamped at or before this boundary are excluded,
   * so reopened pre-enable sessions contribute only turns after the enable point.
   */
  incrementalFromMs?: number;
}

export interface SkippedSession {
  sourceKey: string;
  sessionId: string;
  path: string;
  lastActiveMs: number;
  reason: SelectionSkipReason;
}

export interface Selection {
  mode: SelectionMode;
  selected: SelectedSession[];
  skipped: SkippedSession[];
}

function toSessionKey(pointer: SelectionPointer | undefined): string | undefined {
  if (!pointer) return undefined;
  return typeof pointer === 'string' ? pointer : sessionKey(pointer);
}

function resolveEnabledAt(policy: SelectionPolicy, sourceKey: string): number | undefined {
  const raw = policy.enabledAt;
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  const value = raw[sourceKey];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

type SourceGate = 'enabled' | 'source_disabled' | 'not_enabled';

function sourceGate(project: SourceProject, settings?: SelectionSettings): SourceGate {
  if (!settings) return 'enabled';
  if (!settings.sources.includes(project.harness)) return 'source_disabled';
  const override = settings.overrides[project.sourceKey];
  if (override === 'off') return 'source_disabled';
  if (override === 'on') return 'enabled';
  return settings.autoEnable ? 'enabled' : 'not_enabled';
}

function readTranscriptHead(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(INTERNAL_SCAN_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function isInternalSession(ref: SessionRef): boolean {
  if ((ref as SessionRef & { internal?: boolean }).internal === true) return true;
  const head = readTranscriptHead(ref.path);
  return head !== null && head.includes(INTERNAL_PROMPT_MARKER);
}

function isUnchanged(ref: SessionRef, processedHashes?: Record<string, string>): boolean {
  if (!processedHashes) return false;
  const expected = processedHashes[sessionKey(ref)];
  if (expected === undefined) return false;
  try {
    return sha256(fs.readFileSync(ref.path)) === expected;
  } catch {
    // Previously processed and no longer readable: nothing new can be extracted.
    return true;
  }
}

function skipEntry(ref: SessionRef, reason: SelectionSkipReason): SkippedSession {
  return {
    sourceKey: ref.sourceKey,
    sessionId: ref.sessionId,
    path: ref.path,
    lastActiveMs: ref.lastActiveMs,
    reason,
  };
}

export function selectSessions(projects: SourceProject[], policy: SelectionPolicy, nowMs: number): Selection {
  if (policy.mode === 'incremental' && policy.enabledAt === undefined) {
    throw new Error('selectSessions: incremental mode requires policy.enabledAt');
  }
  const settings = policy.settings;
  const rule: ColdStartRule =
    policy.coldStart ?? settings?.coldStart ?? { mode: 'recent', limit: SELECTION_LIMIT };
  const windowDays = policy.windowDays ?? rule.windowDays ?? settings?.windowDays ?? SELECTION_WINDOW_DAYS;
  if (!(windowDays > 0) || !Number.isFinite(windowDays)) {
    throw new Error('selectSessions: windowDays must be a positive number');
  }
  const windowCutoff = nowMs - windowDays * DAY_MS;
  const limit =
    policy.mode === 'cold' && rule.mode === 'recent'
      ? Math.max(0, Math.floor(policy.limit ?? rule.limit ?? SELECTION_LIMIT))
      : null;
  const explicit = new Set<string>();
  for (const pointer of policy.explicitSessions ?? []) {
    const key = toSessionKey(pointer);
    if (key) explicit.add(key);
  }
  const currentKey = toSessionKey(policy.currentSession);

  const selected: SelectedSession[] = [];
  const skipped: SkippedSession[] = [];

  for (const project of projects) {
    const refs = [...project.sessions].sort(
      (a, b) => b.lastActiveMs - a.lastActiveMs || a.sessionId.localeCompare(b.sessionId),
    );
    const gate = sourceGate(project, settings);
    if (gate !== 'enabled') {
      for (const ref of refs) skipped.push(skipEntry(ref, gate));
      continue;
    }
    const enabledAt = resolveEnabledAt(policy, project.sourceKey);
    const accepted: Array<{ ref: SessionRef; explicit: boolean }> = [];

    for (const ref of refs) {
      if (isInternalSession(ref)) {
        skipped.push(skipEntry(ref, 'internal'));
        continue;
      }
      const key = sessionKey(ref);
      if (currentKey && key === currentKey) {
        skipped.push(skipEntry(ref, 'current_session'));
        continue;
      }
      if (isUnchanged(ref, policy.processedHashes)) {
        skipped.push(skipEntry(ref, 'unchanged'));
        continue;
      }
      const isExplicit = explicit.has(key);

      if (policy.mode === 'manual') {
        if (!isExplicit) {
          skipped.push(skipEntry(ref, 'not_requested'));
          continue;
        }
        accepted.push({ ref, explicit: true });
        continue;
      }
      if (isExplicit) {
        accepted.push({ ref, explicit: true });
        continue;
      }
      if (policy.mode === 'cold') {
        if (rule.mode === 'skip') {
          skipped.push(skipEntry(ref, 'history_skipped'));
          continue;
        }
        if (!(ref.lastActiveMs > windowCutoff)) {
          skipped.push(skipEntry(ref, 'out_of_window'));
          continue;
        }
        accepted.push({ ref, explicit: false });
        continue;
      }

      // Incremental: only post-enable activity within the window, bounded at the enable point.
      if (enabledAt === undefined) {
        skipped.push(skipEntry(ref, 'not_enabled'));
        continue;
      }
      if (!(ref.lastActiveMs > enabledAt)) {
        skipped.push(skipEntry(ref, 'before_enable'));
        continue;
      }
      if (!(ref.lastActiveMs > windowCutoff)) {
        skipped.push(skipEntry(ref, 'out_of_window'));
        continue;
      }
      accepted.push({ ref, explicit: false });
    }

    if (limit === null) {
      for (const item of accepted) {
        selected.push(
          item.explicit || policy.mode !== 'incremental'
            ? { ...item.ref }
            : { ...item.ref, incrementalFromMs: enabledAt },
        );
      }
      continue;
    }
    let regular = 0;
    for (const item of accepted) {
      if (item.explicit || regular < limit) {
        selected.push({ ...item.ref });
        if (!item.explicit) regular++;
      } else {
        skipped.push(skipEntry(item.ref, 'limit_exceeded'));
      }
    }
  }

  return { mode: policy.mode, selected, skipped };
}
