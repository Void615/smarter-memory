import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema';
import {
  ItemRecord,
  ItemStatus,
  MetricsSummary,
  Protection,
  ResolvedProject,
  RevisionRecord,
  SourceInfo,
} from '../types';
import { sessionKey, UNKNOWN_SOURCE_KEY } from '../session-key';
import { ensureDir, nowMs, randomId, safeJsonParse } from '../util';

export interface SessionRecord {
  session_key: string;
  session_id: string;
  source_key: string;
  project_key: string;
  cwd: string | null;
  transcript_path: string | null;
  transcript_hash: string | null;
  deposit_count: number;
  first_deposited_at: number;
  last_deposited_at: number;
}

function parseSessionKeys(raw: unknown): string[] {
  const parsed = typeof raw === 'string' ? safeJsonParse<unknown>(raw) : raw;
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
}

export interface JobRecord {
  id: number;
  kind: string;
  project_key: string | null;
  session_id: string | null;
  payload: string;
  status: string;
  attempts: number;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface CreateItemInput {
  id?: string;
  project_key: string;
  page: string;
  title: string;
  fields: Record<string, string>;
  status?: ItemStatus;
  protection?: Protection;
  source: string;
  reason?: string;
  session_id?: string | null;
  session_keys?: string[];
  action?: string;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    ensureDir(path.dirname(dbPath));
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec('PRAGMA synchronous=NORMAL;');
    this.migrate();
  }

  private columnExists(table: string, column: string): boolean {
    try {
      const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      return rows.some((r) => r.name === column);
    } catch {
      return false;
    }
  }

  private migrate(): void {
    const hasMeta = Boolean(
      this.db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).get(),
    );
    const current = hasMeta ? this.getMeta('schema_version') : null;
    if (current === '2') {
      // v2 sessions were keyed by raw host ID and cannot be mapped to a source key: keep them aside
      // and rebuild progress. Items and revision history remain intact.
      if (!this.columnExists('sessions', 'session_key')) {
        try {
          this.db.exec('ALTER TABLE sessions RENAME TO legacy_v2_sessions');
        } catch {
          /* table may not exist */
        }
      }
      if (this.columnExists('revisions', 'session_keys') === false) {
        try {
          this.db.exec(`ALTER TABLE revisions ADD COLUMN session_keys TEXT NOT NULL DEFAULT '[]'`);
        } catch {
          /* table may not exist */
        }
      }
    } else if (current && current !== String(SCHEMA_VERSION)) {
      // Older schema (v1: category/content/triggers): keep renamed copies, then start fresh.
      for (const t of ['items', 'revisions', 'pushes', 'md_files', 'sessions', 'jobs']) {
        try {
          this.db.exec(`ALTER TABLE ${t} RENAME TO legacy_v${current}_${t}`);
        } catch {
          /* table may not exist */
        }
      }
    }
    this.db.exec(SCHEMA_SQL);
    // Retired TUI completion markers must not leak into the shared setup workflow or status output.
    this.db.prepare("DELETE FROM meta WHERE key LIKE 'onboarding_%'").run();
    if (!current || current !== String(SCHEMA_VERSION)) this.setMeta('schema_version', String(SCHEMA_VERSION));
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- meta
  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  // ------------------------------------------------------------ projects
  upsertProject(p: ResolvedProject): void {
    const now = nowMs();
    this.db
      .prepare(
        `INSERT INTO projects(project_key, name, roots, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_key) DO UPDATE SET
           name = excluded.name,
           roots = excluded.roots,
           updated_at = excluded.updated_at`,
      )
      .run(p.project_key, p.name, JSON.stringify(p.roots), now, now);
  }

