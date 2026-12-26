import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppConfig } from './config';
import { PROJECT_DIR_NAME } from './memory-config';
import { ResolvedProject, ResolvedSession } from './types';
import { canonicalPath, isPathWithin, safeJsonParse, sha1 } from './util';

/**
 * Project identity = a directory tree anchored by `.smemory/`.
 * Walk up from cwd looking for an existing `.smemory/`; if none exists, the cwd itself is the project root.
 * `excludeDir` skips a directory whose canonical path matches the global home (defense in depth when
 * SMARTER_MEMORY_HOME is customized to share the same path).
 */
export function findProjectRoot(cwd: string, excludeDir?: string): string {
  const start = canonicalPath(cwd);
  const excluded = excludeDir ? canonicalPath(excludeDir) : null;
  let dir = start;
  for (;;) {
    try {
      const candidate = path.join(dir, PROJECT_DIR_NAME);
      if ((!excluded || canonicalPath(candidate) !== excluded) && fs.existsSync(candidate)) {
        return dir;
      }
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

const SESSION_META_CHUNK_BYTES = 16 * 1024;
const SESSION_META_MAX_BYTES = 4 * 1024 * 1024;
const SESSION_META_MAX_LINES = 8;

function parseSessionMetaLine(line: string): SessionMeta | null {
  if (!line.trim()) return null;
  const rec = safeJsonParse<any>(line);
  if (!rec) return null;
  const p = rec.payload ?? rec;
  const id = p?.id ?? p?.session_id ?? rec.session_id;
  if (id && (rec.type === 'session_meta' || rec.type === undefined)) {
    return { session_id: String(id), cwd: typeof p.cwd === 'string' ? p.cwd : undefined };
  }
  return null;
}

/** Read the session_meta record (first lines) of a Codex rollout JSONL file, streaming past large header lines. */
export function readSessionMeta(file: string): SessionMeta | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const chunk = Buffer.alloc(SESSION_META_CHUNK_BYTES);
    let offset = 0;
    let carry = '';
    let linesChecked = 0;

    while (offset < SESSION_META_MAX_BYTES && linesChecked < SESSION_META_MAX_LINES) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (n <= 0) break;
      offset += n;
      carry += chunk.subarray(0, n).toString('utf8');

      let nl: number;
      while ((nl = carry.indexOf('\n')) >= 0 && linesChecked < SESSION_META_MAX_LINES) {
        const line = carry.slice(0, nl);
        carry = carry.slice(nl + 1);
        linesChecked++;
        const meta = parseSessionMetaLine(line);
        if (meta) return meta;
      }
    }

    if (linesChecked < SESSION_META_MAX_LINES && carry.trim()) {
      return parseSessionMetaLine(carry);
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
