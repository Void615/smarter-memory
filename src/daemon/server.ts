import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  ensureSourceActivationState,
  harnessFromSourceKey,
  isHarnessId,
  markSourceHistoryApplied,
  parseSourceKey,
  resolveActivation,
  type Activation,
  type SourceActivationState,
} from '../activation';
import type { HarnessId } from '../adapters/types';
import { resolveCodexProvider } from '../codex-config';
import { AppConfig } from '../config';
import { depositSessions } from '../deposit/engine';
import {
  buildGenerationReport,
  buildJobResultFromReport,
  buildJobResultFromSummary,
  normalizeGenerateSessions,
  normalizeSelectionSkipped,
} from '../deposit/batches';
import { discover, sourceKeyFor, type SourceProject } from '../discovery';
import { listWikiPages, runDream } from '../dream/engine';
import { dreamLimits, findPage, loadMemoryConfig } from '../memory-config';
import { cleanupIpcPath, secureIpcPath } from '../platform';
import { listRecentSessions, resolveProject } from '../project-resolver';
import { DaemonRequest, DaemonResponse, OnboardingPlan, OnboardingStatus, PagesResult, StatusResult } from '../protocol';
import { addItem, editItem, listPageCatalog, searchPage } from '../recall';
import { selectSessions, type SelectionPointer, type SelectionSettings, type SelectedSession, type SkippedSession } from '../selection';
import { sessionKey, sessionKeyOf, UNKNOWN_SOURCE_KEY } from '../session-key';
import { loadSettings } from '../settings';
import { fileExists, JobRecord, Store } from '../store/store';
import {
  ColdStartRule,
  DepositSummary,
  GenerationDream,
  GenerationMode,
  GenerationReport,
  HookOutcome,
  ResolvedProject,
  ResolvedSession,
  SelectionSkippedEcho,
  Settings,
} from '../types';
import { canonicalPath, ensureDir, iso, nowMs, safeJsonParse, sleep } from '../util';
import { VERSION } from '../version';
import { modeForProvider, resolveRunner, safeUrlLabel, selectProvider } from '../llm';
import { LLMRunner } from '../llm/runner';

const DAY_MS = 24 * 60 * 60 * 1000;

function sourceKeyFromPayload(payload: Record<string, unknown>): string {
  if (typeof payload.source_key === 'string') return payload.source_key;
  if (typeof payload.sourceKey === 'string') return payload.sourceKey;
  return UNKNOWN_SOURCE_KEY;
}

interface AutoCatchupPlan {
  disabled: boolean;
  sessions: ResolvedSession[];
  selectionSkipped: SelectionSkippedEcho[];
  coldSourceKeys: string[];
}

export type RunnerResolver = () => LLMRunner;

export class DaemonServer {
  private server: net.Server | null = null;
  private startedAt = nowMs();
  private idleTimer: NodeJS.Timeout | null = null;
  private workerRunning = false;
  private activeRequests = 0;
  private sessionLocks = new Map<string, Promise<void>>();
  private lastEnqueueAt = 0;
  private shuttingDown = false;
  private drainWaiters: Array<() => void> = [];
  private project: ResolvedProject;
  private lastHookServerMs: number[] = [];
  private injectedRunner: RunnerResolver | null = null;

  constructor(
    private cfg: AppConfig,
    private store: Store,
    runner?: LLMRunner | RunnerResolver,
  ) {
    this.injectedRunner = typeof runner === 'function' ? runner : runner ? () => runner : null;
    // One daemon per project directory: the daemon serves cfg.projectRoot.
    this.project = resolveProject({ cwd: cfg.projectRoot });
    this.store.upsertProject(this.project);
  }

  /** Resolve the effective runner per task so user config updates apply without restarting the daemon. */
  private runnerForTask(): LLMRunner {
    return this.injectedRunner ? this.injectedRunner() : resolveRunner(this.cfg);
  }

  private loggedConfigIssues = new Set<string>();

  private config() {
    const loaded = loadMemoryConfig(this.cfg.projectRoot);
    if (!loaded.ok) {
      throw Object.assign(new Error(loaded.error), { code: 'INVALID_CONFIG' });
    }
    for (const issue of loaded.issues) {
      if (issue.level !== 'warning') continue;
      const key = `${issue.path}:${issue.message}`;
      if (this.loggedConfigIssues.has(key)) continue;
      this.loggedConfigIssues.add(key);
      this.log(`config warning [${issue.path || 'config.yaml'}]: ${issue.message}`);
    }
    return loaded;
  }

