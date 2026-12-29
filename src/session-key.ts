import type { SessionRef } from './discovery';

/** Empty source key for sessions supplied without host/source metadata; never attributed to a harness. */
export const UNKNOWN_SOURCE_KEY = '';

/**
 * Source-qualified session identity: encodes the source key and the host-native session ID.
 * The same host-native ID in two sources yields distinct keys for progress, locks and provenance.
 */
export function sessionKey(ref: Pick<SessionRef, 'sourceKey' | 'sessionId'>): string {
  return JSON.stringify([ref.sourceKey ?? UNKNOWN_SOURCE_KEY, ref.sessionId]);
}

/** Convenience for ResolvedSession callers that may carry a sourceKey once selection is wired. */
export function sessionKeyOf(session: { sourceKey?: string; session_id: string }): string {
  return sessionKey({ sourceKey: session.sourceKey ?? UNKNOWN_SOURCE_KEY, sessionId: session.session_id });
}
