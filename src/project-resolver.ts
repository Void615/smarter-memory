import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig } from './config';
import { ResolvedProject, ResolvedSession } from './types';
import { isPathWithin, safeJsonParse, sha1 } from './util';

export const DEFAULT_PROJECT_KEY = 'p_default';

interface StateDbInfo {
  db: DatabaseSync;
  file: string;
}

function findStateDbCandidates(codexHome: string): string[] {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(codexHome);
  } catch {
    return [];
  }
  const matched: Array<{ file: string; n: number }> = [];
  for (const name of entries) {
    const m = /^state_(\d+)\.sqlite$/.exec(name);
    if (m) matched.push({ file: path.join(codexHome, name), n: Number(m[1]) });
  }
  matched.sort((a, b) => b.n - a.n);
  return matched.map((m) => m.file);
}

function openReadOnly(file: string): DatabaseSync | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    // Touch the schema so corrupt/truncated files are rejected here (we then try the next candidate).
    db.prepare('SELECT name FROM sqlite_master LIMIT 1').get();
    return db;
  } catch {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    return null;
  }
}

function openStateDb(codexHome: string): StateDbInfo | null {
  for (const file of findStateDbCandidates(codexHome)) {
    const db = openReadOnly(file);
    if (db) return { db, file };
  }
  return null;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  try {
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name) as { name: string } | undefined;
    return !!row;
  } catch {
    return false;
  }
}

function tableColumns(db: DatabaseSync, name: string): string[] {
  try {
    const rows = db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  } catch {
    return [];
  }
}

