import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppConfig } from './config';
import { PROJECT_DIR_NAME } from './memory-config';
import { ResolvedProject, ResolvedSession } from './types';
import { canonicalPath, isPathWithin, safeJsonParse, sha1 } from './util';

/**
 * Project identity = a directory tree anchored by `.smarter-memory/`.
 * Walk up from cwd looking for an existing `.smarter-memory/`; if none exists, the cwd itself is the project root.
 */
export function findProjectRoot(cwd: string): string {
  const start = canonicalPath(cwd);
  let dir = start;
  for (;;) {
    try {
      if (fs.existsSync(path.join(dir, PROJECT_DIR_NAME))) return dir;
    } catch {
      /* ignore */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

export function projectKeyForRoot(root: string): string {
  return `p_${sha1(canonicalPath(root)).slice(0, 10)}`;
}

export function resolveProject(input: { cwd?: string } = {}): ResolvedProject {
  const root = findProjectRoot(input.cwd || process.cwd());
  return {
    project_key: projectKeyForRoot(root),
    name: path.basename(root) || root,
    roots: [root],
  };
}

interface SessionMeta {
  session_id: string;
  cwd?: string;
}

/** Read the session_meta record (first lines) of a Codex rollout JSONL file. */
export function readSessionMeta(file: string): SessionMeta | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString('utf8');
    const lines = text.split('\n').slice(0, 8);
    for (const line of lines) {
      if (!line.trim()) continue;
      const rec = safeJsonParse<any>(line);
      if (!rec) continue;
      const p = rec.payload ?? rec;
      const id = p?.id ?? p?.session_id ?? rec.session_id;
      if (id && (rec.type === 'session_meta' || rec.type === undefined)) {
        return { session_id: String(id), cwd: typeof p.cwd === 'string' ? p.cwd : undefined };
      }
    }
  } catch {
    /* unreadable */
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function listJsonlFiles(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 5) return out;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listJsonlFiles(full, depth + 1, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

/**
 * Recent Codex sessions belonging to the project: rollout files under <codexHome>/sessions
 * whose session_meta.cwd falls inside the project root. Sorted by file mtime desc.
 */
export function listRecentSessions(project: ResolvedProject, k: number, cfg: AppConfig): ResolvedSession[] {
  const sessionsDir = path.join(cfg.codexHome, 'sessions');
  const files = listJsonlFiles(sessionsDir);
  const root = project.roots[0];
  const found: Array<{ file: string; mtime: number; meta: SessionMeta }> = [];
  for (const file of files) {
    const meta = readSessionMeta(file);
    if (!meta) continue;
    if (!meta.cwd || !root || !isPathWithin(meta.cwd, root)) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      /* ignore */
    }
    found.push({ file, mtime, meta });
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, Math.max(0, k)).map((f) => ({
    session_id: f.meta.session_id,
    transcript_path: f.file,
    cwd: f.meta.cwd,
    recency: f.mtime,
  }));
}
