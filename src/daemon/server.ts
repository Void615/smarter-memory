import * as fs from 'node:fs';
import * as net from 'node:net';
import { resolveCodexProvider } from '../codex-config';
import { AppConfig } from '../config';
import { handlePostToolUse, handlePreToolUse, handleSessionStart, handleUserPromptSubmit } from '../consume/push';
import { searchMemory } from '../consume/search';
import { depositSessions } from '../deposit/engine';
import { createRunner } from '../llm';
import { LLMRunner } from '../llm/runner';
import { syncAllMarkdown, writeAllMarkdown, projectMarkdownDir, markdownPath } from '../markdown';
import { listRecentSessions, resolveProject } from '../project-resolver';
import { DaemonRequest, DaemonResponse, OnboardingPlan, OnboardingStatus, StatusResult } from '../protocol';
import { Store, JobRecord } from '../store/store';
import {
  CATEGORIES,
  Category,
  HookEvent,
  HookOutcome,
  ResolvedProject,
  ResolvedSession,
  SearchResult,
  Triggers,
} from '../types';
import { clip, ensureDir, iso, nowMs, safeJsonParse, sleep } from '../util';

export class DaemonServer {
  private server: net.Server | null = null;
  private startedAt = nowMs();
  private idleTimer: NodeJS.Timeout | null = null;
  private workerRunning = false;
  private lastEnqueueAt = 0;
  private shuttingDown = false;
  private drainWaiters: Array<() => void> = [];
  private knownProjects = new Set<string>();
  private lastHookServerMs: number[] = [];

  constructor(
    private cfg: AppConfig,
    private store: Store,
    private runner: LLMRunner,
  ) {}

  // -------------------------------------------------------------- logging
  log(message: string): void {
    try {
      ensureDir(this.cfg.home);
      try {
        const st = fs.statSync(this.cfg.logPath);
        if (st.size > 512 * 1024) fs.truncateSync(this.cfg.logPath, 0);
      } catch {
        /* ignore */
      }
      fs.appendFileSync(this.cfg.logPath, `${iso(nowMs())} [${process.pid}] ${message}\n`);
    } catch {
      /* never crash on logging */
    }
  }

  // ------------------------------------------------------------- lifecycle
  listen(): Promise<boolean> {
    ensureDir(this.cfg.home);
    return new Promise((resolve) => {
      const server = net.createServer((sock) => this.handleConnection(sock));
      server.once('error', (err: NodeJS.ErrnoException) => {
        this.log(`listen error: ${err.code ?? ''} ${err.message}`);
        resolve(false);
      });
      server.listen(this.cfg.socketPath, () => {
        try {
          fs.chmodSync(this.cfg.socketPath, 0o600);
        } catch {
          /* ignore */
        }
        this.server = server;
        this.log(`daemon listening pid=${process.pid} socket=${this.cfg.socketPath}`);
        resolve(true);
      });
    });
  }