  // -------------------------------------------------------------- logging
  log(message: string): void {
    try {
      ensureDir(this.cfg.runtimeDir);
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
    ensureDir(this.cfg.runtimeDir);
    return new Promise((resolve) => {
      const server = net.createServer((sock) => this.handleConnection(sock));
      server.once('error', (err: NodeJS.ErrnoException) => {
        this.log(`listen error: ${err.code ?? ''} ${err.message}`);
        resolve(false);
      });
      server.listen(this.cfg.socketPath, () => {
        secureIpcPath(this.cfg.socketPath);
        this.server = server;
        this.log(`daemon listening pid=${process.pid} project=${this.cfg.projectRoot} socket=${this.cfg.socketPath}`);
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
    if (
      this.activeRequests > 0 ||
      this.workerRunning ||
      this.store.countQueuedJobs() > 0 ||
      this.drainWaiters.length > 0
    ) {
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
    cleanupIpcPath(this.cfg.socketPath);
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
    this.activeRequests++;
    this.touch();
    try {
      const params = req.params ?? {};
      switch (req.method) {
        case 'ping':
          return { pong: true, pid: process.pid, version: VERSION, uptime_ms: nowMs() - this.startedAt };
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
          return await this.handleBootstrap(params);
        case 'generate':
          return await this.handleGenerate(params);
        case 'dream':
          return await this.handleDream(params);
        case 'pages':
          return this.handlePages();
        case 'memory_search':
          return this.handleSearch(params);
        case 'memory_add':
          return this.handleAdd(params);
        case 'memory_edit':
          return this.handleEdit(params);
        case 'list_items':
          return this.handleListItems(params);
        case 'show_item':
          return this.handleShowItem(params);
        case 'recent_jobs':
          return this.handleRecentJobs(params);
        case 'clear_project':
          return this.handleClearProject(params);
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
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      this.touch();
    }
  }

  /** Serialize concurrent bootstrap / background deposit work targeting the same source-qualified session key(s). */
  private async withSessionLocks<T>(sessionKeys: string[], fn: () => Promise<T>): Promise<T> {
    const unique = [...new Set(sessionKeys.filter(Boolean))].sort();
    if (unique.length === 0) return fn();

    const prevWaits: Promise<void>[] = [];
    const releases: Array<() => void> = [];
    const mine: Array<{ id: string; promise: Promise<void> }> = [];

    for (const id of unique) {
      const prev = this.sessionLocks.get(id);
      if (prev) prevWaits.push(prev);
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.sessionLocks.set(id, promise);
      mine.push({ id, promise });
      releases.push(release);
    }

    if (prevWaits.length > 0) await Promise.all(prevWaits);
    try {
      return await fn();
    } finally {
      for (let i = 0; i < mine.length; i++) {
        const { id, promise } = mine[i];
        if (this.sessionLocks.get(id) === promise) {
          this.sessionLocks.delete(id);
        }
        releases[i]();
      }
    }
  }

  // ----------------------------------------------------------- project ops
  private resolveProjectFromParams(params: Record<string, unknown>): ResolvedProject {
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : this.cfg.projectRoot;
    const resolved = resolveProject({ cwd });
    if (resolved.project_key === this.project.project_key) return this.project;
    this.store.upsertProject(resolved);
    return resolved;
  }

  // ------------------------------------------------------------------ hook
  /** Resolve source identity from hook/spool payloads; falls back to harness + canonical workspace. */
  private resolveEventSourceKey(params: Record<string, unknown>, fallbackCwd = this.cfg.projectRoot): string {
    const explicit = sourceKeyFromPayload(params);
    if (explicit !== UNKNOWN_SOURCE_KEY) return explicit;
    const harness = isHarnessId(params.harness) ? params.harness : null;
    if (!harness) return UNKNOWN_SOURCE_KEY;
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : fallbackCwd;
    return sourceKeyFor(harness, canonicalPath(cwd));
  }

  private eventTime(params: Record<string, unknown>): number {
    const raw = typeof params.received_at === 'number' ? params.received_at : NaN;
    return Number.isFinite(raw) && raw > 0 ? raw : nowMs();
  }

  private ensureSourceActivation(sourceKey: string, atMs: number): SourceActivationState {
    return ensureSourceActivationState(this.store, sourceKey, atMs).state;
  }

  private buildCatchupPayload(
    params: Record<string, unknown>,
    sourceKey: string,
    sessionId: string | undefined,
    cwd: string | undefined,
  ): Record<string, unknown> {
    const explicitExclude =
      typeof params.exclude_session_key === 'string' && params.exclude_session_key
        ? params.exclude_session_key
        : null;
    const excludeSessionKey = explicitExclude ?? (sessionId ? sessionKey({ sourceKey, sessionId }) : null);
    const harness: HarnessId | null = isHarnessId(params.harness)
      ? params.harness
      : harnessFromSourceKey(sourceKey);
    const payload: Record<string, unknown> = {
      exclude_session_key: excludeSessionKey,
      exclude_session_id: sessionId ?? null,
      source_key: sourceKey,
      cwd,
      received_at: this.eventTime(params),
    };
    if (harness) payload.harness = harness;
    return payload;
  }

  /** SessionStart-only: enqueue a deduplicated background catch-up deposit of prior sessions. Zero injection. */
  private handleHook(params: Record<string, unknown>): unknown {
    const t0 = process.hrtime.bigint();
    const event = String(params.event ?? '');
    const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
    const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
    const project = this.resolveProjectFromParams({ cwd: cwd ?? this.cfg.projectRoot });
    let outcome: HookOutcome = { hit: false };
    let activation: Activation | null = null;

    if (event === 'SessionStart') {
      const sourceKey = this.resolveEventSourceKey(params, cwd ?? this.cfg.projectRoot);
      let allowed = true;
      try {
        const settings = loadSettings(this.cfg.home);
        if (settings) {
          if (sourceKey === UNKNOWN_SOURCE_KEY) {
            allowed = false;
          } else {
            activation = resolveActivation(settings, sourceKey);
            if (activation === 'off') {
              allowed = false;
            } else {
              this.ensureSourceActivation(sourceKey, this.eventTime(params));
            }
          }
        }
      } catch (err: any) {
        // Invalid user settings fail closed (no model calls, no legacy fallback).
        allowed = false;
        this.log(`hook ignored: invalid user settings: ${String(err?.message ?? err).slice(0, 300)}`);
      }
      if (!allowed) {
        outcome = { hit: false, note: 'ignored' };
      } else {
        const payload = this.buildCatchupPayload(params, sourceKey, sessionId, cwd);
        const enqueued = this.store.enqueueJob('catchup', project.project_key, null, payload);
        if (enqueued) this.lastEnqueueAt = nowMs();
        this.kickWorker();
        outcome = { hit: false, note: enqueued ? 'enqueued' : 'deduped' };
      }
    } else {
      outcome = { hit: false, note: 'ignored' };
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
        note: outcome.note ?? null,
        session_id: sessionId ?? null,
        ...(activation ? { activation } : {}),
      },
    });
    return {
      event,
      project_key: project.project_key,
      hit: outcome.hit,
      note: outcome.note,
      server_ms: Math.round(serverMs * 1000) / 1000,
    };
  }

  /**
   * Plan auto catch-up selection over every enabled source landing at this daemon's root.
   * First-start sources receive the one-time cold-start history policy; activated sources use
   * incremental selection bounded by their enable timestamp. Current-session exclusion stays
   * source-qualified, and explicitly closed/unselected sources are never read.
   */
  private planAutoCatchup(
    project: ResolvedProject,
    payload: Record<string, unknown>,
    settings: Settings,
    triggerSourceKey: string,
  ): AutoCatchupPlan {
    const now = nowMs();
    if (resolveActivation(settings, triggerSourceKey) === 'off') {
      return { disabled: true, sessions: [], selectionSkipped: [], coldSourceKeys: [] };
    }
    const landingRoots = new Set(
      [...(project.roots.length ? project.roots : [this.cfg.projectRoot]), this.cfg.projectRoot].map((r) =>
        canonicalPath(r),
      ),
    );
    const maxWindowDays = Math.max(1, settings.windowDays, settings.coldStart.windowDays ?? 0);
    const sinceMs = now - maxWindowDays * DAY_MS - 1;

    const projects: SourceProject[] = [];
    const seenSourceKeys = new Set<string>();
    for (const harness of [...new Set(settings.sources)]) {
      let found: SourceProject[] = [];
      try {
        found = discover(harness, sinceMs, this.cfg);
      } catch {
        found = [];
      }
      for (const p of found) {
        if (!landingRoots.has(canonicalPath(p.root))) continue;
        if (seenSourceKeys.has(p.sourceKey)) continue;
        seenSourceKeys.add(p.sourceKey);
        projects.push(p);
      }
    }
    // The triggering source may have no sessions yet: keep it in the plan so its enable
    // boundary is recorded and "no history" stays a configured empty state.
    const triggerIdentity = parseSourceKey(triggerSourceKey);
    if (triggerIdentity && !seenSourceKeys.has(triggerSourceKey)) {
      const root = canonicalPath(this.cfg.projectRoot);
      projects.push({
        harness: triggerIdentity.harness,
        projectId: triggerIdentity.projectId,
        sourceKey: triggerSourceKey,
        name: path.basename(root) || root,
        root,
        sessions: [],
      });
    }

    const coldProjects: SourceProject[] = [];
    const incrementalProjects: SourceProject[] = [];
    const enabledAt: Record<string, number> = {};
    const coldSourceKeys: string[] = [];
    const triggerAt = this.eventTime(payload);
    for (const p of projects) {
      if (resolveActivation(settings, p.sourceKey) === 'off') continue;
      const state = ensureSourceActivationState(
        this.store,
        p.sourceKey,
        p.sourceKey === triggerSourceKey ? triggerAt : now,
      ).state;
      enabledAt[p.sourceKey] = state.enabledAt;
      if (state.historyApplied) {
        incrementalProjects.push(p);
      } else {
        coldProjects.push(p);
        coldSourceKeys.push(p.sourceKey);
      }
    }

    const processedHashes = this.store.listSessionHashes(project.project_key);
    const excludeKey =
      typeof payload.exclude_session_key === 'string' && payload.exclude_session_key
        ? payload.exclude_session_key
        : typeof payload.exclude_session_id === 'string' && payload.exclude_session_id
          ? sessionKey({ sourceKey: triggerSourceKey, sessionId: payload.exclude_session_id })
          : undefined;
    const basePolicy = {
      settings,
      windowDays: settings.windowDays,
      enabledAt,
      currentSession: excludeKey,
      processedHashes,
    };
    const selected: SelectedSession[] = [];
    const skipped: SkippedSession[] = [];
    if (coldProjects.length > 0) {
      const cold = selectSessions(coldProjects, { ...basePolicy, mode: 'cold' }, now);
      selected.push(...cold.selected);
      skipped.push(...cold.skipped);
    }
    if (incrementalProjects.length > 0) {
      const incremental = selectSessions(incrementalProjects, { ...basePolicy, mode: 'incremental' }, now);
      selected.push(...incremental.selected);
      skipped.push(...incremental.skipped);
    }
    return {
      disabled: false,
      sessions: selected.map((s) => ({
        session_id: s.sessionId,
        sourceKey: s.sourceKey,
        transcript_path: s.path,
        ...(s.incrementalFromMs !== undefined ? { incrementalFromMs: s.incrementalFromMs } : {}),
      })),
      selectionSkipped: skipped.map((s) => ({
        sourceKey: s.sourceKey,
        sessionId: s.sessionId,
        reason: s.reason,
        path: s.path,
        lastActiveMs: s.lastActiveMs,
      })),
      coldSourceKeys,
    };
  }

  // --------------------------------------------------------------- status
  private projectView(p: ResolvedProject) {
    const counts = this.store.pageCounts(p.project_key);
    const active = Object.values(counts).reduce((a, c) => a + c.active, 0);
    const invalidated = Object.values(counts).reduce((a, c) => a + c.invalidated, 0);
    return { project_key: p.project_key, name: p.name, roots: p.roots, counts, active, invalidated };
  }

  private llmStatus(): StatusResult['llm'] {
    const base: StatusResult['llm'] = {
      mode: this.cfg.llmMode,
      codex_home: this.cfg.codexHome,
      codex_bin: this.cfg.codexBin,
      agy_bin: this.cfg.agyBin,
      provider: resolveCodexProvider(this.cfg.codexHome, process.env),
    };
    try {
      const selection = selectProvider(this.cfg);
      if (selection.source === 'mock') {
        return { ...base, mode: 'mock', configured_provider: { source: 'mock', kind: 'mock' } };
      }
      if (selection.source === 'settings' && selection.provider) {
        const p = selection.provider;
        if (p.kind === 'api') {
          return {
            ...base,
            mode: 'api',
            configured_provider: {
              source: 'settings',
              kind: 'api',
              model: p.model,
              baseUrl: safeUrlLabel(p.baseUrl),
              keyEnv: p.keyEnv,
              keyConfigured: Boolean(process.env[p.keyEnv]),
            },
          };
        }
        return {
          ...base,
          mode: modeForProvider(p),
          configured_provider: { source: 'settings', kind: p.kind },
        };
      }
      return {
        ...base,
        mode: selection.mode,
        configured_provider: { source: 'legacy', kind: selection.mode },
      };
    } catch (err: any) {
      return {
        ...base,
        mode: 'invalid',
        configured_provider: {
          source: 'invalid',
          kind: 'invalid',
          error: String(err?.message ?? err).slice(0, 300),
        },
      };
    }
  }

  private handleStatus(): StatusResult {
    const loaded = this.config();
    const view = this.projectView(this.project);
    const all = this.store.listProjects();
    const projects = all.some((p) => p.project_key === view.project_key) ? all : [this.project, ...all];
    return {
      daemon: {
        pid: process.pid,
        uptime_ms: nowMs() - this.startedAt,
        idle_timeout_ms: this.cfg.idleTimeoutMs,
        queued_jobs: this.store.countQueuedJobs(),
        running: this.workerRunning,
      },
      project: view,
      projects: projects.map((p) => this.projectView(p)),
      catalog: listPageCatalog(this.store, loaded.config, this.project.project_key),
      config_source: loaded.source,
      totals: this.store.totals(),
      metrics: this.store.summaryMetrics(),
      llm: this.llmStatus(),
      dream: (() => {
        const rawRev = this.store.getMeta('dream_last_revision_id');
        const limits = dreamLimits(loaded.config);
        return {
          auto_enabled: this.cfg.dreamAuto && limits.enabled,
          memory_md_exists: fileExists(this.cfg.memoryMdPath),
          memory_md_path: this.cfg.memoryMdPath,
          pinned_md_exists: fileExists(this.cfg.pinnedMdPath),
          wiki_pages: listWikiPages(this.cfg.wikiDir),
          last_run_at: this.store.getMeta('dream_last_run_at'),
          last_revision_id: rawRev !== null && rawRev !== '' ? Number(rawRev) : null,
          last_summary: this.store.getMeta('dream_last_summary'),
        };
      })(),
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
      const project = resolveProject({ cwd });
      const counts = this.store.pageCounts(project.project_key);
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
    const project = this.resolveProjectFromParams({ cwd });
    const sessions = listRecentSessions(project, k, this.cfg).map((s) => ({
      session_id: s.session_id,
      cwd: s.cwd ?? null,
      transcript_path: s.transcript_path,
      recency: s.recency ?? null,
      already_deposited: Boolean(this.store.getSession(sessionKeyOf(s))),
    }));
    const counts = this.store.pageCounts(project.project_key);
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
      const project = resolveProject({ cwd });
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
  /**
   * Legacy bootstrap selection layered on the unified selector: honours user source enablement,
   * overrides, window and cold-start rules; when no user settings exist it keeps the permissive
   * codex/claude/antigravity defaults. Deposit still deduplicates unchanged session hashes.
   */
  private bootstrapSessions(project: ResolvedProject, k: number, sessionId?: string): ResolvedSession[] {
    let settings: Settings | null = null;
    try {
      settings = loadSettings(this.cfg.home);
    } catch (err: any) {
      throw new Error(`invalid user settings: ${String(err?.message ?? err)}`);
    }
    const selectionSettings: SelectionSettings = settings ?? {
      sources: ['codex', 'antigravity', 'claude'],
      autoEnable: true,
      overrides: {},
      windowDays: 7,
      coldStart: { mode: 'recent', limit: k },
    };
    const coldStart: ColdStartRule = settings
      ? { ...settings.coldStart, limit: k }
      : { mode: 'recent', limit: Math.max(0, Math.floor(k)) };
    const windowDays = Math.max(1, coldStart.windowDays ?? selectionSettings.windowDays ?? 7);
    const landingRoots = new Set(
      [...(project.roots.length ? project.roots : [this.cfg.projectRoot]), this.cfg.projectRoot].map((r) =>
        canonicalPath(r),
      ),
    );
    const collect = (sinceMs: number): SourceProject[] => {
      const out: SourceProject[] = [];
      const seen = new Set<string>();
      for (const harness of [...new Set(selectionSettings.sources)]) {
        let found: SourceProject[] = [];
        try {
          found = discover(harness, sinceMs, this.cfg);
        } catch {
          found = [];
        }
        for (const p of found) {
          if (!landingRoots.has(canonicalPath(p.root))) continue;
          if (seen.has(p.sourceKey)) continue;
          seen.add(p.sourceKey);
          out.push(p);
        }
      }
      return out;
    };
    const now = nowMs();
    let policy: Parameters<typeof selectSessions>[1];
    if (sessionId) {
      const projects = collect(0);
      const matches = projects.flatMap((p) => p.sessions.filter((s) => s.sessionId === sessionId).map((s) => ({ p, s })));
      if (matches.length === 0) return [];
      const explicit: SelectionPointer[] = [];
      for (const { s } of matches) explicit.push({ sourceKey: s.sourceKey, sessionId: s.sessionId });
      policy = {
        mode: 'manual',
        settings: selectionSettings,
        windowDays: selectionSettings.windowDays,
        coldStart,
        explicitSessions: explicit,
      };
    } else {
      const projects = collect(now - windowDays * DAY_MS - 1);
      policy = {
        mode: 'cold',
        settings: selectionSettings,
        windowDays: selectionSettings.windowDays,
        coldStart,
        limit: k,
      };
      const res = selectSessions(projects, policy, now);
      return res.selected.map((s) => ({
        session_id: s.sessionId,
        sourceKey: s.sourceKey,
        transcript_path: s.path,
        recency: s.lastActiveMs,
      }));
    }
    const res = selectSessions(collect(0), policy, now);
    return res.selected.map((s) => ({
      session_id: s.sessionId,
      sourceKey: s.sourceKey,
      transcript_path: s.path,
      recency: s.lastActiveMs,
    }));
  }

  private async handleBootstrap(params: Record<string, unknown>): Promise<unknown> {
    const startedAt = nowMs();
    const kRaw = Number(params.k ?? this.cfg.defaultK);
    const k = Math.max(1, Math.min(50, Number.isFinite(kRaw) ? Math.floor(kRaw) : this.cfg.defaultK));
    const project = this.resolveProjectFromParams(params);
    const sessionId = typeof params.session_id === 'string' && params.session_id.trim() ? params.session_id.trim() : undefined;
    const sessions = this.bootstrapSessions(project, k, sessionId);
    const runner = this.runnerForTask();
    const summary = await this.withSessionLocks(
      sessions.map((s) => sessionKeyOf(s)),
      () =>
        depositSessions(this.store, runner, this.cfg, {
          projectKey: project.project_key,
          sessions,
          kind: 'bootstrap',
        }),
    );
    const changed = summary.totals.created + summary.totals.updated + summary.totals.invalidated;
    const dream = this.enqueueAutoDream(project.project_key, 'bootstrap', changed);
    const durationMs = nowMs() - startedAt;
    const report = buildGenerationReport({
      project,
      mode: 'bootstrap',
      trigger: 'manual',
      summary,
      dream,
      durationMs,
    });
    const failed = report.status === 'failed';
    const jobId = this.store.recordCompletedJob(
      'generate',
      project.project_key,
      { mode: 'bootstrap', trigger: 'manual', source_keys: report.source_keys },
      buildJobResultFromReport(report),
      failed ? report.error ?? 'generation failed' : null,
      { started_at: startedAt, finished_at: nowMs(), status: failed ? 'failed' : 'done' },
    );
    if (failed) {
      this.store.addMetric('job_error', {
        project_key: project.project_key,
        detail: { kind: 'generate', mode: 'bootstrap', trigger: 'manual', error: report.error },
      });
    }
    this.log(
      `bootstrap job=${jobId} ${report.status} in ${durationMs}ms: processed=${report.extraction.sessions_processed} failed=${report.extraction.sessions_failed} batches=${report.extraction.batches.length}`,
    );
    return { ...summary, project: { project_key: project.project_key, name: project.name } };
  }

  // -------------------------------------------------------------- generate
  private static readonly GENERATE_MODES: GenerationMode[] = [
    'cold',
    'incremental',
    'manual',
    'bootstrap',
    'catchup',
    'deposit',
  ];

  /** Batched generation for one landing root's selected sessions (source keys and boundaries preserved). */
  private async handleGenerate(params: Record<string, unknown>): Promise<GenerationReport> {
    const startedAt = nowMs();
    const project = this.resolveProjectFromParams(params);
    const modeRaw = typeof params.mode === 'string' && params.mode ? params.mode : 'manual';
    if (!DaemonServer.GENERATE_MODES.includes(modeRaw as GenerationMode)) {
      throw Object.assign(new Error(`unknown generation mode: ${modeRaw}`), { code: 'INVALID_ARGUMENT' });
    }
    const mode = modeRaw as GenerationMode;
    const trigger = params.trigger === 'auto' ? 'auto' : 'manual';

    const landingRoots = new Set(
      [...(project.roots.length ? project.roots : [this.cfg.projectRoot]), this.cfg.projectRoot].map((r) =>
        canonicalPath(r),
      ),
    );
    const rootParam =
      typeof params.root === 'string'
        ? params.root
        : typeof params.project_root === 'string'
          ? params.project_root
          : undefined;
    if (rootParam && !landingRoots.has(canonicalPath(rootParam))) {
      throw Object.assign(new Error(`generate root does not belong to this daemon: ${rootParam}`), {
        code: 'INVALID_ARGUMENT',
      });
    }
    const selectionInput =
      params.selection && typeof params.selection === 'object' && !Array.isArray(params.selection)
        ? (params.selection as Record<string, unknown>).selected
        : null;
    const rawItems = Array.isArray(params.selected)
      ? params.selected
      : Array.isArray(params.sessions)
        ? params.sessions
        : Array.isArray(selectionInput)
          ? selectionInput
          : [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const itemRoot = (item as Record<string, unknown>).root ?? (item as Record<string, unknown>).landing_root;
      if (typeof itemRoot === 'string' && itemRoot && !landingRoots.has(canonicalPath(itemRoot))) {
        throw Object.assign(new Error(`selected session root does not belong to this daemon: ${itemRoot}`), {
          code: 'INVALID_ARGUMENT',
        });
      }
    }

    const sessions = normalizeGenerateSessions(params);
    const selectionObj =
      params.selection && typeof params.selection === 'object' && !Array.isArray(params.selection)
        ? (params.selection as Record<string, unknown>)
        : null;
    const selectionSkipped = normalizeSelectionSkipped(
      params.selection_skipped ?? params.skipped ?? selectionObj?.skipped,
    );
    const runner = this.runnerForTask();
    const summary = await this.withSessionLocks(
      sessions.map((s) => sessionKeyOf(s)),
      () =>
        depositSessions(this.store, runner, this.cfg, {
          projectKey: project.project_key,
          sessions,
          kind: mode === 'bootstrap' || mode === 'cold' ? 'bootstrap' : 'deposit',
        }),
    );

    const changed = summary.totals.created + summary.totals.updated + summary.totals.invalidated;
    const dreamTrigger: 'bootstrap' | 'deposit' = mode === 'bootstrap' || mode === 'cold' ? 'bootstrap' : 'deposit';
    const dream = this.enqueueAutoDream(project.project_key, dreamTrigger, changed);
    const durationMs = nowMs() - startedAt;
    let report = buildGenerationReport({
      project,
      mode,
      trigger,
      summary,
      dream,
      durationMs,
      selectionSkipped,
    });

    const failed = report.status === 'failed';
    const finishedAt = nowMs();
    const jobId = this.store.recordCompletedJob(
      'generate',
      project.project_key,
      {
        mode,
        trigger,
        source_keys: report.source_keys,
        ...(selectionSkipped.length > 0 ? { selection_skipped: selectionSkipped } : {}),
      },
      buildJobResultFromReport(report),
      failed ? report.error ?? 'generation failed' : null,
      { started_at: startedAt, finished_at: finishedAt, status: failed ? 'failed' : 'done' },
    );
    report = { ...report, job_id: jobId };
    if (failed) {
      this.store.addMetric('job_error', {
        project_key: project.project_key,
        detail: { kind: 'generate', mode, trigger, error: report.error },
      });
      this.log(`generate job=${jobId} failed in ${durationMs}ms: ${report.error}`);
    } else {
      this.log(
        `generate job=${jobId} ${report.status} in ${durationMs}ms: processed=${report.extraction.sessions_processed} failed=${report.extraction.sessions_failed} skipped=${report.extraction.sessions_skipped.length} batches=${report.extraction.batches.length}`,
      );
    }
    return report;
  }

  // ----------------------------------------------------------------- dream
  /** Decide and enqueue one deduplicated background dream job after all batches of a landing root finish. */
  private enqueueAutoDream(
    projectKey: string,
    trigger: 'bootstrap' | 'deposit',
    changedCount: number,
  ): GenerationDream {
    const changed = Math.max(0, changedCount);
    const base: GenerationDream = {
      auto: false,
      scheduled: false,
      job_id: null,
      reason: 'disabled',
      changed,
      trigger,
    };
    if (!this.cfg.dreamAuto) return base;
    const loaded = this.config();
    const limits = dreamLimits(loaded.config);
    if (!limits.enabled) return { ...base, auto: true, reason: 'config_disabled' };
    if (changed <= 0) return { ...base, auto: true, reason: 'no_changes' };

    if (trigger === 'deposit') {
      const latestRev = this.store.latestRevisionId(projectKey);
      const lastDreamRev = Number(this.store.getMeta('dream_last_revision_id') ?? '0');
      const delta = latestRev - lastDreamRev;
      if (delta < limits.min_changes) return { ...base, auto: true, reason: 'below_threshold' };
    }

    const enq = this.store.enqueueJob('dream', projectKey, null, { trigger, force: false });
    if (!enq) return { ...base, auto: true, reason: 'already_queued' };
    this.lastEnqueueAt = nowMs();
    this.kickWorker();
    this.log(`auto-dream enqueued job=${enq.id} trigger=${trigger} project=${projectKey}`);
    return { auto: true, scheduled: true, job_id: enq.id, reason: 'scheduled', changed, trigger };
  }

  /** Enqueue a deduplicated background dream job when auto-trigger guards pass. */
  maybeEnqueueAutoDream(projectKey: string, trigger: 'bootstrap' | 'deposit', changedCount: number): boolean {
    return this.enqueueAutoDream(projectKey, trigger, changedCount).scheduled;
  }
  private async handleDream(params: Record<string, unknown>): Promise<unknown> {
    const project = this.resolveProjectFromParams(params);
    return runDream({
      cfg: this.cfg,
      store: this.store,
      runner: this.runnerForTask(),
      project,
      dryRun: params.dry_run === true,
      force: params.force === true,
    });
  }

  // ---------------------------------------------------------------- pages
  private handlePages(): PagesResult {
    const loaded = this.config();
    return {
      project_key: this.project.project_key,
      config_source: loaded.source,
      pages: listPageCatalog(this.store, loaded.config, this.project.project_key),
      memory_md: {
        exists: fileExists(this.cfg.memoryMdPath),
        path: this.cfg.memoryMdPath,
        last_run_at: this.store.getMeta('dream_last_run_at'),
      },
      wiki: listWikiPages(this.cfg.wikiDir),
    };
  }

  // ---------------------------------------------------------------- search
  private handleSearch(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const page = typeof params.page === 'string' ? params.page.trim() : '';
    if (!page) {
      const loaded = this.config();
      throw Object.assign(
        new Error(`page is required，可用页面：${loaded.config.pages.map((p) => p.id).join(', ')}`),
        { code: 'INVALID_ARGUMENT' },
      );
    }
    const query = typeof params.query === 'string' ? params.query : '';
    const limit = params.limit !== undefined ? Number(params.limit) : undefined;
    const loaded = this.config();
    return searchPage(this.store, loaded.config, project.project_key, page, query, Number.isFinite(limit) ? limit : undefined);
  }

  // ------------------------------------------------------------------- add
  private handleAdd(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const page = typeof params.page === 'string' ? params.page.trim() : '';
    if (!page) throw Object.assign(new Error('page is required'), { code: 'INVALID_ARGUMENT' });
    const loaded = this.config();
    const item = addItem(this.store, loaded.config, project.project_key, {
      page,
      title: typeof params.title === 'string' ? params.title : undefined,
      fields:
        params.fields && typeof params.fields === 'object' && !Array.isArray(params.fields)
          ? (params.fields as Record<string, string>)
          : undefined,
      reason: typeof params.reason === 'string' ? params.reason : undefined,
    });
    return { item, protection: item.protection };
  }

  // ------------------------------------------------------------------ edit
  private handleEdit(params: Record<string, unknown>): unknown {
    const itemId = typeof params.id === 'string' ? params.id.trim() : '';
    if (!itemId) throw Object.assign(new Error('id is required'), { code: 'INVALID_ARGUMENT' });
    const actor = params.actor === 'human' ? 'human' : 'agent';
    const loaded = this.config();
    const item = this.store.getItem(itemId);
    if (!item) throw Object.assign(new Error(`not found: ${itemId}`), { code: 'NOT_FOUND' });
    if (!findPage(loaded.config, item.page)) {
      throw Object.assign(new Error(`page "${item.page}" is not defined in current config`), {
        code: 'UNKNOWN_PAGE',
      });
    }
    const updated = editItem(
      this.store,
      loaded.config,
      item.project_key,
      itemId,
      {
        title: typeof params.title === 'string' ? params.title : undefined,
        fields: params.fields && typeof params.fields === 'object' ? (params.fields as Record<string, string>) : undefined,
        reason: typeof params.reason === 'string' ? params.reason : undefined,
      },
      actor,
    );
    return { item: updated, protection: updated.protection };
  }

  // ------------------------------------------------------------------ list
  private handleListItems(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const loaded = this.config();
    const page = typeof params.page === 'string' && params.page ? params.page : undefined;
    if (page && !findPage(loaded.config, page)) {
      throw Object.assign(
        new Error(`unknown page: ${page}，可用页面：${loaded.config.pages.map((p) => p.id).join(', ')}`),
        { code: 'INVALID_ARGUMENT' },
      );
    }
    const includeInvalidated = params.all === true || params.include_invalidated === true;
    const items = this.store.listItems(project.project_key, { page, includeInvalidated });
    return { project, count: items.length, items };
  }

  private handleShowItem(params: Record<string, unknown>): unknown {
    const itemId = typeof params.item_id === 'string' ? params.item_id : '';
    const item = this.store.getItem(itemId);
    if (!item) throw Object.assign(new Error(`item not found: ${itemId}`), { code: 'NOT_FOUND' });
    const loaded = this.config();
    return {
      item,
      page: findPage(loaded.config, item.page) ?? null,
      latest_source: this.store.latestSource(itemId),
      revisions: this.store.listRevisions(itemId),
    };
  }

  /** Recent manual/auto jobs with source, duration, usage, skipped sessions and errors — TUI / CLI history. */
  private handleRecentJobs(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const limit = typeof params.limit === 'number' ? params.limit : 20;
    const rows = this.store.listRecentJobs(project.project_key, limit);
    const jobs = rows.map((r) => {
      const payload = safeJsonParse<Record<string, unknown>>(r.payload) ?? {};
      const result =
        payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
          ? (payload.result as Record<string, any>)
          : null;
      const totals = result?.totals ?? result?.extraction?.totals ?? null;
      const payloadSourceKeys = Array.isArray(payload.source_keys)
        ? (payload.source_keys as unknown[]).filter((x): x is string => typeof x === 'string')
        : typeof payload.source_key === 'string' && payload.source_key
          ? [payload.source_key]
          : [];
      const resultSourceKeys = Array.isArray(result?.source_keys)
        ? (result.source_keys as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
      const source_keys = resultSourceKeys.length > 0 ? resultSourceKeys : payloadSourceKeys;
      const rawTrigger = result?.trigger ?? payload.trigger ?? null;
      const trigger =
        rawTrigger === 'manual' || rawTrigger === 'auto'
          ? rawTrigger
          : rawTrigger === 'bootstrap' || rawTrigger === 'deposit' || rawTrigger === 'catchup'
            ? 'auto'
            : r.kind === 'catchup'
              ? 'auto'
              : null;
      const durationMs = Number.isFinite(Number(result?.duration_ms))
        ? Number(result?.duration_ms)
        : r.finished_at !== null
          ? Math.max(0, r.finished_at - r.created_at)
          : 0;
      const usage =
        result?.usage && typeof result.usage === 'object'
          ? {
              tokens_in: Number(result.usage.tokens_in ?? 0),
              tokens_out: Number(result.usage.tokens_out ?? 0),
              llm_calls:
                result.usage.llm_calls !== undefined && result.usage.llm_calls !== null
                  ? Number(result.usage.llm_calls)
                  : null,
            }
          : {
              tokens_in: Number(result?.tokens_in ?? totals?.tokens_in ?? 0),
              tokens_out: Number(result?.tokens_out ?? totals?.tokens_out ?? 0),
              llm_calls: totals?.llm_calls !== undefined ? Number(totals.llm_calls) : null,
            };
      const skipped = Array.isArray(result?.sessions_skipped)
        ? result.sessions_skipped
        : Array.isArray(result?.extraction?.sessions_skipped)
          ? result.extraction.sessions_skipped
          : [];
      const errors = Array.isArray(result?.errors) ? result.errors : [];
      return {
        id: r.id,
        kind: r.kind,
        session_id: r.session_id,
        status: r.status,
        created_at: r.created_at,
        finished_at: r.finished_at,
        error: r.error,
        result,
        trigger,
        source_keys,
        duration_ms: durationMs,
        usage,
        skipped,
        errors,
      };
    });
    return { project, jobs };
  }

  private handleClearProject(params: Record<string, unknown>): unknown {
    const project = this.resolveProjectFromParams(params);
    const counts = this.store.deleteProjectData(project.project_key);
    // Remove Dream-derived MEMORY.md and wiki/*.md, while NEVER deleting human-authored PINNED.md.
    try {
      if (fs.existsSync(this.cfg.memoryMdPath)) fs.unlinkSync(this.cfg.memoryMdPath);
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(this.cfg.wikiDir)) {
        for (const entry of fs.readdirSync(this.cfg.wikiDir)) {
          if (!entry.endsWith('.md')) continue;
          try {
            fs.unlinkSync(path.join(this.cfg.wikiDir, entry));
          } catch {
            /* ignore */
          }
        }
        if (fs.readdirSync(this.cfg.wikiDir).length === 0) {
          fs.rmdirSync(this.cfg.wikiDir);
        }
      }
    } catch {
      /* ignore */
    }
    this.store.addMetric('clear_project', { project_key: project.project_key, detail: { ...counts } });
    return { project_key: project.project_key, cleared_items: counts.items };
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
      if (job.kind === 'dream') {
        const project = job.project_key ? this.resolveProjectFromParams({ cwd: this.cfg.projectRoot }) : this.project;
        const runner = this.runnerForTask();
        const res = await runDream({
          cfg: this.cfg,
          store: this.store,
          runner,
          project,
          dryRun: false,
          force: Boolean(payload.force),
          recordJob: false,
        });
        const wikiUpserted = res.wiki_ops.filter((o) => o.action === 'upsert' && o.applied).length;
        const wikiArchived = res.wiki_ops.filter((o) => o.action === 'archive' && o.applied).length;
        this.store.updateJob(job.id, {
          status: 'done',
          finished_at: nowMs(),
          payload: JSON.stringify({
            ...payload,
            result: {
              summary: res.summary,
              line_count: res.guard.line_count,
              char_count: res.guard.char_count,
              wiki_upserted: wikiUpserted,
              wiki_archived: wikiArchived,
              active_wiki_count: res.active_wiki_pages.length,
              warnings: res.guard.warnings,
              tokens_in: res.tokens_in,
              tokens_out: res.tokens_out,
              skipped: res.skipped,
              skip_reason: res.skip_reason ?? null,
              trigger: 'auto',
              source_keys: [],
              duration_ms: nowMs() - started,
              usage: { tokens_in: res.tokens_in, tokens_out: res.tokens_out, llm_calls: null },
              errors: [],
            },
          }),
        });
        this.log(
          `job ${job.id} dream done in ${nowMs() - started}ms: skipped=${res.skipped} lines=${res.guard.line_count} wiki=${res.active_wiki_pages.length}`,
        );
        return;
      }
      if (job.kind !== 'deposit' && job.kind !== 'catchup') {
        throw new Error(`unsupported job kind: ${job.kind}`);
      }
      const project = job.project_key ? this.resolveProjectFromParams({ cwd: this.cfg.projectRoot }) : this.project;
      let sessions: ResolvedSession[];
      let selectionSkipped: SelectionSkippedEcho[] = [];
      let coldSourceKeys: string[] = [];
      let autoDisabled = false;
      if (job.kind === 'catchup') {
        let settings: Settings | null = null;
        let settingsError: string | null = null;
        try {
          settings = loadSettings(this.cfg.home);
        } catch (e: any) {
          settingsError = String(e?.message ?? e);
        }
        if (settingsError) throw new Error(`invalid user settings: ${settingsError}`);
        const payloadSourceKey = this.resolveEventSourceKey(payload, this.cfg.projectRoot);
        if (settings) {
          if (payloadSourceKey === UNKNOWN_SOURCE_KEY) {
            autoDisabled = true;
            sessions = [];
          } else {
            const plan = this.planAutoCatchup(project, payload, settings, payloadSourceKey);
            if (plan.disabled) {
              autoDisabled = true;
              sessions = [];
            } else {
              sessions = plan.sessions;
              selectionSkipped = plan.selectionSkipped;
              coldSourceKeys = plan.coldSourceKeys;
            }
          }
        } else {
          const excludeId =
            typeof payload.exclude_session_id === 'string' && payload.exclude_session_id
              ? payload.exclude_session_id
              : typeof payload.session_id === 'string' && payload.session_id
                ? payload.session_id
                : undefined;
          const excludeKey =
            typeof payload.exclude_session_key === 'string' && payload.exclude_session_key
              ? payload.exclude_session_key
              : excludeId
                ? sessionKey({ sourceKey: sourceKeyFromPayload(payload), sessionId: excludeId })
                : null;
          // Legacy unconfigured path keeps permissive host defaults but uses source-qualified
          // discovery/selection so progress matches setup/bootstrap and per-source caps apply.
          const legacySettings: SelectionSettings = {
            sources: ['codex', 'antigravity', 'claude'],
            autoEnable: true,
            overrides: {},
            windowDays: 7,
            coldStart: { mode: 'recent', limit: this.cfg.defaultK },
          };
          const landingRoots = new Set(
            [...(project.roots.length ? project.roots : [this.cfg.projectRoot]), this.cfg.projectRoot].map((r) =>
              canonicalPath(r),
            ),
          );
          const projects: SourceProject[] = [];
          const seen = new Set<string>();
          const legacyNow = nowMs();
          for (const harness of legacySettings.sources) {
            let found: SourceProject[] = [];
            try {
              found = discover(harness, legacyNow - 7 * DAY_MS - 1, this.cfg);
            } catch {
              found = [];
            }
            for (const p of found) {
              if (!landingRoots.has(canonicalPath(p.root))) continue;
              if (seen.has(p.sourceKey)) continue;
              seen.add(p.sourceKey);
              projects.push(p);
            }
          }
          const picked = selectSessions(projects, { mode: 'cold', settings: legacySettings, limit: this.cfg.defaultK }, legacyNow);
          sessions = picked.selected
            .map((s) => ({
              session_id: s.sessionId,
              sourceKey: s.sourceKey,
              transcript_path: s.path,
              cwd: undefined,
              recency: s.lastActiveMs,
            }))
            .filter((s) => {
              if (excludeKey && sessionKeyOf(s) === excludeKey) return false;
              if (excludeId && s.session_id === excludeId) return false;
              return true;
            });
        }
      } else {
        const sessionId = typeof payload.session_id === 'string' ? payload.session_id : job.session_id;
        const transcriptPath = typeof payload.transcript_path === 'string' ? payload.transcript_path : undefined;
        if (!sessionId || !transcriptPath) throw new Error('deposit job missing session_id or transcript_path');
        sessions = [
          {
            session_id: sessionId,
            sourceKey: sourceKeyFromPayload(payload),
            transcript_path: transcriptPath,
            cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
          },
        ];
      }
      if (job.kind === 'catchup' && autoDisabled) {
        const durationMs = nowMs() - started;
        const emptySummary: DepositSummary = {
          project_key: project.project_key,
          kind: 'deposit',
          sessions_selected: 0,
          sessions_processed: 0,
          sessions_failed: 0,
          sessions_skipped: [],
          sessions: [],
          batches: [],
          duration_ms: durationMs,
          stage1: [],
          pages: [],
          totals: {
            created: 0,
            updated: 0,
            invalidated: 0,
            skipped: 0,
            guards: 0,
            errors: 0,
            tokens_in: 0,
            tokens_out: 0,
            llm_calls: 0,
          },
          note: 'source_disabled',
        };
        const resultPayload = buildJobResultFromSummary(emptySummary, {
          mode: 'catchup',
          trigger: 'auto',
          durationMs,
          sourceKeys: [],
        });
        this.store.updateJob(job.id, {
          status: 'done',
          finished_at: nowMs(),
          payload: JSON.stringify({ ...payload, trigger: 'auto', source_keys: [], result: resultPayload }),
        });
        this.log(`job ${job.id} skipped: source disabled`);
        return;
      }
      const runner = this.runnerForTask();
      const summary = await this.withSessionLocks(
        sessions.map((s) => sessionKeyOf(s)),
        () =>
          depositSessions(this.store, runner, this.cfg, {
            projectKey: project.project_key,
            sessions,
            kind: 'deposit',
          }),
      );
      // A cold-start history policy is consumed once its batch run finishes without retryable failures.
      if (
        coldSourceKeys.length > 0 &&
        summary.note !== 'all_pages_failed' &&
        summary.note !== 'partial_failure'
      ) {
        for (const key of coldSourceKeys) markSourceHistoryApplied(this.store, key);
      }
      const changed = summary.totals.created + summary.totals.updated + summary.totals.invalidated;
      const dream = this.enqueueAutoDream(project.project_key, 'deposit', changed);
      const sourceKeys: string[] = [];
      for (const outcome of summary.sessions ?? []) {
        if (outcome.source_key && !sourceKeys.includes(outcome.source_key)) sourceKeys.push(outcome.source_key);
      }
      if (typeof payload.source_key === 'string' && payload.source_key && !sourceKeys.includes(payload.source_key)) {
        sourceKeys.push(payload.source_key);
      }
      const durationMs = nowMs() - started;
      const resultPayload = buildJobResultFromSummary(summary, {
        mode: job.kind === 'catchup' ? 'catchup' : 'deposit',
        trigger: 'auto',
        durationMs,
        sourceKeys,
        dream,
        selectionSkipped,
      });
      const signaledPages = summary.pages.filter((p) => p.signal_active);
      const failedPages = signaledPages.filter((p) => Boolean(p.error));
      const allFailed = summary.note === 'all_pages_failed';
      if (allFailed) {
        const msg = String(
          resultPayload.error ??
            `all ${failedPages.length} signaled page(s) failed (${failedPages[0]?.page ?? 'page'}: ${failedPages[0]?.error ?? 'error'})`,
        ).slice(0, 500);
        this.store.updateJob(job.id, {
          status: 'failed',
          error: msg,
          finished_at: nowMs(),
          payload: JSON.stringify({
            ...payload,
            trigger: 'auto',
            source_keys: sourceKeys,
            ...(selectionSkipped.length > 0 ? { selection_skipped: selectionSkipped } : {}),
            result: resultPayload,
          }),
        });
        this.store.addMetric('job_error', {
          project_key: job.project_key,
          detail: { kind: job.kind, session_id: job.session_id, error: msg },
        });
        this.log(`job ${job.id} deposit failed in ${durationMs}ms: ${msg}`);
        return;
      }
      this.store.updateJob(job.id, {
        status: 'done',
        finished_at: nowMs(),
        payload: JSON.stringify({
          ...payload,
          trigger: 'auto',
          source_keys: sourceKeys,
          ...(selectionSkipped.length > 0 ? { selection_skipped: selectionSkipped } : {}),
          result: resultPayload,
        }),
      });
      const errNote = failedPages.length > 0 ? ` errors=${failedPages.length} (${failedPages[0].page}: ${failedPages[0].error})` : '';
      this.log(
        `job ${job.id} deposit done in ${durationMs}ms: created=${summary.totals.created} updated=${summary.totals.updated} skipped=${summary.sessions_skipped.length}${errNote}`,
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
  /** SessionStart events spooled while the daemon was down are picked up on startup. */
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
      const full = path.join(this.cfg.spoolDir, f);
      const payload = safeJsonParse<Record<string, unknown>>(fs.readFileSync(full, 'utf8'));
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
      if (!payload) continue;
      const event = typeof payload.event === 'string' ? payload.event : '';
      if (event !== 'SessionStart') continue;
      const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined;
      const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : undefined;
      try {
        const project = this.resolveProjectFromParams(payload);
        const sourceKey = this.resolveEventSourceKey(payload, cwd ?? this.cfg.projectRoot);
        let settings: Settings | null = null;
        let settingsInvalid = false;
        try {
          settings = loadSettings(this.cfg.home);
        } catch (e: any) {
          settingsInvalid = true;
          this.log(`spooled SessionStart ignored: invalid user settings: ${String(e?.message ?? e).slice(0, 300)}`);
        }
        if (settingsInvalid) continue;
        if (settings) {
          if (sourceKey === UNKNOWN_SOURCE_KEY) continue;
          const activation = resolveActivation(settings, sourceKey);
          if (activation === 'off') {
            this.log(`spooled SessionStart ignored (source off, exclude=${sessionId ?? 'none'})`);
            continue;
          }
          this.ensureSourceActivation(sourceKey, this.eventTime(payload));
        }
        const jobPayload = this.buildCatchupPayload(payload, sourceKey, sessionId, cwd);
        const enq = this.store.enqueueJob('catchup', project.project_key, null, jobPayload);
        if (enq) {
          this.lastEnqueueAt = nowMs();
          this.log(`spooled SessionStart re-enqueued (exclude=${sessionId ?? 'none'})`);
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