function pickCol(cols: string[], candidates: string[]): string | null {
  const lower = new Map(cols.map((c) => [c.toLowerCase(), c]));
  for (const cand of candidates) {
    const hit = lower.get(cand.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

interface SessionMeta {
  session_id: string;
  cwd?: string;
  project_id?: string | null;
}

/** Read the session_meta record (first few JSONL lines) of a rollout file. */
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
      if (rec.type === 'session_meta' || rec.payload?.id || rec.id) {
        const p = rec.payload ?? rec;
        const id = p.id ?? p.session_id ?? rec.session_id;
        if (id) {
          return {
            session_id: String(id),
            cwd: p.cwd ?? rec.cwd,
            project_id: p.project_id ?? null,
          };
        }
      }
      // generic jsonl: {"role":..., "cwd":...} etc. — keep looking for a meta-ish line with id
      if (rec.session_id && !rec.role) {
        return { session_id: String(rec.session_id), cwd: rec.cwd };
      }
    }
  } catch {
    /* ignore */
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

function scanSessionFiles(codexHome: string): Array<ResolvedSession & { mtime: number; project_id?: string | null }> {
  const root = path.join(codexHome, 'sessions');
  const out: Array<ResolvedSession & { mtime: number; project_id?: string | null }> = [];
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 2000) {
    const dir = stack.pop()!;
    guard++;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        const meta = readSessionMeta(full);
        if (!meta) continue;
        out.push({
          session_id: meta.session_id,
          transcript_path: full,
          cwd: meta.cwd,
          recency: Math.floor(stat.mtimeMs),
          mtime: stat.mtimeMs,
          project_id: meta.project_id,
        });
      }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

export interface ResolveInput {
  cwd?: string;
  sessionId?: string;
}

export function resolveProject(input: ResolveInput, cfg: AppConfig): ResolvedProject {
  const cwd = input.cwd ? path.resolve(input.cwd) : undefined;
  const state = openStateDb(cfg.codexHome);
  let codexProjectId: string | null = null;
  let roots: string[] = [];
  let name: string | null = null;
  // A usable state DB is authoritative: when it maps nothing for this cwd we fall back to the
  // default project (never to a synthetic directory-derived project).
  let stateUsable = !!state;

  if (state) {
    const { db } = state;
    try {
      const hasThreads = tableExists(db, 'threads');
      const hasRoots = tableExists(db, 'project_roots');
      const hasProjects = tableExists(db, 'projects');

      if (input.sessionId && hasThreads) {
        const cols = tableColumns(db, 'threads');
        const idCol = pickCol(cols, ['id', 'thread_id', 'session_id']);
        const projCol = pickCol(cols, ['project_id', 'projectId']);
        if (idCol && projCol) {
          const row = db.prepare(`SELECT * FROM threads WHERE ${idCol} = ? LIMIT 1`).get(input.sessionId) as
            | Record<string, unknown>
            | undefined;
          if (row && row[projCol] !== null && row[projCol] !== undefined && String(row[projCol]) !== '') {
            codexProjectId = String(row[projCol]);
          }
        }
      }

      if (!codexProjectId && cwd && hasRoots) {
        const rcols = tableColumns(db, 'project_roots');
        const projCol = pickCol(rcols, ['project_id', 'projectId']);
        const rootCol = pickCol(rcols, ['root_path', 'path', 'root', 'cwd', 'directory']);
        if (projCol && rootCol) {
          const rows = db.prepare(`SELECT * FROM project_roots`).all() as Array<Record<string, unknown>>;
          let bestLen = -1;
          for (const row of rows) {
            const rp = row[rootCol];
            if (typeof rp !== 'string' || !rp) continue;
            if (isPathWithin(cwd, rp) && rp.length > bestLen) {
              bestLen = rp.length;
              codexProjectId = row[projCol] !== null && row[projCol] !== undefined ? String(row[projCol]) : null;
            }
          }
        }
      }

      if (codexProjectId) {
        if (hasRoots) {
          const rcols = tableColumns(db, 'project_roots');
          const projCol = pickCol(rcols, ['project_id', 'projectId']);
          const rootCol = pickCol(rcols, ['root_path', 'path', 'root', 'cwd', 'directory']);
          if (projCol && rootCol) {
            const rows = db.prepare(`SELECT * FROM project_roots WHERE ${projCol} = ?`).all(codexProjectId) as Array<
              Record<string, unknown>
            >;
            roots = rows
              .map((r) => r[rootCol])
              .filter((v): v is string => typeof v === 'string' && v.length > 0)
              .map((r) => path.resolve(r));
          }
        }
        if (hasProjects) {
          const pcols = tableColumns(db, 'projects');
          const idCol = pickCol(pcols, ['id', 'project_id']);
          const nameCol = pickCol(pcols, ['name', 'title', 'display_name']);
          if (idCol && nameCol) {
            const row = db.prepare(`SELECT * FROM projects WHERE ${idCol} = ? LIMIT 1`).get(codexProjectId) as
              | Record<string, unknown>
              | undefined;
            if (row && typeof row[nameCol] === 'string' && (row[nameCol] as string).trim()) {
              name = (row[nameCol] as string).trim();
            }
          }
        }
        const derivedName = name || (roots[0] ? path.basename(roots[0]) : path.basename(cwd || 'project'));
        return {
          project_key: `p_${sha1(codexProjectId).slice(0, 10)}`,
          codex_project_id: codexProjectId,
          name: derivedName,
          roots,
        };
      }
    } catch {
      stateUsable = false; // schema unreadable → try the JSONL directory scan below
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  // Fallback: JSONL directory scan, only when no usable state DB exists.
  if (!stateUsable && cwd) {
    const scanned = scanSessionFiles(cfg.codexHome);
    for (const s of scanned) {
      if (s.cwd && isPathWithin(cwd, s.cwd)) {
        // Use the longest matching meta cwd as a synthetic project identity.
        const root = path.resolve(s.cwd);
        return {
          project_key: `p_${sha1(root).slice(0, 10)}`,
          codex_project_id: null,
          name: path.basename(root),
          roots: [root],
        };
      }
    }
  }

  return { project_key: DEFAULT_PROJECT_KEY, codex_project_id: null, name: 'default', roots: [] };
}

export function listRecentSessions(project: ResolvedProject, k: number, cfg: AppConfig): ResolvedSession[] {
  const out = new Map<string, ResolvedSession>();
  const state = openStateDb(cfg.codexHome);
  // The state DB is authoritative when usable: threads NOT belonging to this project must never
  // leak in through the JSONL scan below.
  let stateUsable = !!state;

  if (state) {
    const { db } = state;
    try {
      if (tableExists(db, 'threads')) {
        const cols = tableColumns(db, 'threads');
        const idCol = pickCol(cols, ['id', 'thread_id', 'session_id']);
        const projCol = pickCol(cols, ['project_id', 'projectId']);
        const cwdCol = pickCol(cols, ['cwd']);
        const rolloutCol = pickCol(cols, ['rollout_path', 'rollout_file', 'path', 'transcript_path']);
        const recencyCol = pickCol(cols, [
          'recency_at_ms',
          'recency',
          'updated_at_ms',
          'updated_at',
          'created_at_ms',
        ]);
        const archivedCol = pickCol(cols, ['archived', 'is_archived', 'archived_at']);

        if (idCol) {
          const clauses: string[] = [];
          const params: unknown[] = [];
          if (project.codex_project_id && projCol) {
            clauses.push(`${projCol} = ?`);
            params.push(project.codex_project_id);
          } else if (projCol) {
            if (tableExists(db, 'project_roots')) {
              clauses.push(
                `(${projCol} IS NULL OR ${projCol} = '' OR ${projCol} NOT IN (SELECT DISTINCT project_id FROM project_roots))`,
              );
            } else {
              clauses.push(`(${projCol} IS NULL OR ${projCol} = '')`);
            }
          }
          if (archivedCol) clauses.push(`(${archivedCol} IS NULL OR ${archivedCol} = 0)`);
          const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
          const order = recencyCol ? `ORDER BY ${recencyCol} DESC` : '';
          const rows = db
            .prepare(`SELECT * FROM threads ${where} ${order} LIMIT ?`)
            .all(...(params as any[]), k * 2) as Array<Record<string, unknown>>;
          for (const row of rows) {
            const sid = row[idCol];
            if (sid === null || sid === undefined) continue;
            let transcript = rolloutCol ? row[rolloutCol] : null;
            if (typeof transcript === 'string' && transcript.length) {
              transcript = path.isAbsolute(transcript) ? transcript : path.resolve(cfg.codexHome, transcript);
              if (!fs.existsSync(transcript as string)) continue;
              out.set(String(sid), {
                session_id: String(sid),
                transcript_path: transcript as string,
                cwd: cwdCol && typeof row[cwdCol] === 'string' ? (row[cwdCol] as string) : undefined,
                recency: recencyCol && typeof row[recencyCol] === 'number' ? (row[recencyCol] as number) : undefined,
              });
            }
          }
        }
      }
    } catch {
      stateUsable = false; // fall through to scan
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  if (!stateUsable) {
    const scanned = scanSessionFiles(cfg.codexHome);
    for (const s of scanned) {
      if (out.size >= k) break;
      if (out.has(s.session_id)) continue;
      let match = false;
      if (project.roots.length > 0) {
        match = !!s.cwd && project.roots.some((r) => isPathWithin(s.cwd!, r));
      } else if (project.project_key === DEFAULT_PROJECT_KEY) {
        match = true;
      }
      if (match) {
        out.set(s.session_id, {
          session_id: s.session_id,
          transcript_path: s.transcript_path,
          cwd: s.cwd,
          recency: s.recency,
        });
      }
    }
  }

  const list = Array.from(out.values());
  list.sort((a, b) => (b.recency ?? 0) - (a.recency ?? 0));
  return list.slice(0, k);
}