  getProject(projectKey: string): ResolvedProject | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE project_key = ?').get(projectKey) as
      | { project_key: string; name: string; roots: string }
      | undefined;
    if (!row) return null;
    return {
      project_key: row.project_key,
      name: row.name,
      roots: safeJsonParse<string[]>(row.roots) ?? [],
    };
  }

  listProjects(): ResolvedProject[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY project_key').all() as Array<{
      project_key: string;
      name: string;
      roots: string;
    }>;
    return rows.map((r) => ({
      project_key: r.project_key,
      name: r.name,
      roots: safeJsonParse<string[]>(r.roots) ?? [],
    }));
  }

  // --------------------------------------------------------------- items
  private rowToItem(row: any): ItemRecord {
    const parsed = safeJsonParse<Record<string, string>>(row.fields);
    return {
      id: row.id,
      project_key: row.project_key,
      page: row.page,
      title: row.title,
      fields: parsed && typeof parsed === 'object' ? parsed : {},
      status: row.status,
      protection: row.protection,
      version: row.version,
      use_count: row.use_count,
      last_used_at: row.last_used_at ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      invalidated_at: row.invalidated_at ?? null,
      invalidated_reason: row.invalidated_reason ?? null,
    };
  }

  createItem(input: CreateItemInput): ItemRecord {
    const now = nowMs();
    const id = input.id || randomId('itm');
    const status = input.status ?? 'active';
    this.db
      .prepare(
        `INSERT INTO items(id, project_key, page, title, fields, status, protection, version, use_count, last_used_at, created_at, updated_at, invalidated_at, invalidated_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.project_key,
        input.page,
        input.title,
        JSON.stringify(input.fields ?? {}),
        status,
        input.protection ?? 0,
        now,
        now,
        status === 'invalidated' ? now : null,
        status === 'invalidated' ? (input.reason ?? null) : null,
      );
    const item = this.getItem(id)!;
    this.addRevision({
      item_id: id,
      project_key: input.project_key,
      action: input.action ?? (status === 'invalidated' ? 'invalidate' : 'create'),
      before: null,
      after: item,
      reason: input.reason ?? null,
      session_id: input.session_id ?? null,
      session_keys: input.session_keys ?? [],
      source: input.source,
    });
    return item;
  }

  getItem(id: string): ItemRecord | null {
    const row = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id);
    return row ? this.rowToItem(row) : null;
  }

  listItems(
    projectKey: string,
    opts: { page?: string; includeInvalidated?: boolean } = {},
  ): ItemRecord[] {
    const clauses = ['project_key = ?'];
    const params: unknown[] = [projectKey];
    if (opts.page) {
      clauses.push('page = ?');
      params.push(opts.page);
    }
    if (!opts.includeInvalidated) clauses.push(`status = 'active'`);
    const rows = this.db
      .prepare(`SELECT * FROM items WHERE ${clauses.join(' AND ')} ORDER BY page, updated_at DESC, id`)
      .all(...(params as any[]));
    return rows.map((r) => this.rowToItem(r));
  }

  updateItem(
    id: string,
    patch: {
      title?: string;
      fields?: Record<string, string>;
      status?: ItemStatus;
      protection?: number;
      invalidated_reason?: string | null;
      invalidated_at?: number | null;
      bumpVersion?: boolean;
      session_id?: string | null;
      session_keys?: string[];
      source: string;
      action: string;
      reason?: string | null;
    },
  ): ItemRecord | null {
    const before = this.getItem(id);
    if (!before) return null;
    const now = nowMs();
    const nextTitle = patch.title ?? before.title;
    const nextFields = patch.fields ?? before.fields;
    const nextStatus = patch.status ?? before.status;
    const nextProtection = Math.max(before.protection, patch.protection ?? before.protection);
    const nextVersion = patch.bumpVersion === false ? before.version : before.version + 1;
    const nextInvalidatedAt =
      nextStatus === 'invalidated' ? (patch.invalidated_at ?? before.invalidated_at ?? now) : null;
    const nextInvalidatedReason =
      nextStatus === 'invalidated'
        ? (patch.invalidated_reason ?? before.invalidated_reason ?? patch.reason ?? null)
        : null;

    this.db
      .prepare(
        `UPDATE items SET title = ?, fields = ?, status = ?, protection = ?, version = ?,
           updated_at = ?, invalidated_at = ?, invalidated_reason = ? WHERE id = ?`,
      )
      .run(
        nextTitle,
        JSON.stringify(nextFields),
        nextStatus,
        nextProtection,
        nextVersion,
        now,
        nextInvalidatedAt,
        nextInvalidatedReason,
        id,
      );
    const after = this.getItem(id)!;
    this.addRevision({
      item_id: id,
      project_key: before.project_key,
      action: patch.action,
      before,
      after,
      reason: patch.reason ?? null,
      session_id: patch.session_id ?? null,
      session_keys: patch.session_keys ?? [],
      source: patch.source,
    });
    return after;
  }

  markItemUsed(id: string): void {
    this.db
      .prepare('UPDATE items SET use_count = use_count + 1, last_used_at = ? WHERE id = ?')
      .run(nowMs(), id);
  }

  deleteProjectData(projectKey: string): { items: number } {
    const items = this.listItems(projectKey, { includeInvalidated: true }).length;
    this.db.prepare('DELETE FROM revisions WHERE project_key = ?').run(projectKey);
    this.db.prepare('DELETE FROM sessions WHERE project_key = ?').run(projectKey);
    this.db.prepare('DELETE FROM items WHERE project_key = ?').run(projectKey);
    this.db.prepare('DELETE FROM jobs WHERE project_key = ?').run(projectKey);
    for (const key of ['dream_last_run_at', 'dream_last_revision_id', 'dream_last_pinned_hash', 'dream_last_wiki_hash', 'dream_last_summary']) {
      this.deleteMeta(key);
    }
    const activationKeys = this.db
      .prepare(`SELECT key FROM meta WHERE key LIKE 'source_activation:%'`)
      .all() as Array<{ key: string }>;
    for (const entry of activationKeys) this.deleteMeta(entry.key);
    return { items };
  }

  latestRevisionId(projectKey: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM revisions WHERE project_key = ?')
      .get(projectKey) as { max_id: number } | undefined;
    return Number(row?.max_id ?? 0);
  }

  // ----------------------------------------------------------- revisions
  addRevision(input: {
    item_id: string;
    project_key: string;
    action: string;
    before: ItemRecord | null;
    after: ItemRecord | null;
    reason: string | null;
    session_id: string | null;
    session_keys?: string[];
    source: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO revisions(item_id, project_key, action, before_json, after_json, reason, session_id, session_keys, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.item_id,
        input.project_key,
        input.action,
        input.before ? JSON.stringify(input.before) : null,
        input.after ? JSON.stringify(input.after) : null,
        input.reason,
        input.session_id,
        JSON.stringify(input.session_keys ?? []),
        input.source,
        nowMs(),
      );
  }

  listRevisions(itemId: string): RevisionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM revisions WHERE item_id = ? ORDER BY id ASC')
      .all(itemId) as any[];
    return rows.map((r) => ({ ...r, session_keys: parseSessionKeys(r.session_keys) }));
  }

  /** Source-qualified session keys of every candidate session in the batch that produced this revision. */
  revisionSources(revisionId: number): string[] {
    const row = this.db.prepare('SELECT session_keys FROM revisions WHERE id = ?').get(revisionId) as
      | { session_keys: string }
      | undefined;
    return row ? parseSessionKeys(row.session_keys) : [];
  }

  latestSource(itemId: string): SourceInfo {
    const rows = this.db
      .prepare(
        `SELECT session_id, source, created_at, action FROM revisions WHERE item_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .all(itemId) as any[];
    const r = rows[0];
    if (!r) return { session_id: null, source: 'unknown', created_at: 0, action: 'create' };
    return {
      session_id: r.session_id ?? null,
      source: r.source,
      created_at: r.created_at,
      action: r.action,
    };
  }

  // ------------------------------------------------------------ sessions
  getSession(sessionKey: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_key = ?').get(sessionKey) as
      | SessionRecord
      | undefined;
    return row ? { ...row } : null;
  }

  recordSession(input: {
    session_id: string;
    source_key?: string;
    project_key: string;
    cwd?: string;
    transcript_path?: string;
    transcript_hash: string;
  }): void {
    const now = nowMs();
    const sourceKey = input.source_key ?? UNKNOWN_SOURCE_KEY;
    const key = sessionKey({ sourceKey, sessionId: input.session_id });
    this.db
      .prepare(
        `INSERT INTO sessions(session_key, session_id, source_key, project_key, cwd, transcript_path, transcript_hash, deposit_count, first_deposited_at, last_deposited_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(session_key) DO UPDATE SET
           session_id = excluded.session_id,
           source_key = excluded.source_key,
           project_key = excluded.project_key,
           cwd = excluded.cwd,
           transcript_path = excluded.transcript_path,
           transcript_hash = excluded.transcript_hash,
           deposit_count = sessions.deposit_count + 1,
           last_deposited_at = excluded.last_deposited_at`,
      )
      .run(
        key,
        input.session_id,
        sourceKey,
        input.project_key,
        input.cwd ?? null,
        input.transcript_path ?? null,
        input.transcript_hash,
        now,
        now,
      );
  }

  hasSessionHash(sessionKey: string, hash: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM sessions WHERE session_key = ? AND transcript_hash = ?')
      .get(sessionKey, hash) as { ok: number } | undefined;
    return !!row;
  }

  /** Processed transcript hashes keyed by source-qualified session key. */
  listSessionHashes(projectKey: string): Record<string, string> {
    const rows = this.db
      .prepare('SELECT session_key, transcript_hash FROM sessions WHERE project_key = ?')
      .all(projectKey) as Array<{ session_key: string; transcript_hash: string | null }>;
    const out: Record<string, string> = {};
    for (const row of rows) {
      if (row.transcript_hash) out[row.session_key] = row.transcript_hash;
    }
    return out;
  }

  // ---------------------------------------------------------------- jobs
  enqueueJob(
    kind: string,
    projectKey: string | null,
    sessionId: string | null,
    payload: Record<string, unknown>,
  ): { id: number } | null {
    if (sessionId) {
      const dup = this.db
        .prepare(
          `SELECT id FROM jobs WHERE kind = ? AND session_id = ? AND status IN ('queued','running') LIMIT 1`,
        )
        .get(kind, sessionId) as { id: number } | undefined;
      if (dup) return null;
    } else {
      const dup = this.db
        .prepare(
          `SELECT id FROM jobs WHERE kind = ? AND project_key IS ? AND session_id IS NULL AND status IN ('queued','running') LIMIT 1`,
        )
        .get(kind, projectKey) as { id: number } | undefined;
      if (dup) return null;
    }
    const info = this.db
      .prepare(
        `INSERT INTO jobs(kind, project_key, session_id, payload, status, attempts, created_at) VALUES (?, ?, ?, ?, 'queued', 0, ?)`,
      )
      .run(kind, projectKey, sessionId, JSON.stringify(payload), nowMs());
    return { id: Number(info.lastInsertRowid) };
  }

  claimNextQueuedJob(): JobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY id ASC LIMIT 1`)
      .get() as JobRecord | undefined;
    if (!row) return null;
    this.db
      .prepare(`UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = ? WHERE id = ?`)
      .run(nowMs(), row.id);
    return { ...row, status: 'running', attempts: row.attempts + 1 };
  }

  updateJob(
    id: number,
    patch: { status?: string; error?: string | null; finished_at?: number | null; payload?: string },
  ): void {
    const current = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRecord | undefined;
    if (!current) return;
    this.db
      .prepare(`UPDATE jobs SET status = ?, error = ?, payload = ?, finished_at = ? WHERE id = ?`)
      .run(
        patch.status ?? current.status,
        patch.error !== undefined ? patch.error : current.error,
        patch.payload ?? current.payload,
        patch.finished_at !== undefined ? patch.finished_at : current.finished_at,
        id,
      );
  }

  countQueuedJobs(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'`).get() as {
      n: number;
    };
    return row.n;
  }

  countRunningJobs(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'`).get() as {
      n: number;
    };
    return row.n;
  }

  resetInterruptedJobs(): number {
    const info = this.db.prepare(`UPDATE jobs SET status = 'queued' WHERE status = 'running'`).run();
    return Number(info.changes ?? 0);
  }

  /** Most recent jobs for a project (any status), newest first — used by status and setup history. */
  listRecentJobs(projectKey: string, limit = 20): JobRecord[] {
    const n = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    return this.db
      .prepare('SELECT * FROM jobs WHERE project_key = ? ORDER BY id DESC LIMIT ?')
      .all(projectKey, n) as unknown as JobRecord[];
  }

  recordCompletedJob(
    kind: string,
    projectKey: string,
    payload: Record<string, unknown>,
    result: Record<string, unknown>,
    error: string | null = null,
    opts: {
      started_at?: number;
      finished_at?: number;
      session_id?: string | null;
      status?: string;
    } = {},
  ): number {
    const now = nowMs();
    const finishedAt = opts.finished_at ?? now;
    const startedAt = opts.started_at ?? finishedAt;
    const status = opts.status ?? (error ? 'failed' : 'done');
    const info = this.db
      .prepare(
        `INSERT INTO jobs(kind, project_key, session_id, payload, status, attempts, error, created_at, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(
        kind,
        projectKey,
        opts.session_id ?? null,
        JSON.stringify({ ...payload, result }),
        status,
        error,
        startedAt,
        startedAt,
        finishedAt,
      );
    return Number(info.lastInsertRowid);
  }

  // ------------------------------------------------------------- metrics
  addMetric(
    kind: string,
    input: {
      project_key?: string | null;
      tokens_in?: number;
      tokens_out?: number;
      latency_ms?: number;
      detail?: Record<string, unknown>;
    } = {},
  ): void {
    this.db
      .prepare(
        'INSERT INTO metrics(kind, project_key, tokens_in, tokens_out, latency_ms, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        kind,
        input.project_key ?? null,
        input.tokens_in ?? 0,
        input.tokens_out ?? 0,
        input.latency_ms ?? 0,
        JSON.stringify(input.detail ?? {}),
        nowMs(),
      );
  }

  summaryMetrics(): MetricsSummary {
    const rows = this.db
      .prepare(
        `SELECT kind, COUNT(*) AS count, COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out, COALESCE(SUM(latency_ms),0) AS latency_ms
         FROM metrics GROUP BY kind`,
      )
      .all() as Array<{
      kind: string;
      count: number;
      tokens_in: number;
      tokens_out: number;
      latency_ms: number;
    }>;
    const byKind: MetricsSummary['by_kind'] = {};
    for (const r of rows) {
      byKind[r.kind] = {
        count: r.count,
        tokens_in: r.tokens_in,
        tokens_out: r.tokens_out,
        latency_ms: r.latency_ms,
      };
    }
    const hookRows = this.db
      .prepare(`SELECT detail FROM metrics WHERE kind = 'hook'`)
      .all() as Array<{ detail: string }>;
    let hookHits = 0;
    for (const r of hookRows) {
      const d = safeJsonParse<{ hit?: boolean }>(r.detail);
      if (d?.hit) hookHits++;
    }
    const llm = byKind['llm_call'] ?? { count: 0, tokens_in: 0, tokens_out: 0, latency_ms: 0 };
    return {
      llm_calls: llm.count,
      llm_tokens_in: llm.tokens_in,
      llm_tokens_out: llm.tokens_out,
      hooks: byKind['hook']?.count ?? 0,
      hook_hits: hookHits,
      searches: byKind['search']?.count ?? 0,
      deposits: byKind['deposit']?.count ?? 0,
      deposit_skipped: byKind['deposit_skipped']?.count ?? 0,
      job_errors: byKind['job_error']?.count ?? 0,
      markdown_human_edits: 0,
      mutations: byKind['mutation']?.count ?? 0,
      by_kind: byKind,
    };
  }

  // --------------------------------------------------------------- stats
  totals(): { active: number; invalidated: number; revisions: number } {
    const a = this.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE status = 'active'`).get() as {
      n: number;
    };
    const i = this.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE status = 'invalidated'`).get() as {
      n: number;
    };
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM revisions').get() as { n: number };
    return { active: a.n, invalidated: i.n, revisions: r.n };
  }

  /** Per-page active/invalidated counts for one project (pages with no items are not included). */
  pageCounts(projectKey: string): Record<string, { active: number; invalidated: number }> {
    const out: Record<string, { active: number; invalidated: number }> = {};
    const rows = this.db
      .prepare(`SELECT page, status, COUNT(*) AS n FROM items WHERE project_key = ? GROUP BY page, status`)
      .all(projectKey) as Array<{ page: string; status: string; n: number }>;
    for (const r of rows) {
      if (!out[r.page]) out[r.page] = { active: 0, invalidated: 0 };
      if (r.status === 'active') out[r.page].active = r.n;
      else out[r.page].invalidated = r.n;
    }
    return out;
  }
}

export function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}