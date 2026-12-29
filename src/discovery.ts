import * as path from 'node:path';
import { getAdapter } from './adapters';
import type { HarnessId, HarnessSessionRef } from './adapters/types';
import type { AppConfig } from './config';
import { getConfig } from './config';
import { resolveLandingRoot } from './project-resolver';
import { canonicalPath, normalizePathKey } from './util';

/** Default discovery window: rolling 7×24h; sessions at or before the cutoff are excluded. */
export const DISCOVERY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface SessionRef {
  sourceKey: string;
  sessionId: string;
  path: string;
  lastActiveMs: number;
}

export interface SourceProject {
  harness: HarnessId;
  projectId: string;
  sourceKey: string;
  name: string;
  root: string;
  sessions: SessionRef[];
}

/** Stable source identity: one harness + projectId pair, independent of shared physical landing roots. */
export function sourceKeyFor(harness: HarnessId, projectId: string): string {
  return JSON.stringify([harness, projectId]);
}

function selectSessions(refs: HarnessSessionRef[], cutoff: number): HarnessSessionRef[] {
  const byId = new Map<string, HarnessSessionRef>();
  for (const ref of refs) {
    if (!(ref.lastActiveMs > cutoff)) continue;
    if (!ref.sessionId || !ref.path) continue;
    const prev = byId.get(ref.sessionId);
    if (!prev || ref.lastActiveMs > prev.lastActiveMs) byId.set(ref.sessionId, ref);
  }
  return [...byId.values()].sort(
    (a, b) => b.lastActiveMs - a.lastActiveMs || a.sessionId.localeCompare(b.sessionId),
  );
}

function buildProject(
  harness: HarnessId,
  projectId: string,
  workspace: string,
  refs: HarnessSessionRef[],
  cfg: AppConfig,
  cutoff: number,
): SourceProject {
  const sourceKey = sourceKeyFor(harness, projectId);
  const root = resolveLandingRoot(workspace, cfg.home);
  return {
    harness,
    projectId,
    sourceKey,
    name: path.basename(root) || root,
    root,
    sessions: selectSessions(refs, cutoff).map((ref) => ({
      sourceKey,
      sessionId: ref.sessionId,
      path: ref.path,
      lastActiveMs: ref.lastActiveMs,
    })),
  };
}

/**
 * Read-only discovery: enumerate one harness's projects and sessions from local indexes/headers.
 * Projects are ordered by most recent activity; sessions at or before `sinceMs` (default: rolling
 * 7 days) are excluded. Never creates project files or starts a daemon.
 */
export function discover(harness: HarnessId, sinceMs?: number, cfg: AppConfig = getConfig()): SourceProject[] {
  const cutoff = sinceMs ?? Date.now() - DISCOVERY_WINDOW_MS;
  const refs = getAdapter(harness).listSessionRefs(cfg);
  const groups = new Map<string, { projectId: string; workspace: string; refs: HarnessSessionRef[] }>();
  for (const ref of refs) {
    if (!ref || !ref.sessionId || !ref.path) continue;
    const projectId = (ref.projectId || ref.workspace || '').trim();
    if (!projectId || !ref.workspace) continue;
    let group = groups.get(projectId);
    if (!group) {
      group = { projectId, workspace: ref.workspace, refs: [] };
      groups.set(projectId, group);
    }
    group.refs.push(ref);
  }
  const projects: SourceProject[] = [];
  for (const group of groups.values()) {
    const project = buildProject(harness, group.projectId, group.workspace, group.refs, cfg, cutoff);
    if (project.sessions.length > 0) projects.push(project);
  }
  projects.sort(
    (a, b) =>
      (b.sessions[0]?.lastActiveMs ?? 0) - (a.sessions[0]?.lastActiveMs ?? 0) ||
      a.name.localeCompare(b.name) ||
      a.projectId.localeCompare(b.projectId),
  );
  return projects;
}

/**
 * Manual workspace entry: returns the source project even when it has no sessions in the window.
 * Sessions are matched by canonical workspace path; landing root still resolves through findProjectRoot.
 */
export function discoverWorkspace(
  harness: HarnessId,
  workspace: string,
  sinceMs?: number,
  cfg: AppConfig = getConfig(),
): SourceProject {
  const cutoff = sinceMs ?? Date.now() - DISCOVERY_WINDOW_MS;
  const canonicalWs = canonicalPath(workspace);
  const wsKey = normalizePathKey(workspace);
  const refs = getAdapter(harness)
    .listSessionRefs(cfg)
    .filter((ref) => normalizePathKey(ref.workspace) === wsKey);
  const projectId = refs[0]?.projectId || canonicalWs;
  return buildProject(harness, projectId, canonicalWs, refs, cfg, cutoff);
}
