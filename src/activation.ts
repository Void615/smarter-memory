import type { HarnessId } from './adapters/types';
import { isEnabled } from './settings';
import type { Settings } from './types';
import { safeJsonParse } from './util';

/**
 * Source activation policy and per-source enable boundary.
 * Contracts:
 *  - 1. `resolveActivation` is pure: unselected harness or explicit `off` => off; explicit `on`
 *       in a selected harness => active; otherwise `autoEnable` => first (auto-enable on first use).
 *  - 2. The enable boundary + history-policy marker are stored per sourceKey in the landing
 *       project's `meta` table (`source_activation:<sourceKey>`), never in user settings.
 *  - 3. History policy (cold start) is applied once per source; afterwards only sessions after the
 *       enable boundary are eligible incrementally.
 */

export type Activation = 'off' | 'first' | 'active';

export const HARNESS_IDS: readonly HarnessId[] = ['codex', 'antigravity', 'claude'];

export interface SourceIdentity {
  harness: HarnessId;
  projectId: string;
}

export interface SourceActivationState {
  /** Epoch ms when the source first qualified for processing; incremental extraction starts after it. */
  enabledAt: number;
  /** True once the one-time cold-start history policy has been applied for this source. */
  historyApplied: boolean;
}

export interface MetaStore {
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

const SOURCE_ACTIVATION_META_PREFIX = 'source_activation:';

export function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && (HARNESS_IDS as readonly string[]).includes(value);
}

/** Parse `JSON.stringify([harness, projectId])`; returns null for legacy/unknown keys. */
export function parseSourceKey(sourceKey: string): SourceIdentity | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceKey);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [harness, projectId] = parsed;
  if (!isHarnessId(harness) || typeof projectId !== 'string' || !projectId) return null;
  return { harness, projectId };
}

export function harnessFromSourceKey(sourceKey: string): HarnessId | null {
  return parseSourceKey(sourceKey)?.harness ?? null;
}

/**
 * Whether a source participates in automatic generation.
 * `off`: silent (unselected harness, explicit close, or manual mode for an unseen source).
 * `first`: auto-enabled unseen source; its first qualifying start applies the cold-start history policy once.
 * `active`: explicitly enabled source; steady-state incremental processing (also applies first-start policy
 *           when no enable boundary has been recorded yet).
 */
export function resolveActivation(
  s: Pick<Settings, 'sources' | 'autoEnable' | 'overrides'>,
  sourceKey: string,
): Activation {
  if (!isEnabled(s, sourceKey)) return 'off';
  return s.overrides[sourceKey] === 'on' ? 'active' : 'first';
}

export function sourceActivationMetaKey(sourceKey: string): string {
  return `${SOURCE_ACTIVATION_META_PREFIX}${sourceKey}`;
}

export function getSourceActivationState(store: MetaStore, sourceKey: string): SourceActivationState | null {
  const raw = store.getMeta(sourceActivationMetaKey(sourceKey));
  if (!raw) return null;
  const parsed = safeJsonParse<Record<string, unknown>>(raw);
  if (!parsed || typeof parsed !== 'object') return null;
  const enabledAt = Number(parsed.enabledAt);
  if (!Number.isFinite(enabledAt)) return null;
  return { enabledAt, historyApplied: parsed.historyApplied === true };
}

/** Read or create the enable boundary for a source. Never changes an existing boundary. */
export function ensureSourceActivationState(
  store: MetaStore,
  sourceKey: string,
  atMs: number,
): { state: SourceActivationState; created: boolean } {
  const existing = getSourceActivationState(store, sourceKey);
  if (existing) return { state: existing, created: false };
  const state: SourceActivationState = { enabledAt: atMs, historyApplied: false };
  store.setMeta(sourceActivationMetaKey(sourceKey), JSON.stringify(state));
  return { state, created: true };
}

export function markSourceHistoryApplied(store: MetaStore, sourceKey: string): void {
  const state = getSourceActivationState(store, sourceKey);
  if (!state || state.historyApplied) return;
  store.setMeta(
    sourceActivationMetaKey(sourceKey),
    JSON.stringify({ enabledAt: state.enabledAt, historyApplied: true }),
  );
}