  async startBackgroundWork(): Promise<void> {
    const recovered = this.store.resetInterruptedJobs();
    if (recovered > 0) this.log(`recovered ${recovered} interrupted job(s)`);
    this.drainSpool();
    if (this.store.countQueuedJobs() > 0) this.kickWorker();
    this.touch();
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.shuttingDown) return;
    this.idleTimer = setTimeout(() => this.onIdle(), this.cfg.idleTimeoutMs);
  }

  private onIdle(): void {
    if (this.shuttingDown) return;
    if (this.workerRunning || this.store.countQueuedJobs() > 0 || this.drainWaiters.length > 0) {
      this.touch();
      return;
    }
    void this.shutdown('idle_timeout');
  }

  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.log(`shutdown (${reason})`);
    try {
      this.server?.close();
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(this.cfg.socketPath);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(this.cfg.pidPath);
    } catch {
      /* ignore */
    }
    this.store.close();
    for (const w of this.drainWaiters.splice(0)) w();
    setTimeout(() => process.exit(0), 10);
  }

  // ---------------------------------------------------------- connections
  private handleConnection(sock: net.Socket): void {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let req: DaemonRequest;
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        this.handleOne(req)
          .then((result) => {
            const resp: DaemonResponse = { id: req.id, ok: true, result };
            try {
              sock.write(JSON.stringify(resp) + '\n');
            } catch {
              /* ignore */
            }
          })
          .catch((err: any) => {
            const resp: DaemonResponse = {
              id: req.id,
              ok: false,
              error: { code: err?.code ?? 'ERROR', message: String(err?.message ?? err) },
            };
            try {
              sock.write(JSON.stringify(resp) + '\n');
            } catch {
              /* ignore */
            }
          });
      }
    });
    sock.on('error', () => {
      /* ignore broken pipes */
    });
  }

  private async handleOne(req: DaemonRequest): Promise<unknown> {
    this.touch();
    const params = req.params ?? {};
    switch (req.method) {
      case 'ping':
        return { pong: true, pid: process.pid, uptime_ms: nowMs() - this.startedAt };
      case 'hook':
        return this.handleHook(params);
      case 'status':
        return this.handleStatus();
      case 'onboarding_status':
        return this.handleOnboardingStatus(params);
      case 'onboarding_plan':
        return this.handleOnboardingPlan(params);
      case 'onboarding_complete':
        return this.handleOnboardingComplete(params);
      case 'onboarding_reset':
        return this.handleOnboardingReset(params);
      case 'bootstrap':
        return this.handleBootstrap(params);
      case 'memory_search':
        return this.handleSearch(params);
      case 'memory_mutate':
        return this.handleMutate(params);
      case 'list_items':
        return this.handleListItems(params);
      case 'show_item':
        return this.handleShowItem(params);
      case 'clear_project':
        return this.handleClearProject(params);
      case 'sync_markdown':
        return this.handleSyncMarkdown(params);
      case 'metrics':
        return this.store.summaryMetrics();
      case 'drain':
        await this.drain();
        return { drained: true };
      case 'shutdown':
        setImmediate(() => void this.shutdown('rpc'));
        return { ok: true };
      default:
        throw Object.assign(new Error(`unknown method: ${req.method}`), { code: 'UNKNOWN_METHOD' });
    }
  }

  // ----------------------------------------------------------- project ops
  private ensureProject(project: ResolvedProject): ResolvedProject {
    if (!this.knownProjects.has(project.project_key)) {
      this.store.upsertProject(project);
      this.knownProjects.add(project.project_key);
    }
    return project;
  }

  private resolveProjectFromParams(params: Record<string, unknown>): ResolvedProject {
    const projectKey = typeof params.project_key === 'string' ? params.project_key : undefined;
    if (projectKey) {
      const existing = this.store.getProject(projectKey);
      if (existing) return existing;
    }
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
    const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
    const resolved = resolveProject({ cwd, sessionId }, this.cfg);
    return this.ensureProject(resolved);
  }

  // ------------------------------------------------------------------ hook
  private handleHook(params: Record<string, unknown>): unknown {
    const t0 = process.hrtime.bigint();
    const event = String(params.event ?? '') as HookEvent;
    const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
    const project = this.resolveProjectFromParams({ cwd, session_id: sessionId });

    let outcome: HookOutcome = { hit: false };
    if (event === 'SessionStart') {
      outcome = handleSessionStart(this.store, this.cfg, project, sessionId);
    } else if (event === 'UserPromptSubmit') {
      outcome = handleUserPromptSubmit(this.store, this.cfg, project, sessionId, params.prompt as string | undefined);
    } else if (event === 'PreToolUse') {
      outcome = handlePreToolUse(
        this.store,
        this.cfg,
        project,
        sessionId,
        params.tool_name as string | undefined,
        params.tool_input,
      );
    } else if (event === 'PostToolUse') {
      outcome = handlePostToolUse(
        this.store,
        this.cfg,
        project,
        sessionId,
        params.tool_name as string | undefined,
        params.tool_response,
      );
    } else if (event === 'Stop') {
      const transcriptPath = typeof params.transcript_path === 'string' ? params.transcript_path : undefined;
      const enqueued = this.store.enqueueJob('deposit', project.project_key, sessionId ?? null, {
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd,
      });
      if (enqueued) this.lastEnqueueAt = nowMs();
      this.kickWorker();
      outcome = { hit: false, note: enqueued ? 'enqueued' : 'deduped' };
    } else {
      outcome = { hit: false, note: 'unknown_event' };
    }

    const serverMs = Number(process.hrtime.bigint() - t0) / 1e6;
    this.lastHookServerMs.push(serverMs);
    if (this.lastHookServerMs.length > 200) this.lastHookServerMs.shift();
    this.store.addMetric('hook', {
      project_key: project.project_key,
      latency_ms: Math.round(serverMs * 1000) / 1000,
      detail: {
        event,
        hit: outcome.hit,
        items: outcome.items ?? [],
        note: outcome.note ?? null,
        session_id: sessionId ?? null,
      },
    });
    return {
      event,
      project_key: project.project_key,
      hit: outcome.hit,
      additionalContext: outcome.additionalContext,
      items: outcome.items ?? [],
      note: outcome.note,
      server_ms: Math.round(serverMs * 1000) / 1000,
    };
  }

  // --------------------------------------------------------------- status
  private handleStatus(): StatusResult {
    const projects = this.store.listProjects().map((p) => {
      try {
        syncAllMarkdown(this.store, this.cfg, p.project_key);
      } catch (e: any) {
        this.log(`sync markdown failed for ${p.project_key}: ${e?.message ?? e}`);
      }
      const files = CATEGORIES.map((c) => markdownPath(this.cfg, p.project_key, c)).filter((f) => fs.existsSync(f));
      return {
        project_key: p.project_key,
        name: p.name,
        roots: p.roots,
        counts: this.store.categoryCounts(p.project_key),
        markdown_files: files,
      };
    });
    return {
      daemon: {
        pid: process.pid,
        uptime_ms: nowMs() - this.startedAt,
        idle_timeout_ms: this.cfg.idleTimeoutMs,
        queued_jobs: this.store.countQueuedJobs(),
        running: this.workerRunning,
      },
      projects,
      totals: this.store.totals(),
      metrics: this.store.summaryMetrics(),
      llm: {
        mode: this.cfg.llmMode,
        codex_home: this.cfg.codexHome,
        codex_bin: this.cfg.codexBin,
        provider: resolveCodexProvider(this.cfg.codexHome, process.env),
      },
      onboarding: this.handleOnboardingStatus({}),
    };
  }

  // ------------------------------------------------------------ onboarding
  private handleOnboardingStatus(params: Record<string, unknown>): OnboardingStatus {
    const completedAt = this.store.getMeta('onboarding_completed_at');
    const version = this.store.getMeta('onboarding_version') || '1';
    const projectKey = this.store.getMeta('onboarding_project_key');
    const summaryRaw = this.store.getMeta('onboarding_summary');
    const summary = summaryRaw ? safeJsonParse<Record<string, unknown>>(summaryRaw) ?? {} : null;
    const status: OnboardingStatus = {
      completed: Boolean(completedAt),
      version,
      completed_at: completedAt,
      project_key: projectKey,
      summary,
    };
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
    if (cwd) {
      const project = resolveProject({ cwd }, this.cfg);
      const counts = this.store.categoryCounts(project.project_key);
      const totalActive = Object.values(counts).reduce((a, c) => a + c.active, 0);
      const totalInvalidated = Object.values(counts).reduce((a, c) => a + c.invalidated, 0);
      status.current_project = {
        project_key: project.project_key,
        name: project.name,
        counts,
        total_active: totalActive,
        total_invalidated: totalInvalidated,
      };
    }
    return status;
  }

  /** Read-only preview for the onboarding wizard: recent sessions + existing memory state. */
  private handleOnboardingPlan(params: Record<string, unknown>): OnboardingPlan {
    const kRaw = Number(params.k ?? this.cfg.defaultK);
    const k = Math.max(1, Math.min(50, Number.isFinite(kRaw) ? Math.floor(kRaw) : this.cfg.defaultK));
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
    const project = resolveProject({ cwd }, this.cfg);
    const sessions = listRecentSessions(project, k, this.cfg).map((s) => ({
      session_id: s.session_id,
      cwd: s.cwd ?? null,
      transcript_path: s.transcript_path,
      recency: s.recency ?? null,
      already_deposited: Boolean(this.store.getSession(s.session_id)),
    }));
    const counts = this.store.categoryCounts(project.project_key);
    const existingActive = Object.values(counts).reduce((a, c) => a + c.active, 0);
    const existingInvalidated = Object.values(counts).reduce((a, c) => a + c.invalidated, 0);
    return {
      project: { project_key: project.project_key, name: project.name, roots: project.roots },
      sessions,
      existing_active: existingActive,
      existing_invalidated: existingInvalidated,
      k,
    };
  }

  private handleOnboardingComplete(params: Record<string, unknown>): OnboardingStatus {
    const nowIso = new Date().toISOString();
    this.store.setMeta('onboarding_completed_at', nowIso);
    this.store.setMeta('onboarding_version', '1');
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
    let projectKey: string | null = null;
    if (cwd) {
      const project = resolveProject({ cwd }, this.cfg);
      projectKey = project.project_key;
      this.store.setMeta('onboarding_project_key', projectKey);
    }
    if (params.summary && typeof params.summary === 'object') {
      this.store.setMeta('onboarding_summary', JSON.stringify(params.summary).slice(0, 4000));
    }
    this.store.addMetric('onboarding', {
      project_key: projectKey,
      detail: { action: 'complete', skipped: Boolean((params.summary as any)?.skipped) },
    });
    return this.handleOnboardingStatus(params);
  }

  private handleOnboardingReset(params: Record<string, unknown>): OnboardingStatus {
    for (const key of ['onboarding_completed_at', 'onboarding_version', 'onboarding_project_key', 'onboarding_summary']) {
      this.store.deleteMeta(key);
    }
    this.store.addMetric('onboarding', {
      project_key: typeof params.project_key === 'string' ? params.project_key : null,
      detail: { action: 'reset' },
    });
    return this.handleOnboardingStatus(params);
  }

  // ------------------------------------------------------------- bootstrap
  private async handleBootstrap(params: Record<string, unknown>): Promise<unknown> {
    const kRaw = Number(params.k ?? this.cfg.defaultK);
    const k = Math.max(1, Math.min(50, Number.isFinite(kRaw) ? Math.floor(kRaw) : this.cfg.defaultK));
    const project = this.resolveProjectFromParams(params);
    const sessions = listRecentSessions(project, k, this.cfg);
    const summary = await depositSessions(this.store, this.runner, this.cfg, {
      projectKey: project.project_key,
      sessions,
      kind: 'bootstrap',
    });
    return { ...summary, project: { project_key: project.project_key, name: project.name } };
  }

  // ---------------------------------------------------------------- search
  private async handleSearch(params: Record<string, unknown>): Promise<SearchResult> {
    const project = this.resolveProjectFromParams(params);
    const query = typeof params.query === 'string' ? params.query : '';
    if (!query.trim()) throw Object.assign(new Error('query is required'), { code: 'INVALID_ARGUMENT' });
    const limit = params.limit !== undefined ? Number(params.limit) : undefined;
    return searchMemory(this.store, this.runner, this.cfg, {
      projectKey: project.project_key,
      query,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
  }

  // ---------------------------------------------------------------- mutate
  private handleMutate(params: Record<string, unknown>): unknown {
    const itemId = typeof params.item_id === 'string' ? params.item_id : '';
    const action = String(params.action ?? '');
    const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : 'manual mutation';
    if (!itemId) throw Object.assign(new Error('item_id is required'), { code: 'INVALID_ARGUMENT' });
    if (action !== 'update' && action !== 'invalidate') {
      throw Object.assign(new Error(`unsupported action: ${action}`), { code: 'INVALID_ARGUMENT' });
    }
    const item = this.store.getItem(itemId);
    if (!item) throw Object.assign(new Error(`item not found: ${itemId}`), { code: 'NOT_FOUND' });

    const actor = params.actor === 'human' ? 'human' : 'agent';
    const protection = actor === 'human' ? 2 : 1;
    const source = actor === 'human' ? 'human_cli' : 'agent';
    const sessionId = typeof params.session_id === 'string' ? params.session_id : null;

    let updated;
    if (action === 'update') {
      const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : undefined;
      const content = typeof params.content === 'string' && params.content.trim() ? params.content.trim() : undefined;
      const triggers = params.triggers && typeof params.triggers === 'object' ? (params.triggers as Triggers) : undefined;
      if (!title && !content && !triggers) {
        throw Object.assign(new Error('update requires at least one of title/content/triggers'), {
          code: 'INVALID_ARGUMENT',
        });
      }
      updated = this.store.updateItem(itemId, {
        title,
        content,
        triggers,
        protection,
        source,
        action: `${actor}_update`,
        reason,
        session_id: sessionId,
      });
    } else {
      updated = this.store.updateItem(itemId, {
        status: 'invalidated',
        protection,
        source,
        action: `${actor}_invalidate`,
        reason,
        session_id: sessionId,
      });
    }
    if (!updated) throw Object.assign(new Error(`item not found: ${itemId}`), { code: 'NOT_FOUND' });

    // Refresh Markdown views (pre-write human edit detection included).
    syncAllMarkdown(this.store, this.cfg, item.project_key);
    writeAllMarkdown(this.store, this.cfg, item.project_key);
    this.store.addMetric('mutation', {
      project_key: item.project_key,
      detail: { item_id: itemId, action, actor, reason: clip(reason, 120) },
    });
    return {
      item: updated,
      protection: updated.protection,
      markdown_dir: projectMarkdownDir(this.cfg, item.project_key),
    };
  }

  // ------------------------------------------------------------------ list
  private handleListItems(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const category = typeof params.category === 'string' ? (params.category as Category) : undefined;
    if (category && !CATEGORIES.includes(category)) {
      throw Object.assign(new Error(`unknown category: ${category}`), { code: 'INVALID_ARGUMENT' });
    }
    const includeInvalidated = params.all === true || params.include_invalidated === true;
    const items = this.store.listItems(project.project_key, { category, includeInvalidated });
    return { project, count: items.length, items };
  }

  private handleShowItem(params: Record<string, unknown>): unknown {
    const itemId = typeof params.item_id === 'string' ? params.item_id : '';
    const item = this.store.getItem(itemId);
    if (!item) throw Object.assign(new Error(`item not found: ${itemId}`), { code: 'NOT_FOUND' });
    return { item, revisions: this.store.listRevisions(itemId) };
  }

  private handleClearProject(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const counts = this.store.deleteProjectData(project.project_key);
    let files = 0;
    try {
      const dir = projectMarkdownDir(this.cfg, project.project_key);
      for (const f of fs.readdirSync(dir)) {
        try {
          fs.unlinkSync(`${dir}/${f}`);
          files++;
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    this.store.addMetric('clear_project', { project_key: project.project_key, detail: { ...counts, files } });
    return { project_key: project.project_key, cleared_items: counts.items, cleared_files: files };
  }

  private handleSyncMarkdown(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const sync = syncAllMarkdown(this.store, this.cfg, project.project_key);
    const files = writeAllMarkdown(this.store, this.cfg, project.project_key);
    return { project_key: project.project_key, sync, files };
  }

  // ---------------------------------------------------------------- worker
  private kickWorker(): void {
    if (this.workerRunning || this.shuttingDown) return;
    this.workerRunning = true;
    this.runWorker()
      .catch((e: any) => this.log(`worker error: ${e?.stack ?? e}`))
      .finally(() => {
        this.workerRunning = false;
        this.notifyDrain();
        this.touch();
      });
  }

  private async runWorker(): Promise<void> {
    for (;;) {
      if (this.store.countQueuedJobs() === 0) break;
      const wait = this.lastEnqueueAt + this.cfg.debounceMs - nowMs();
      if (wait > 0) await sleep(wait);
      const job = this.store.claimNextQueuedJob();
      if (!job) break;
      await this.processJob(job);
    }
  }

  private async processJob(job: JobRecord): Promise<void> {
    const started = nowMs();
    try {
      const payload = safeJsonParse<Record<string, unknown>>(job.payload) ?? {};
      if (job.kind !== 'deposit') throw new Error(`unsupported job kind: ${job.kind}`);
      const sessionId = typeof payload.session_id === 'string' ? payload.session_id : job.session_id;
      const transcriptPath = typeof payload.transcript_path === 'string' ? payload.transcript_path : undefined;
      if (!sessionId || !transcriptPath) throw new Error('deposit job missing session_id or transcript_path');
      const project = job.project_key
        ? (this.store.getProject(job.project_key) ?? this.resolveProjectFromParams(payload))
        : this.resolveProjectFromParams(payload);
      const session: ResolvedSession = {
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
      };
      const summary = await depositSessions(this.store, this.runner, this.cfg, {
        projectKey: project.project_key,
        sessions: [session],
        kind: 'deposit',
      });
      this.store.updateJob(job.id, {
        status: 'done',
        finished_at: nowMs(),
        payload: JSON.stringify({
          ...payload,
          result: {
            sessions_processed: summary.sessions_processed,
            sessions_skipped: summary.sessions_skipped,
            totals: summary.totals,
            categories: summary.categories.map((c) => ({
              category: c.category,
              signal: c.signal_active,
              applied: c.applied,
              guards: c.guards,
            })),
          },
        }),
      });
      this.log(
        `job ${job.id} deposit done in ${nowMs() - started}ms: created=${summary.totals.created} updated=${summary.totals.updated} skipped=${summary.sessions_skipped.length}`,
      );
    } catch (err: any) {
      const msg = String(err?.message ?? err).slice(0, 500);
      this.store.updateJob(job.id, { status: 'failed', error: msg, finished_at: nowMs() });
      this.store.addMetric('job_error', {
        project_key: job.project_key,
        detail: { kind: job.kind, session_id: job.session_id, error: msg },
      });
      this.log(`job ${job.id} failed: ${msg}`);
    }
  }

  // ------------------------------------------------------------ spool/drain
  /** Stop events spooled while the daemon was down are picked up on startup. */
  private drainSpool(): void {
    let files: string[] = [];
    try {
      files = fs
        .readdirSync(this.cfg.spoolDir)
        .filter((f) => f.endsWith('.json'))
        .sort();
    } catch {
      return;
    }
    for (const f of files) {
      const full = `${this.cfg.spoolDir}/${f}`;
      const payload = safeJsonParse<Record<string, unknown>>(fs.readFileSync(full, 'utf8'));
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
      if (!payload) continue;
      const sessionId = typeof payload.session_id === 'string' ? payload.session_id : null;
      if (!sessionId) continue;
      try {
        const project = this.resolveProjectFromParams(payload);
        const enq = this.store.enqueueJob('deposit', project.project_key, sessionId, payload);
        if (enq) {
          this.lastEnqueueAt = nowMs();
          this.log(`spooled Stop re-enqueued: ${sessionId}`);
        }
      } catch (e: any) {
        this.log(`spool replay failed: ${e?.message ?? e}`);
      }
    }
  }

  private drain(): Promise<void> {
    if (!this.workerRunning && this.store.countQueuedJobs() === 0) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  private notifyDrain(): void {
    if (this.workerRunning || this.store.countQueuedJobs() > 0) return;
    const waiters = this.drainWaiters.splice(0);
    for (const w of waiters) w();
  }
}