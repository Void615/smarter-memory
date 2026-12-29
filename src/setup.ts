import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ensureSourceActivationState,
  getSourceActivationState,
  markSourceHistoryApplied,
  parseSourceKey,
  resolveActivation,
} from './activation';
import { antigravityPluginDir } from './adapters/antigravity';
import { claudePluginDir } from './adapters/claude';
import { skillTargetPath } from './adapters/codex';
import type { HarnessId, ManualStep } from './adapters/types';
import { resolveCodexProvider } from './codex-config';
import type { AppConfig } from './config';
import { callDaemon } from './daemon/client';
import { buildFactPack } from './deposit/stage1';
import { MAX_COMBINED_FACT_PACK_CHARS, partitionPacks } from './deposit/batches';
import { collectHostReadiness, HOST_LABELS } from './doctor';
import { listWikiPages } from './dream/engine';
import { discover, type SessionRef, type SourceProject } from './discovery';
import { planInstall, applyInstall, type InstallPlan } from './installer';
import { checkProvider, runnerFor, safeUrlLabel } from './llm';
import { MockRunner } from './llm/mock-runner';
import type { LLMRunner } from './llm/runner';
import { ensureProjectConfig, loadMemoryConfig, memoryConfigPath } from './memory-config';
import type {
  HostReadiness,
  SetupAgentView,
  SetupApplyResult,
  SetupBlocker,
  SetupCheck,
  SetupHistoryEntry,
  SetupInspect,
  SetupModuleOption,
  SetupOptions,
  SetupPlan,
  SetupPlanSummary,
  SetupProjectChange,
  SetupProjectSessionView,
  SetupProjectView,
  SetupProviderCheck,
  SetupProviderInfo,
  SetupSelection,
  SetupSelectionSession,
  SetupSelectionSkipped,
  SetupStage,
  SetupStatusView,
  SetupStepResult,
  SetupTrialResult,
  SetupUsagePlan,
  SetupVerification,
  TrialResult,
  UsageSample,
} from './protocol';
import { projectKeyForRoot, resolveProject } from './project-resolver';
import { selectSessions, type SelectionPointer } from './selection';
import { sessionKey } from './session-key';
import { readTranscript } from './session-reader';
import { defaults, diagnosticSettings, loadSettings, saveSettings, settingsFilePath } from './settings';
import { Store } from './store/store';
import { runTrial } from './trial';
import type {
  ColdStartRule,
  GenerationReport,
  HarnessModules,
  Provider,
  Settings,
  SetupDraft,
} from './types';
import { estimateUsage, USAGE_REFERENCE_SAMPLE } from './usage';
import { canonicalPath, nowMs, safeJsonParse, sha256, sleep } from './util';

const DAY_MS = 24 * 60 * 60 * 1000;
const MODULE_KEYS: readonly (keyof HarnessModules)[] = ['guidance', 'mcp', 'hook', 'dreaming', 'skill'];
const HARNESS_IDS: readonly HarnessId[] = ['codex', 'antigravity', 'claude'];
const HOST_ORDER: readonly HarnessId[] = ['codex', 'claude', 'antigravity'];
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WINDOW_DAYS_DEFAULT = 7;
const COLD_LIMIT_DEFAULT = 5;

export class SetupError extends Error {
  code: string;
  stage?: string;
  constructor(code: string, message: string, stage?: string) {
    super(message);
    this.name = 'SetupError';
    this.code = code;
    this.stage = stage;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && (HARNESS_IDS as readonly string[]).includes(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function draftFromSettings(settings: Settings): SetupDraft {
  return clone(settings) as SetupDraft;
}

function normalizeProvider(raw: unknown): Provider {
  if (!isRecord(raw)) throw new Error('provider must be an object');
  const kind = raw.kind;
  if (kind === 'api') {
    const { baseUrl, model, keyEnv } = raw;
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
      throw new Error('provider.baseUrl must be a non-empty string');
    }
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error('provider.baseUrl must be a valid URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('provider.baseUrl must use http or https');
    }
    if (typeof model !== 'string' || !model.trim()) {
      throw new Error('provider.model must be a non-empty string');
    }
    if (typeof keyEnv !== 'string' || !ENV_NAME_RE.test(keyEnv)) {
      throw new Error('provider.keyEnv must be an environment variable name, not a key value');
    }
    return { kind: 'api', baseUrl: baseUrl.trim(), model: model.trim(), keyEnv };
  }
  if (isHarnessId(kind)) return { kind };
  throw new Error('provider.kind must be codex, antigravity, claude or api');
}

function normalizeModules(raw: unknown, base: Record<HarnessId, HarnessModules>): Record<HarnessId, HarnessModules> {
  if (raw === undefined) return base;
  if (!isRecord(raw)) throw new Error('modules must be an object');
  const out = clone(base);
  for (const key of Object.keys(raw)) {
    if (!isHarnessId(key)) throw new Error(`modules: unknown harness ${key}`);
    const entry = raw[key];
    if (entry === undefined) continue;
    if (!isRecord(entry)) throw new Error(`modules.${key} must be an object`);
    for (const mk of Object.keys(entry)) {
      if (!(MODULE_KEYS as readonly string[]).includes(mk)) {
        throw new Error(`modules.${key}: unknown module ${mk}`);
      }
      const value = entry[mk];
      if (typeof value !== 'boolean') throw new Error(`modules.${key}.${mk} must be a boolean`);
      (out[key] as unknown as Record<string, boolean>)[mk] = value;
    }
  }
  return out;
}

function normalizeSources(raw: unknown): HarnessId[] {
  if (raw === undefined) throw new Error('sources is required');
  if (!Array.isArray(raw)) throw new Error('sources must be an array');
  const out: HarnessId[] = [];
  for (const entry of raw) {
    if (!isHarnessId(entry)) throw new Error(`unknown source harness ${String(entry)}`);
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function normalizePositiveInt(raw: unknown, fallback: number, where: string, integer: boolean): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new Error(`${where} must be a positive number`);
  }
  if (integer && !Number.isInteger(raw)) throw new Error(`${where} must be a positive integer`);
  return raw;
}

function normalizeColdStart(raw: unknown, base: ColdStartRule): ColdStartRule {
  if (raw === undefined) return clone(base);
  if (!isRecord(raw)) throw new Error('coldStart must be an object');
  const mode = raw.mode === undefined ? base.mode : raw.mode;
  if (mode !== 'recent' && mode !== 'window' && mode !== 'skip') {
    throw new Error('coldStart.mode must be recent, window or skip');
  }
  const out: ColdStartRule = {
    mode,
    limit: normalizePositiveInt(raw.limit, base.limit, 'coldStart.limit', true),
  };
  const windowDays = raw.windowDays === undefined ? base.windowDays : raw.windowDays;
  if (windowDays !== undefined) {
    out.windowDays = normalizePositiveInt(windowDays, WINDOW_DAYS_DEFAULT, 'coldStart.windowDays', false);
  }
  return out;
}

function normalizeOverrides(raw: unknown, base: Record<string, 'on' | 'off'>): Record<string, 'on' | 'off'> {
  if (raw === undefined) return { ...base };
  if (!isRecord(raw)) throw new Error('overrides must be an object');
  const out: Record<string, 'on' | 'off'> = {};
  for (const key of Object.keys(raw).sort()) {
    const value = raw[key];
    if (value === undefined) continue;
    if (value !== 'on' && value !== 'off') {
      throw new Error(`overrides[${JSON.stringify(key)}] must be "on" or "off"`);
    }
    out[key] = value;
  }
  return out;
}

export interface NormalizedDraft {
  draft: SetupDraft;
  providerError?: string;
  providerFromInput: boolean;
}

/** Validate and merge a (possibly partial) draft over an existing baseline without writing. */
export function normalizeSetupDraft(raw: unknown, base?: SetupDraft | null): NormalizedDraft {
  const fallback = base ?? defaults();
  const out: SetupDraft = {
    sources: [...fallback.sources],
    modules: clone(fallback.modules),
    autoEnable: fallback.autoEnable,
    windowDays: fallback.windowDays,
    coldStart: clone(fallback.coldStart),
    ignoreGit: fallback.ignoreGit,
    overrides: { ...fallback.overrides },
  };
  if (fallback.provider !== undefined) out.provider = clone(fallback.provider);
  if (raw === undefined || raw === null) return { draft: out, providerFromInput: false };
  if (!isRecord(raw)) throw new SetupError('INVALID_DRAFT', 'draft must be a JSON object', 'draft');
  let providerError: string | undefined;
  let providerFromInput = false;
  try {
    if (Object.prototype.hasOwnProperty.call(raw, 'sources')) out.sources = normalizeSources(raw.sources);
    if (Object.prototype.hasOwnProperty.call(raw, 'modules')) out.modules = normalizeModules(raw.modules, out.modules);
    if (Object.prototype.hasOwnProperty.call(raw, 'autoEnable')) {
      if (typeof raw.autoEnable !== 'boolean') throw new Error('autoEnable must be a boolean');
      out.autoEnable = raw.autoEnable;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'windowDays')) {
      out.windowDays = normalizePositiveInt(raw.windowDays, WINDOW_DAYS_DEFAULT, 'windowDays', false);
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'coldStart')) {
      out.coldStart = normalizeColdStart(raw.coldStart, out.coldStart);
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'ignoreGit')) {
      if (typeof raw.ignoreGit !== 'boolean') throw new Error('ignoreGit must be a boolean');
      out.ignoreGit = raw.ignoreGit;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'overrides')) {
      out.overrides = normalizeOverrides(raw.overrides, {});
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'provider')) {
      providerFromInput = true;
      if (raw.provider === undefined || raw.provider === null) {
        delete out.provider;
      } else {
        try {
          out.provider = normalizeProvider(raw.provider);
        } catch (err: any) {
          providerError = String(err?.message ?? err);
          delete out.provider;
        }
      }
    }
  } catch (err: any) {
    throw new SetupError('INVALID_DRAFT', String(err?.message ?? err), 'draft');
  }
  return { draft: out, providerError, providerFromInput };
}

function parsePointer(value: unknown): SelectionPointer | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (!isRecord(value)) return undefined;
  const sourceKey =
    typeof value.sourceKey === 'string'
      ? value.sourceKey
      : typeof value.source_key === 'string'
        ? value.source_key
        : '';
  const sessionId =
    typeof value.sessionId === 'string'
      ? value.sessionId
      : typeof value.session_id === 'string'
        ? value.session_id
        : '';
  if (!sourceKey || !sessionId) return undefined;
  return { sourceKey, sessionId };
}

interface DraftContext {
  settingsState: { exists: boolean; valid: boolean; settings: Settings | null; error?: string };
  request: {
    draftRaw: Record<string, unknown>;
    explicitSessions: SelectionPointer[];
    currentSession?: SelectionPointer;
  };
  draft: SetupDraft;
  providerError?: string;
  providerFromInput: boolean;
  project: { project_key: string; name: string; roots: string[] };
  config: ReturnType<typeof loadMemoryConfig>;
  setupState: 'new' | 'configured' | 'legacy_install' | 'invalid_settings';
  existingInstall: boolean;
}

function loadSettingsState(cfg: AppConfig): DraftContext['settingsState'] {
  const file = settingsFilePath(cfg.home);
  const exists = fs.existsSync(file);
  if (!exists) return { exists: false, valid: true, settings: null };
  try {
    const settings = loadSettings(cfg.home);
    if (!settings) return { exists: false, valid: true, settings: null };
    return { exists: true, valid: true, settings };
  } catch (err: any) {
    return { exists: true, valid: false, settings: null, error: String(err?.message ?? err) };
  }
}

function extractRequest(raw: unknown): DraftContext['request'] {
  if (raw === undefined || raw === null) return { draftRaw: {}, explicitSessions: [] };
  if (!isRecord(raw)) throw new SetupError('INVALID_INPUT', 'input must be a JSON object', 'draft');
  const wrapperDraft = isRecord(raw.draft) ? raw.draft : null;
  const source = wrapperDraft ?? raw;
  const draftRaw: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (k === 'draft' || k === 'explicitSessions' || k === 'explicit_sessions' || k === 'currentSession' || k === 'current_session') {
      continue;
    }
    if (k === 'session' || k === 'confirm' || k === 'confirmed' || k === 'plan') continue;
    draftRaw[k] = v;
  }
  const explicitRaw = raw.explicitSessions ?? raw.explicit_sessions ?? source.explicitSessions ?? source.explicit_sessions;
  const explicitSessions: SelectionPointer[] = [];
  if (Array.isArray(explicitRaw)) {
    for (const item of explicitRaw) {
      const pointer = parsePointer(item);
      if (pointer) explicitSessions.push(pointer);
    }
  }
  const currentRaw = raw.currentSession ?? raw.current_session ?? source.currentSession ?? source.current_session;
  const currentSession = parsePointer(currentRaw);
  return { draftRaw, explicitSessions, currentSession };
}

function buildDraftContext(cfg: AppConfig, raw: unknown): DraftContext {
  const settingsState = loadSettingsState(cfg);
  const base = settingsState.valid && settingsState.settings ? draftFromSettings(settingsState.settings) : defaults();
  const request = extractRequest(raw);
  const normalized = normalizeSetupDraft(request.draftRaw, base);
  const project = resolveProject({ cwd: cfg.projectRoot });
  const config = loadMemoryConfig(cfg.projectRoot);
  const existingInstall = fs.existsSync(cfg.manifestPath) || fs.existsSync(cfg.dbPath);
  let setupState: DraftContext['setupState'];
  if (settingsState.exists && !settingsState.valid) setupState = 'invalid_settings';
  else if (settingsState.valid && settingsState.settings) setupState = 'configured';
  else if (existingInstall) setupState = 'legacy_install';
  else setupState = 'new';
  return {
    settingsState,
    request,
    draft: normalized.draft,
    providerError: normalized.providerError,
    providerFromInput: normalized.providerFromInput,
    project,
    config,
    setupState,
    existingInstall,
  };
}

function providerInfo(
  cfg: AppConfig,
  draft: SetupDraft,
  providerError: string | undefined,
  providerFromInput: boolean,
): SetupProviderInfo {
  if (providerError) {
    return { configured: false, source: 'invalid', summary: '模型配置无效', error: providerError };
  }
  const p = draft.provider;
  if (!p) return { configured: false, source: 'missing', summary: '未选择模型' };
  const source = providerFromInput ? 'draft' : 'settings';
  if (p.kind === 'api') {
    return {
      configured: true,
      source,
      kind: 'api',
      model: p.model,
      baseUrl: safeUrlLabel(p.baseUrl),
      keyEnv: p.keyEnv,
      keyConfigured: Boolean(process.env[p.keyEnv]),
      summary: `自定义 API · ${safeUrlLabel(p.baseUrl)} · ${p.model}`,
    };
  }
  return {
    configured: true,
    source,
    kind: p.kind,
    summary: `${HOST_LABELS[p.kind]} 本机模型配置`,
  };
}

async function providerCheck(
  cfg: AppConfig,
  draft: SetupDraft,
  providerError: string | undefined,
  providerFromInput: boolean,
): Promise<SetupProviderCheck> {
  const info = providerInfo(cfg, draft, providerError, providerFromInput);
  const base: SetupProviderCheck = {
    ...info,
    local: { ok: false, detail: '' },
    needs_trial_request: false,
    trial_requires_consent: true,
    can_trial: false,
    shared_with_dreaming: true,
    data_sent: [
      '压缩后的会话内容与命令片段',
      '相关已有记忆条目',
      'Dreaming 使用项目条目、已有文档与置顶规则',
    ],
  };
  if (providerError) {
    return { ...base, local: { ok: false, detail: providerError } };
  }
  if (!draft.provider) {
    return { ...base, local: { ok: false, detail: 'no model provider selected' } };
  }
  const local = await checkProvider(draft.provider, cfg);
  return {
    ...base,
    local,
    ...(local.ok ? {} : { error: local.detail }),
    needs_trial_request: local.ok,
    can_trial: local.ok,
  };
}

function modelLabelFor(cfg: AppConfig, draft: SetupDraft): string | null {
  const p = draft.provider;
  if (!p) return null;
  if (p.kind === 'api') return p.model;
  if (p.kind === 'codex') return resolveCodexProvider(cfg.codexHome, process.env).model ?? 'codex';
  if (p.kind === 'antigravity') return process.env.SMARTER_MEMORY_AGY_MODEL || 'agy';
  if (p.kind === 'claude') return process.env.SMARTER_MEMORY_CLAUDE_MODEL || 'claude';
  return null;
}

function isMockMode(cfg: AppConfig): boolean {
  return cfg.llmMode === 'mock' || (process.env.SMARTER_MEMORY_LLM ?? '').trim().toLowerCase() === 'mock';
}

// ------------------------------------------------------------ local read-only views

function openReadOnlyDb(file: string): DatabaseSync | null {
  if (!fs.existsSync(file)) return null;
  let walPresent = false;
  try {
    const st = fs.statSync(`${file}-wal`);
    walPresent = st.size > 0;
  } catch {
    walPresent = false;
  }
  try {
    if (!walPresent) {
      // Immutable URI reads a clean WAL database without creating -wal/-shm side files.
      try {
        const abs = path.resolve(file);
        const uriPath = process.platform === 'win32' ? `/${abs.replace(/\\/g, '/')}` : abs;
        return new DatabaseSync(`file:${encodeURI(uriPath)}?immutable=1`, { readOnly: true });
      } catch {
        /* fall through to a normal read-only open */
      }
    }
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
}

function readSelectionState(cfg: AppConfig, projectKey: string): {
  hashes: Record<string, string>;
  activations: Record<string, { enabledAt: number; historyApplied: boolean }>;
} {
  const db = openReadOnlyDb(cfg.dbPath);
  if (!db) return { hashes: {}, activations: {} };
  try {
    const hashes: Record<string, string> = {};
    const rows = db
      .prepare('SELECT session_key, transcript_hash FROM sessions WHERE project_key = ?')
      .all(projectKey) as Array<{ session_key: string; transcript_hash: string | null }>;
    for (const row of rows) {
      if (row.transcript_hash) hashes[row.session_key] = row.transcript_hash;
    }
    const activations: Record<string, { enabledAt: number; historyApplied: boolean }> = {};
    const metaRows = db.prepare(`SELECT key, value FROM meta WHERE key LIKE 'source_activation:%'`).all() as Array<{
      key: string;
      value: string;
    }>;
    for (const row of metaRows) {
      const parsed = safeJsonParse<Record<string, unknown>>(row.value);
      const enabledAt = Number(parsed?.enabledAt);
      if (!parsed || !Number.isFinite(enabledAt)) continue;
      activations[row.key.slice('source_activation:'.length)] = {
        enabledAt,
        historyApplied: parsed.historyApplied === true,
      };
    }
    return { hashes, activations };
  } catch {
    return { hashes: {}, activations: {} };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

function readRootSelectionState(root: string): {
  hashes: Record<string, string>;
  activations: Record<string, { enabledAt: number; historyApplied: boolean }>;
} {
  const dbPath = path.join(root, '.smemory', 'memory.db');
  const projectKey = projectKeyForRoot(root);
  const db = openReadOnlyDb(dbPath);
  if (!db) return { hashes: {}, activations: {} };
  try {
    const hashes: Record<string, string> = {};
    const rows = db
      .prepare('SELECT session_key, transcript_hash FROM sessions WHERE project_key = ?')
      .all(projectKey) as Array<{ session_key: string; transcript_hash: string | null }>;
    for (const row of rows) {
      if (row.transcript_hash) hashes[row.session_key] = row.transcript_hash;
    }
    const activations: Record<string, { enabledAt: number; historyApplied: boolean }> = {};
    const metaRows = db.prepare(`SELECT key, value FROM meta WHERE key LIKE 'source_activation:%'`).all() as Array<{
      key: string;
      value: string;
    }>;
    for (const row of metaRows) {
      const parsed = safeJsonParse<Record<string, unknown>>(row.value);
      const enabledAt = Number(parsed?.enabledAt);
      if (!parsed || !Number.isFinite(enabledAt)) continue;
      activations[row.key.slice('source_activation:'.length)] = {
        enabledAt,
        historyApplied: parsed.historyApplied === true,
      };
    }
    return { hashes, activations };
  } catch {
    return { hashes: {}, activations: {} };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

function emptyMetrics(): SetupStatusView['metrics'] {
  return {
    llm_calls: 0,
    llm_tokens_in: 0,
    llm_tokens_out: 0,
    hooks: 0,
    hook_hits: 0,
    searches: 0,
    deposits: 0,
    deposit_skipped: 0,
    job_errors: 0,
    markdown_human_edits: 0,
    mutations: 0,
    by_kind: {},
  };
}

interface ProjectInsights {
  exists: boolean;
  totals: { active: number; invalidated: number; revisions: number };
  pages: Array<{ page: string; active: number; invalidated: number }>;
  metrics: SetupStatusView['metrics'];
  dream: {
    last_run_at: string | null;
    last_summary: string | null;
    last_revision_id: number | null;
  };
  jobs: SetupHistoryEntry[];
}

function parseJobEntry(row: Record<string, unknown>): SetupHistoryEntry {
  const payload = safeJsonParse<Record<string, unknown>>(String(row.payload ?? '{}')) ?? {};
  const result = isRecord(payload.result) ? payload.result : null;
  const totalsRaw = result?.totals ?? (isRecord(result?.extraction) ? result?.extraction?.totals : null);
  const totals = isRecord(totalsRaw)
    ? {
        created: Number(totalsRaw.created ?? 0),
        updated: Number(totalsRaw.updated ?? 0),
        invalidated: Number(totalsRaw.invalidated ?? 0),
        skipped: Number(totalsRaw.skipped ?? 0),
        llm_calls: Number(totalsRaw.llm_calls ?? 0),
        tokens_in: Number(totalsRaw.tokens_in ?? 0),
        tokens_out: Number(totalsRaw.tokens_out ?? 0),
      }
    : undefined;
  const payloadSourceKeys = Array.isArray(payload.source_keys)
    ? payload.source_keys.filter((x): x is string => typeof x === 'string')
    : typeof payload.source_key === 'string' && payload.source_key
      ? [payload.source_key]
      : [];
  const resultSourceKeys = Array.isArray(result?.source_keys)
    ? (result?.source_keys as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const rawTrigger = result?.trigger ?? payload.trigger ?? null;
  const trigger: 'manual' | 'auto' | null =
    rawTrigger === 'manual' || rawTrigger === 'auto'
      ? rawTrigger
      : rawTrigger === 'bootstrap' || rawTrigger === 'deposit' || rawTrigger === 'catchup'
        ? 'auto'
        : row.kind === 'catchup'
          ? 'auto'
          : null;
  const created = Number(row.created_at ?? 0);
  const finished = row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at);
  const durationMs = Number.isFinite(Number(result?.duration_ms))
    ? Number(result?.duration_ms)
    : finished !== null
      ? Math.max(0, finished - created)
      : 0;
  const usage =
    isRecord(result?.usage)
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
          llm_calls: totals ? totals.llm_calls : null,
        };
  const skipped = Array.isArray(result?.sessions_skipped)
    ? result.sessions_skipped
    : Array.isArray(result?.extraction)
      ? []
      : [];
  const extractionSkipped =
    isRecord(result?.extraction) && Array.isArray(result.extraction.sessions_skipped)
      ? result.extraction.sessions_skipped
      : [];
  const entry: SetupHistoryEntry = {
    id: Number(row.id ?? 0),
    kind: String(row.kind ?? ''),
    status: String(row.status ?? ''),
    trigger,
    created_at: created,
    finished_at: finished,
    duration_ms: durationMs,
    source_keys: resultSourceKeys.length > 0 ? resultSourceKeys : payloadSourceKeys,
    usage,
    skipped: (Array.isArray(skipped) && skipped.length > 0 ? skipped : extractionSkipped) as Array<{
      session_id: string;
      reason: string;
    }>,
    errors: Array.isArray(result?.errors) ? (result?.errors as unknown[]) : [],
    error: typeof row.error === 'string' ? row.error : null,
  };
  if (result?.sessions_selected !== undefined || isRecord(result?.extraction)) {
    const src = isRecord(result?.extraction) ? result.extraction : result;
    entry.sessions_selected = Number(src?.sessions_selected ?? 0);
    entry.sessions_processed = Number(src?.sessions_processed ?? 0);
    entry.sessions_failed = Number(src?.sessions_failed ?? 0);
  }
  if (totals) entry.totals = totals;
  if (typeof result?.summary === 'string') entry.summary = result.summary;
  return entry;
}

function readProjectInsights(cfg: AppConfig, projectKey: string, limit = 20): ProjectInsights {
  const empty: ProjectInsights = {
    exists: false,
    totals: { active: 0, invalidated: 0, revisions: 0 },
    pages: [],
    metrics: emptyMetrics(),
    dream: { last_run_at: null, last_summary: null, last_revision_id: null },
    jobs: [],
  };
  const db = openReadOnlyDb(cfg.dbPath);
  if (!db) return empty;
  try {
    const totals = { active: 0, invalidated: 0, revisions: 0 };
    const itemRows = db
      .prepare('SELECT status, COUNT(*) AS n FROM items WHERE project_key = ? GROUP BY status')
      .all(projectKey) as Array<{ status: string; n: number }>;
    for (const row of itemRows) {
      if (row.status === 'active') totals.active = row.n;
      else totals.invalidated += row.n;
    }
    const rev = db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE project_key = ?').get(projectKey) as
      | { n: number }
      | undefined;
    totals.revisions = rev?.n ?? 0;
    const pageRows = db
      .prepare('SELECT page, status, COUNT(*) AS n FROM items WHERE project_key = ? GROUP BY page, status')
      .all(projectKey) as Array<{ page: string; status: string; n: number }>;
    const pageMap = new Map<string, { page: string; active: number; invalidated: number }>();
    for (const row of pageRows) {
      const entry = pageMap.get(row.page) ?? { page: row.page, active: 0, invalidated: 0 };
      if (row.status === 'active') entry.active = row.n;
      else entry.invalidated = row.n;
      pageMap.set(row.page, entry);
    }
    const metrics = emptyMetrics();
    const metricRows = db
      .prepare(
        `SELECT kind, COUNT(*) AS count, COALESCE(SUM(tokens_in),0) AS tokens_in, COALESCE(SUM(tokens_out),0) AS tokens_out, COALESCE(SUM(latency_ms),0) AS latency_ms
         FROM metrics GROUP BY kind`,
      )
      .all() as Array<{ kind: string; count: number; tokens_in: number; tokens_out: number; latency_ms: number }>;
    for (const row of metricRows) {
      metrics.by_kind[row.kind] = {
        count: row.count,
        tokens_in: row.tokens_in,
        tokens_out: row.tokens_out,
        latency_ms: row.latency_ms,
      };
    }
    const llm = metrics.by_kind['llm_call'] ?? { count: 0, tokens_in: 0, tokens_out: 0, latency_ms: 0 };
    metrics.llm_calls = llm.count;
    metrics.llm_tokens_in = llm.tokens_in;
    metrics.llm_tokens_out = llm.tokens_out;
    metrics.hooks = metrics.by_kind['hook']?.count ?? 0;
    metrics.searches = metrics.by_kind['search']?.count ?? 0;
    metrics.deposits = metrics.by_kind['deposit']?.count ?? 0;
    metrics.deposit_skipped = metrics.by_kind['deposit_skipped']?.count ?? 0;
    metrics.job_errors = metrics.by_kind['job_error']?.count ?? 0;
    metrics.mutations = metrics.by_kind['mutation']?.count ?? 0;
    try {
      const hookRows = db.prepare(`SELECT detail FROM metrics WHERE kind = 'hook'`).all() as Array<{ detail: string }>;
      for (const row of hookRows) {
        const detail = safeJsonParse<{ hit?: boolean }>(row.detail);
        if (detail?.hit) metrics.hook_hits++;
      }
    } catch {
      /* ignore */
    }
    const meta = (key: string): string | null => {
      try {
        const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
        return row?.value ?? null;
      } catch {
        return null;
      }
    };
    const rawRev = meta('dream_last_revision_id');
    const jobs: SetupHistoryEntry[] = [];
    try {
      const jobRows = db
        .prepare('SELECT * FROM jobs WHERE project_key = ? ORDER BY id DESC LIMIT ?')
        .all(projectKey, Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;
      for (const row of jobRows) jobs.push(parseJobEntry(row));
    } catch {
      /* ignore */
    }
    return {
      exists: true,
      totals,
      pages: [...pageMap.values()].sort((a, b) => a.page.localeCompare(b.page)),
      metrics,
      dream: {
        last_run_at: meta('dream_last_run_at'),
        last_summary: meta('dream_last_summary'),
        last_revision_id: rawRev !== null && rawRev !== '' && Number.isFinite(Number(rawRev)) ? Number(rawRev) : null,
      },
      jobs,
    };
  } catch {
    return empty;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

function windowDaysFor(draft: SetupDraft): number {
  return Math.max(
    1,
    draft.windowDays || WINDOW_DAYS_DEFAULT,
    draft.coldStart.windowDays ?? 0,
  );
}

function discoverTargetProjects(
  cfg: AppConfig,
  draft: SetupDraft,
  now: number,
  opts: { explicit?: boolean; harnesses?: HarnessId[] } = {},
): { projects: SourceProject[]; errors: Array<{ harness: HarnessId; error: string }> } {
  const harnesses = opts.harnesses ?? draft.sources;
  const errors: Array<{ harness: HarnessId; error: string }> = [];
  const projects: SourceProject[] = [];
  const seen = new Set<string>();
  const sinceMs = opts.explicit ? 0 : now - windowDaysFor(draft) * DAY_MS;
  for (const harness of harnesses) {
    try {
      const found = discover(harness, sinceMs, cfg);
      for (const project of found) {
        if (seen.has(project.sourceKey)) continue;
        seen.add(project.sourceKey);
        projects.push(project);
      }
    } catch (err: any) {
      errors.push({ harness, error: String(err?.message ?? err) });
    }
  }
  return { projects, errors };
}

function buildAgentsView(cfg: AppConfig, draft: SetupDraft, readiness: HostReadiness[], now: number): SetupAgentView[] {
  const windowYears = windowDaysFor(draft);
  const sinceMs = now - windowYears * DAY_MS;
  return HOST_ORDER.map((harness): SetupAgentView => {
    const ready = readiness.find((r) => r.harness === harness) ?? {
      harness,
      label: HOST_LABELS[harness],
      selected: false,
      detected: false,
      installed: false,
      enabled_modules: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false },
      missing_modules: [],
      missing_files: [],
      tool_available: false,
      manual_steps: [],
      trust: 'not_required',
    };
    const selected = draft.sources.includes(harness);
    const projects: SetupProjectView[] = [];
    if (selected) {
      let discovered: SourceProject[] = [];
      try {
        discovered = discover(harness, sinceMs, cfg);
      } catch {
        discovered = [];
      }
      for (const project of discovered) {
        const state = readRootSelectionState(project.root);
        const activation = resolveActivation(draft, project.sourceKey);
        const enabled = activation !== 'off';
        const counts = { total: 0, processed: 0, pending: 0 };
        const sessions: SetupProjectSessionView[] = [];
        for (const ref of project.sessions) {
          counts.total++;
          let fileHash: string | null = null;
          let missing = false;
          try {
            fileHash = sha256(fs.readFileSync(ref.path));
          } catch {
            missing = true;
          }
          const stored = state.hashes[sessionKey(ref)];
          let status: SetupProjectSessionView['status'];
          let reason: string | undefined;
          if (missing) {
            status = 'missing';
            reason = 'transcript_missing';
          } else if (stored && stored === fileHash) {
            status = 'processed';
            reason = 'unchanged';
          } else if (stored !== undefined) {
            status = 'changed';
            reason = 'changed';
          } else {
            status = 'pending';
            reason = 'new';
          }
          const processed = status === 'processed';
          if (processed) counts.processed++;
          else if (status === 'pending' || status === 'changed') counts.pending++;
          sessions.push({
            sessionId: ref.sessionId,
            sourceKey: ref.sourceKey,
            path: ref.path,
            lastActiveMs: ref.lastActiveMs,
            processed,
            status,
            ...(reason ? { reason } : {}),
          });
        }
        const activationState = state.activations[project.sourceKey];
        projects.push({
          projectId: project.projectId,
          sourceKey: project.sourceKey,
          name: project.name,
          root: project.root,
          target_root: canonicalPath(project.root) === canonicalPath(cfg.projectRoot),
          enabled,
          activation,
          enabled_at: activationState?.enabledAt ?? null,
          history_applied: activationState?.historyApplied ?? false,
          counts,
          sessions,
        });
      }
    }
    const counts = {
      projects: projects.length,
      sessions: projects.reduce((s, p) => s + p.counts.total, 0),
      processed: projects.reduce((s, p) => s + p.counts.processed, 0),
      pending: projects.reduce((s, p) => s + p.counts.pending, 0),
    };
    return { harness, label: HOST_LABELS[harness], selected, detected: ready.detected, readiness: ready, projects, counts };
  });
}

function buildStatusView(cfg: AppConfig, ctx: DraftContext): SetupStatusView {
  const insights = readProjectInsights(cfg, ctx.project.project_key);
  const loaded = ctx.config;
  const configValid = loaded.ok;
  const configSource = !loaded.ok ? 'invalid' : loaded.source;
  return {
    available: ctx.existingInstall || fs.existsSync(cfg.configPath),
    project_key: ctx.project.project_key,
    name: ctx.project.name,
    roots: ctx.project.roots,
    config: {
      exists: fs.existsSync(cfg.configPath),
      path: cfg.configPath,
      source: configSource,
      valid: configValid,
      pages: loaded.ok ? loaded.config.pages.length : 0,
      ...(!loaded.ok ? { error: loaded.error } : {}),
    },
    memory_dir_exists: fs.existsSync(cfg.projectDir),
    store_exists: insights.exists,
    setup_state: ctx.setupState,
    totals: insights.totals,
    pages: insights.pages,
    metrics: insights.metrics,
    dream: {
      auto_enabled: Boolean(cfg.dreamAuto && loaded.ok && loaded.config.dream.enabled),
      memory_md_exists: fs.existsSync(cfg.memoryMdPath),
      wiki_pages: listWikiPages(cfg.wikiDir),
      last_run_at: insights.dream.last_run_at,
      last_summary: insights.dream.last_summary,
      last_revision_id: insights.dream.last_revision_id,
    },
    last_generation: insights.jobs[0] ?? null,
  };
}

function hostFiles(cfg: AppConfig): Record<HarnessId, Record<keyof HarnessModules, string[]>> {
  const claudePlugin = claudePluginDir(cfg.claudeHome);
  const agyPlugin = antigravityPluginDir(cfg.geminiHome);
  return {
    codex: {
      guidance: [path.join(cfg.codexHome, 'AGENTS.md')],
      mcp: [path.join(cfg.codexHome, 'config.toml')],
      hook: [path.join(cfg.codexHome, 'hooks.json')],
      dreaming: [],
      skill: [
        skillTargetPath(cfg, {}, 'smarter-memory'),
        skillTargetPath(cfg, {}, 'smarter-memory-ops'),
      ],
    },
    claude: {
      guidance: [path.join(cfg.claudeHome, 'CLAUDE.md')],
      mcp: [path.join(claudePlugin, '.mcp.json')],
      hook: [path.join(claudePlugin, 'hooks', 'hooks.json')],
      dreaming: [],
      skill: [
        path.join(claudePlugin, 'skills', 'smarter-memory', 'SKILL.md'),
        path.join(claudePlugin, 'skills', 'smarter-memory-ops', 'SKILL.md'),
      ],
    },
    antigravity: {
      guidance: [path.join(agyPlugin, 'rules', 'AGENTS.md')],
      mcp: [path.join(agyPlugin, 'mcp_config.json')],
      hook: [path.join(agyPlugin, 'hooks.json')],
      dreaming: [],
      skill: [
        path.join(agyPlugin, 'skills', 'smarter-memory', 'SKILL.md'),
        path.join(agyPlugin, 'skills', 'smarter-memory-ops', 'SKILL.md'),
      ],
    },
  };
}

/** Shared static choices and defaults consumed by the terminal, CLI and Skill. */
export function buildSetupOptions(cfg: AppConfig): SetupOptions {
  const stages: SetupStage[] = [
    {
      id: 'understand',
      order: 1,
      title: '了解',
      description: '项目级长期记忆、跨 Agent 复用、自动整理与纠错；说明本地存储、会话读取、模型请求、宿主行为与额度影响。',
      decisions: ['continue', 'trial', 'exit'],
    },
    {
      id: 'sources',
      order: 2,
      title: '选择来源',
      description: '先选 Codex、Claude Code、Antigravity，再按宿主查看 Project 与 Session 的最近活动、数量、已处理与待处理。',
      decisions: ['sources', 'projects', 'sessions'],
    },
    {
      id: 'provider',
      order: 3,
      title: '选择模型',
      description: '复用一个本机 Agent 的模型配置，或配置 OpenAI Compatible 的 Base URL、API Key 与 Model；生成与 Dreaming 共用同一配置。',
      decisions: ['provider', 'trial'],
    },
    {
      id: 'authorization',
      order: 4,
      title: '授权',
      description: '逐项确认使用指引、MCP、SessionStart Hook、自动 Dreaming、Skill 与 Git 忽略；宿主信任和重载步骤单列。',
      decisions: ['modules', 'ignoreGit'],
    },
    {
      id: 'strategy',
      order: 5,
      title: '选择策略',
      description: '给所选来源应用同一套历史策略（最近 N 个、近 7 天全部或跳过），另选未来新项目自动启用或手动启用。',
      decisions: ['coldStart', 'autoEnable'],
    },
    {
      id: 'confirm',
      order: 6,
      title: '确认',
      description: '核对逐宿主来源与项目、模型去向、用量参考、文件新增与修改、授权范围和新项目策略；确认前不写入、不生成。',
      decisions: ['confirm', 'back', 'cancel'],
    },
    {
      id: 'execute',
      order: 7,
      title: '执行和验证',
      description: '分开报告配置写入、宿主信任、工具可用、实际生成与检索结果，区分待信任、无历史、无有效内容、部分失败与已就绪。',
      decisions: ['apply'],
    },
  ];
  const files = hostFiles(cfg);
  const modules: SetupModuleOption[] = [
    {
      id: 'guidance',
      label: '使用指引',
      description: '给所选宿主添加托管规则，影响主动召回、纠偏和上下文占用。',
      impact: '写入宿主托管规则块（AGENTS.md / CLAUDE.md / rules），影响主动召回、纠偏与上下文占用。',
      disabled_behavior: '不写对应规则文件或块；若保留 MCP，仍会提供工具说明和初始化指引。',
      default: true,
      host_files: {
        codex: files.codex.guidance,
        claude: files.claude.guidance,
        antigravity: files.antigravity.guidance,
      },
    },
    {
      id: 'mcp',
      label: 'MCP',
      description: '挂载查询、新增和编辑工具。',
      impact: '注册宿主 MCP server，向宿主提供 memory_pages / memory_search / memory_edit / memory_add 工具。',
      disabled_behavior: '可通过 CLI 与已有 Markdown 操作，宿主不提供这些 MCP 工具。',
      default: true,
      host_files: {
        codex: files.codex.mcp,
        claude: files.claude.mcp,
        antigravity: files.antigravity.mcp,
      },
    },
    {
      id: 'hook',
      label: 'SessionStart Hook',
      description: '新会话启动时异步安排符合条件的历史整理，不阻塞对话。',
      impact: '注册 SessionStart Hook；新会话启动时异步触发启用来源的增量整理，不阻塞对话。',
      disabled_behavior: '只按要求生成；关闭 Hook 不影响用户确认的首次冷启。',
      default: true,
      host_files: {
        codex: files.codex.hook,
        claude: files.claude.hook,
        antigravity: files.antigravity.hook,
      },
    },
    {
      id: 'dreaming',
      label: '自动 Dreaming',
      description: '满足条件时额外调用同一模型生成或更新概览与专题。',
      impact: '生成完成后满足阈值时复用同一模型更新 L2 wiki 与 L3 MEMORY.md。',
      disabled_behavior: '保留已有文档，可手动触发；项目 YAML 关闭自动整理时也不自动运行。',
      default: true,
      host_files: {
        codex: files.codex.dreaming,
        claude: files.claude.dreaming,
        antigravity: files.antigravity.dreaming,
      },
    },
    {
      id: 'skill',
      label: 'Skill',
      description: '在所选宿主安装一份带参考资料的 Skill。',
      impact: '在宿主 skill 目录写入受管 Skill 文件，便于 Agent 使用同一套决策。',
      disabled_behavior: 'CLI 可独立使用；预先独立安装的 Skill 与本次受管文件区分处理。',
      default: true,
      host_files: {
        codex: files.codex.skill,
        claude: files.claude.skill,
        antigravity: files.antigravity.skill,
      },
    },
  ];
  return {
    version: 1,
    stages,
    hosts: [
      { id: 'codex', label: HOST_LABELS.codex, description: '从本机 Codex 会话与项目中读取来源' },
      { id: 'claude', label: HOST_LABELS.claude, description: '从本机 Claude Code 会话与项目中读取来源' },
      { id: 'antigravity', label: HOST_LABELS.antigravity, description: '从本机 Antigravity 会话与项目中读取来源' },
    ],
    modules,
    cold_start: {
      modes: [
        { mode: 'recent', label: '最近 N 个', description: '每个选中的 Agent Project 取窗口内最近 N 个合格会话，不足不补旧记录。', default_limit: COLD_LIMIT_DEFAULT },
        { mode: 'window', label: '近 7 天全部', description: '取窗口内全部合格会话。' },
        { mode: 'skip', label: '跳过历史', description: '不整理已有历史，仅积累启用后的新内容。' },
      ],
      default_window_days: WINDOW_DAYS_DEFAULT,
      default_limit: COLD_LIMIT_DEFAULT,
    },
    new_project_policy: [
      { value: true, label: '自动启用', description: '首次使用即启用，并按首次历史策略处理一次。' },
      { value: false, label: '手动启用', description: '显式开启前保持静默。' },
    ],
    git_ignore: {
      default: true,
      description: '只问「是否将 .smemory/ 加入 .gitignore？」',
      disabled_behavior: '不改 Git 规则；已跟踪的文件不会自动取消跟踪。',
      non_git_behavior: '非 Git 项目跳过。',
      rule: '.smemory/',
    },
    providers: [
      { kind: 'codex', label: 'Codex 本机配置', description: '复用 Codex 的模型配置，不新建另一套账户。', fields: [] },
      { kind: 'claude', label: 'Claude Code 本机配置', description: '复用 Claude Code 的模型配置。', fields: [] },
      { kind: 'antigravity', label: 'Antigravity 本机配置', description: '复用 Antigravity 的模型配置。', fields: [] },
      {
        kind: 'api',
        label: 'OpenAI Compatible 自定义服务',
        description: '直连 OpenAI Compatible 接口；密钥通过本机环境变量提供，不写入配置。',
        fields: ['baseUrl', 'model', 'keyEnv'],
      },
    ],
    usage: {
      reference: USAGE_REFERENCE_SAMPLE,
      note: '计划预览不请求模型；用量参考区分本地同类样本与本仓库参考样例，缺失时显示未知。',
    },
    defaults: defaults(),
  };
}

// ------------------------------------------------------------- selection planning

interface SelectionBuildResult {
  selection: SetupSelection;
  projects: SourceProject[];
  excludedOtherRoots: SourceProject[];
}

function buildPlanSelection(cfg: AppConfig, draft: SetupDraft, request: DraftContext['request']): SelectionBuildResult {
  const now = nowMs();
  const explicit = request.explicitSessions.length > 0;
  const discovered = discoverTargetProjects(cfg, draft, now, { explicit });
  const targetRoot = canonicalPath(cfg.projectRoot);
  const projects: SourceProject[] = [];
  const excludedOtherRoots: SourceProject[] = [];
  for (const project of discovered.projects) {
    if (canonicalPath(project.root) === targetRoot) projects.push(project);
    else excludedOtherRoots.push(project);
  }
  const state = readSelectionState(cfg, resolveProject({ cwd: cfg.projectRoot }).project_key);
  const coldProjects: SourceProject[] = [];
  const incrementalProjects: SourceProject[] = [];
  const sourceModes: Record<string, 'cold' | 'incremental'> = {};
  const enabledAt: Record<string, number> = {};
  const activeSourceKeys: string[] = [];
  const coldSourceKeys: string[] = [];
  const incrementalSourceKeys: string[] = [];
  for (const project of projects) {
    const activationState = state.activations[project.sourceKey];
    const enabled = resolveActivation(draft, project.sourceKey) !== 'off';
    if (activationState) enabledAt[project.sourceKey] = activationState.enabledAt;
    if (activationState?.historyApplied) {
      incrementalProjects.push(project);
      sourceModes[project.sourceKey] = 'incremental';
      if (enabled) {
        activeSourceKeys.push(project.sourceKey);
        incrementalSourceKeys.push(project.sourceKey);
      }
    } else {
      coldProjects.push(project);
      sourceModes[project.sourceKey] = 'cold';
      if (enabled) {
        activeSourceKeys.push(project.sourceKey);
        coldSourceKeys.push(project.sourceKey);
      }
    }
  }
  const basePolicy = {
    settings: draft,
    windowDays: draft.windowDays,
    coldStart: draft.coldStart,
    enabledAt,
    processedHashes: state.hashes,
    explicitSessions: request.explicitSessions,
    currentSession: request.currentSession,
  };
  const selected: SetupSelectionSession[] = [];
  const skipped: SetupSelectionSkipped[] = [];
  if (coldProjects.length > 0) {
    const res = selectSessions(coldProjects, { ...basePolicy, mode: 'cold' }, now);
    for (const s of res.selected) {
      selected.push({
        sourceKey: s.sourceKey,
        sessionId: s.sessionId,
        path: s.path,
        lastActiveMs: s.lastActiveMs,
        ...(s.incrementalFromMs !== undefined ? { incrementalFromMs: s.incrementalFromMs } : {}),
      });
    }
    for (const s of res.skipped) {
      skipped.push({
        sourceKey: s.sourceKey,
        sessionId: s.sessionId,
        path: s.path,
        lastActiveMs: s.lastActiveMs,
        reason: s.reason,
      });
    }
  }
  if (incrementalProjects.length > 0) {
    const res = selectSessions(incrementalProjects, { ...basePolicy, mode: 'incremental' }, now);
    for (const s of res.selected) {
      selected.push({
        sourceKey: s.sourceKey,
        sessionId: s.sessionId,
        path: s.path,
        lastActiveMs: s.lastActiveMs,
        ...(s.incrementalFromMs !== undefined ? { incrementalFromMs: s.incrementalFromMs } : {}),
      });
    }
    for (const s of res.skipped) {
      skipped.push({
        sourceKey: s.sourceKey,
        sessionId: s.sessionId,
        path: s.path,
        lastActiveMs: s.lastActiveMs,
        reason: s.reason,
      });
    }
  }
  const bySource: SetupSelection['by_source'] = {};
  for (const project of projects) {
    bySource[project.sourceKey] = {
      selected: 0,
      skipped: 0,
      mode: sourceModes[project.sourceKey],
    };
  }
  for (const s of selected) {
    if (!bySource[s.sourceKey]) bySource[s.sourceKey] = { selected: 0, skipped: 0 };
    bySource[s.sourceKey].selected++;
  }
  for (const s of skipped) {
    if (!bySource[s.sourceKey]) bySource[s.sourceKey] = { selected: 0, skipped: 0 };
    bySource[s.sourceKey].skipped++;
  }
  const mode: SetupSelection['mode'] =
    incrementalProjects.length > 0 && coldProjects.length === 0 ? 'incremental' : 'cold';
  return {
    selection: {
      mode,
      selected,
      skipped,
      selected_count: selected.length,
      skipped_count: skipped.length,
      source_modes: sourceModes,
      active_source_keys: activeSourceKeys,
      cold_source_keys: coldSourceKeys,
      incremental_source_keys: incrementalSourceKeys,
      by_source: bySource,
    },
    projects,
    excludedOtherRoots,
  };
}

function expectedBatchesFor(cfg: AppConfig, selected: SetupSelectionSession[]): number {
  if (selected.length === 0) return 0;
  try {
    const loaded = loadMemoryConfig(cfg.projectRoot);
    if (!loaded.ok) return 1;
    const packs = [];
    for (const item of selected) {
      try {
        const events = readTranscript(
          item.path,
          item.incrementalFromMs !== undefined ? { afterMs: item.incrementalFromMs } : undefined,
        );
        packs.push(buildFactPack(events, item.sessionId, undefined, loaded.config.pages));
      } catch {
        /* ignore unreadable preview candidates */
      }
    }
    if (packs.length === 0) return 1;
    return Math.max(1, partitionPacks(packs, MAX_COMBINED_FACT_PACK_CHARS).length);
  } catch {
    return 1;
  }
}

function collectUsageSamples(cfg: AppConfig, projectKey: string): UsageSample[] {
  const insights = readProjectInsights(cfg, projectKey, 50);
  const samples: UsageSample[] = [];
  for (const job of insights.jobs) {
    if (job.kind !== 'generate') continue;
    const sessions = job.sessions_processed ?? 0;
    if (!(sessions > 0) || !job.totals) continue;
    const raw = readJobResultModel(cfg, job.id);
    if (raw === undefined) continue;
    samples.push({
      kind: 'extract',
      model: raw,
      sessions,
      calls: job.totals.llm_calls ?? null,
      duration_ms: job.duration_ms,
      tokens_in: job.totals.tokens_in ?? null,
      tokens_out: job.totals.tokens_out ?? null,
      source: 'local',
    });
  }
  return samples;
}

function readJobResultModel(cfg: AppConfig, jobId: number): string | null | undefined {
  const db = openReadOnlyDb(cfg.dbPath);
  if (!db) return undefined;
  try {
    const row = db.prepare('SELECT payload FROM jobs WHERE id = ?').get(jobId) as { payload: string } | undefined;
    if (!row) return undefined;
    const payload = safeJsonParse<Record<string, unknown>>(row.payload) ?? {};
    const result = isRecord(payload.result) ? payload.result : null;
    if (!result) return undefined;
    if (typeof result.model === 'string' && result.model) return result.model;
    if (typeof payload.model === 'string' && payload.model) return payload.model;
    return undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

function buildUsagePlan(
  cfg: AppConfig,
  draft: SetupDraft,
  projectKey: string,
  selected: SetupSelectionSession[],
  config: ReturnType<typeof loadMemoryConfig>,
): SetupUsagePlan {
  const model = modelLabelFor(cfg, draft);
  const samples = collectUsageSamples(cfg, projectKey);
  const estimate = estimateUsage(samples, selected.length, { model: model ?? null });
  const autoDream = Boolean(cfg.dreamAuto && config.ok && config.config.dream.enabled);
  return {
    sessions: selected.length,
    expected_batches: expectedBatchesFor(cfg, selected),
    estimate,
    reference: USAGE_REFERENCE_SAMPLE,
    dreaming: {
      shared_provider: true,
      auto_after_generation: autoDream && selected.length > 0,
      extra_steps: autoDream
        ? ['正式生成后满足条件时自动 Dreaming（同一模型配置）']
        : ['未启用自动 Dreaming；保留已有文档，可手动触发'],
    },
    note: '计划预览不调用模型；无同模型相近规模历史样本时用量为未知，参考样例不代表计价或时长承诺。',
  };
}

function buildProjectChanges(cfg: AppConfig, install: InstallPlan): SetupProjectChange[] {
  const changes: SetupProjectChange[] = [];
  if (fs.existsSync(cfg.configPath)) {
    changes.push({ path: cfg.configPath, action: 'unchanged', kind: 'project-config', detail: 'existing project memory config' });
  } else {
    changes.push({ path: cfg.configPath, action: 'create', kind: 'project-config', detail: 'default 9-page memory config' });
  }
  for (const entry of install.ignore ?? []) {
    if (entry.action === 'create' || entry.action === 'update') {
      changes.push({ path: entry.path, action: entry.action, kind: 'git-ignore', detail: '.smemory/' });
    } else if (entry.action === 'none') {
      changes.push({ path: entry.path, action: 'unchanged', kind: 'git-ignore', detail: entry.reason });
    } else {
      changes.push({ path: entry.path, action: 'skip', kind: 'git-ignore', detail: entry.reason });
    }
  }
  return changes;
}

function fallbackInstallPlan(cfg: AppConfig, draft: SetupDraft): InstallPlan {
  return {
    targets: [...draft.sources],
    modules: clone(draft.modules),
    paths: [],
    changes: [],
    manualSteps: [],
    ignore: [],
    pruneDirs: [],
    manifestChange: null,
    manifestPath: cfg.manifestPath,
    roots: [cfg.projectRoot],
    homes: { codexHome: cfg.codexHome, geminiHome: cfg.geminiHome, claudeHome: cfg.claudeHome },
    result: { targets: [...draft.sources], dryRun: false } as unknown as InstallPlan['result'],
  };
}

function planSummary(
  ctx: DraftContext,
  draft: SetupDraft,
  selection: SetupSelection,
  projects: SourceProject[],
  install: InstallPlan,
  files: Array<{ path: string; action: string; module?: string }>,
  model: string,
): SetupPlanSummary {
  const perSource: SetupPlanSummary['per_source'] = draft.sources.map((harness) => {
    const own = projects.filter((p) => p.harness === harness);
    const projectRows = own.map((p) => ({
      name: p.name,
      sourceKey: p.sourceKey,
      root: p.root,
      selected: selection.by_source[p.sourceKey]?.selected ?? 0,
      skipped: selection.by_source[p.sourceKey]?.skipped ?? 0,
      mode: selection.source_modes[p.sourceKey],
    }));
    return {
      harness,
      selected: selection.selected.filter((s) => parseSourceKey(s.sourceKey)?.harness === harness).length,
      skipped: selection.skipped.filter((s) => parseSourceKey(s.sourceKey)?.harness === harness).length,
      projects: projectRows,
    };
  });
  return {
    project: { project_key: ctx.project.project_key, name: ctx.project.name, root: cfgRoot(ctx) },
    per_source: perSource,
    model,
    modules: clone(draft.modules),
    new_project_policy: draft.autoEnable ? 'auto' : 'manual',
    cold_start: clone(draft.coldStart),
    ignore_git: draft.ignoreGit,
    files,
  };
}

function cfgRoot(ctx: DraftContext): string {
  return ctx.project.roots[0] ?? '';
}

function findDraftBlockers(
  cfg: AppConfig,
  ctx: DraftContext,
  provider: SetupProviderCheck,
): SetupBlocker[] {
  const blockers: SetupBlocker[] = [];
  if (ctx.providerError) {
    blockers.push({ code: 'provider_invalid', stage: 'provider', message: ctx.providerError });
  } else if (!ctx.draft.provider) {
    blockers.push({ code: 'provider_missing', stage: 'provider', message: '未选择模型；缺模型时不能进入正式授权和执行' });
  } else if (!provider.local.ok) {
    blockers.push({ code: 'provider_unavailable', stage: 'provider', message: provider.local.detail });
  }
  if (ctx.draft.sources.length === 0) {
    blockers.push({ code: 'sources_missing', stage: 'sources', message: '至少选择一个来源宿主' });
  }
  if (!ctx.config.ok) {
    blockers.push({
      code: 'project_config_invalid',
      stage: 'authorization',
      message: `项目记忆配置无效：${ctx.config.error}`,
    });
  }
  return blockers;
}

function warningsFor(ctx: DraftContext): SetupBlocker[] {
  const warnings: SetupBlocker[] = [];
  if (ctx.settingsState.exists && !ctx.settingsState.valid) {
    warnings.push({
      code: 'existing_settings_invalid',
      stage: 'draft',
      message: `现有用户设置无效，确认后将替换：${ctx.settingsState.error ?? 'invalid settings'}`,
      severity: 'warning',
    });
  }
  return warnings;
}

// ------------------------------------------------------------------ public: inspect

export function inspectSetup(cfg: AppConfig, raw?: unknown): SetupInspect {
  const ctx = buildDraftContext(cfg, raw);
  const now = nowMs();
  const provider = providerInfo(cfg, ctx.draft, ctx.providerError, ctx.providerFromInput);
  const readiness = collectHostReadiness(cfg, ctx.draft, {
    codexHome: cfg.codexHome,
    geminiHome: cfg.geminiHome,
    claudeHome: cfg.claudeHome,
  });
  const agents = buildAgentsView(cfg, ctx.draft, readiness, now);
  const insights = readProjectInsights(cfg, ctx.project.project_key);
  const status = buildStatusView(cfg, ctx);
  const warnings = warningsFor(ctx);
  return {
    version: 1,
    generated_at: new Date(now).toISOString(),
    project: {
      project_key: ctx.project.project_key,
      name: ctx.project.name,
      roots: ctx.project.roots,
      target_root: cfg.projectRoot,
      config_path: memoryConfigPath(cfg.projectRoot),
      memory_dir: cfg.projectDir,
    },
    setup_state: ctx.setupState,
    existing_install: ctx.existingInstall,
    draft: ctx.draft,
    settings: {
      exists: ctx.settingsState.exists,
      valid: ctx.settingsState.valid,
      path: settingsFilePath(cfg.home),
      ...(ctx.settingsState.error ? { error: ctx.settingsState.error } : {}),
      ...(ctx.settingsState.valid && ctx.settingsState.settings
        ? { diagnostic: diagnosticSettings(ctx.settingsState.settings) }
        : {}),
    },
    provider,
    agents,
    status,
    history: insights.jobs,
    manual_steps: readiness.flatMap((r) => r.manual_steps),
    warnings,
  };
}

// -------------------------------------------------------------------- public: check

export async function checkSetup(cfg: AppConfig, raw?: unknown): Promise<SetupCheck> {
  const ctx = buildDraftContext(cfg, raw);
  const now = nowMs();
  const provider = await providerCheck(cfg, ctx.draft, ctx.providerError, ctx.providerFromInput);
  const blockers = findDraftBlockers(cfg, ctx, provider);
  const warnings = warningsFor(ctx);
  const readiness = collectHostReadiness(cfg, ctx.draft, {
    codexHome: cfg.codexHome,
    geminiHome: cfg.geminiHome,
    claudeHome: cfg.claudeHome,
  });
  const agents = buildAgentsView(cfg, ctx.draft, readiness, now);
  let plannedWrites = 0;
  let manualSteps: ManualStep[] = [];
  try {
    const install = planInstall(cfg, ctx.draft, [cfg.projectRoot]);
    plannedWrites = install.paths.length + (fs.existsSync(cfg.configPath) ? 0 : 1);
    if (ctx.draft.provider) {
      const targetSettings: Settings = { ...ctx.draft, provider: ctx.draft.provider };
      const unchanged =
        ctx.settingsState.valid &&
        Boolean(ctx.settingsState.settings) &&
        sameSettings(ctx.settingsState.settings, targetSettings);
      if (!unchanged) plannedWrites += 1;
    }
    manualSteps = install.manualSteps;
  } catch (err: any) {
    blockers.push({
      code: 'install_plan_failed',
      stage: 'authorization',
      message: String(err?.message ?? err),
    });
    manualSteps = readiness.flatMap((r) => r.manual_steps);
  }
  const ok = blockers.length === 0;
  return {
    version: 1,
    generated_at: new Date(now).toISOString(),
    setup_state: ctx.setupState,
    draft: ctx.draft,
    ok,
    authorization_ready: ok,
    execution_ready: ok,
    trial_ready: provider.can_trial,
    provider,
    sources: agents.map((a) => ({
      harness: a.harness,
      selected: a.selected,
      detected: a.detected,
      projects: a.projects.length,
      sessions: a.counts.sessions,
      processed: a.counts.processed,
      pending: a.counts.pending,
      enabled_projects: a.projects.filter((p) => p.enabled).length,
    })),
    hosts: readiness,
    blockers,
    warnings,
    confirmation: {
      required: true,
      planned_writes: plannedWrites,
      model_calls: 0,
      trial_requires_consent: true,
    },
    manual_steps: manualSteps,
  };
}

// --------------------------------------------------------------------- public: plan

export async function planSetup(cfg: AppConfig, raw?: unknown): Promise<SetupPlan> {
  const ctx = buildDraftContext(cfg, raw);
  const now = nowMs();
  const provider = await providerCheck(cfg, ctx.draft, ctx.providerError, ctx.providerFromInput);
  const blockers = findDraftBlockers(cfg, ctx, provider);
  const warnings = warningsFor(ctx);
  const selectionBuild = buildPlanSelection(cfg, ctx.draft, ctx.request);
  if (selectionBuild.excludedOtherRoots.length > 0) {
    warnings.push({
      code: 'other_roots_excluded',
      stage: 'sources',
      message: `有 ${selectionBuild.excludedOtherRoots.length} 个来源项目落到其他目录，本次仅预览当前项目 ${cfg.projectRoot}`,
      severity: 'warning',
    });
  }
  let install: InstallPlan;
  try {
    install = planInstall(cfg, ctx.draft, [cfg.projectRoot]);
  } catch (err: any) {
    blockers.push({
      code: 'install_plan_failed',
      stage: 'authorization',
      message: String(err?.message ?? err),
    });
    install = fallbackInstallPlan(cfg, ctx.draft);
  }
  // (plan above may add blockers; summary still previews whatever is derivable)
  const manualSteps = install.manualSteps ?? [];
  const projectChanges = buildProjectChanges(cfg, install);
  const settingsPath = settingsFilePath(cfg.home);
  if (ctx.draft.provider) {
    const targetSettings: Settings = { ...ctx.draft, provider: ctx.draft.provider };
    const unchanged =
      ctx.settingsState.valid &&
      Boolean(ctx.settingsState.settings) &&
      sameSettings(ctx.settingsState.settings, targetSettings);
    if (!unchanged) {
      projectChanges.unshift({
        path: settingsPath,
        action: fs.existsSync(settingsPath) ? 'update' : 'create',
        kind: 'settings',
        detail: 'user-level integration settings',
      });
    }
  }
  const model = modelLabelFor(cfg, ctx.draft) ?? 'unknown';
  const usage = buildUsagePlan(cfg, ctx.draft, ctx.project.project_key, selectionBuild.selection.selected, ctx.config);
  const files: Array<{ path: string; action: string; module?: string }> = [];
  for (const change of install.changes) {
    files.push({
      path: change.path,
      action: change.action,
      ...(change.module ? { module: change.module } : {}),
    });
  }
  for (const change of projectChanges) {
    if (change.action === 'create' || change.action === 'update') {
      files.push({ path: change.path, action: change.action, module: change.kind });
    }
  }
  const writes = [...new Set([...install.paths, ...projectChanges.filter((c) => c.action === 'create' || c.action === 'update').map((c) => c.path)])];
  const summary = planSummary(ctx, ctx.draft, selectionBuild.selection, selectionBuild.projects, install, files, model);
  return {
    version: 1,
    generated_at: new Date(now).toISOString(),
    ready: blockers.length === 0,
    blockers,
    warnings,
    draft: ctx.draft,
    selection: selectionBuild.selection,
    provider,
    install,
    manualSteps,
    project_changes: projectChanges,
    usage,
    summary,
    confirmation: { required: true, writes, model_calls: 0 },
  };
}

// -------------------------------------------------------------------- public: trial

function blockedTrial(
  provider: SetupProviderCheck,
  ref: Partial<SessionRef> | undefined,
  error: string,
  confirmValue: boolean,
): SetupTrialResult {
  const session = {
    sourceKey: ref?.sourceKey ?? '',
    sessionId: ref?.sessionId ?? '',
    path: ref?.path ?? '',
    lastActiveMs: ref?.lastActiveMs ?? 0,
  };
  const trial: TrialResult = {
    ok: false,
    status: 'failed',
    session,
    items: [],
    pages: [],
    calls: [],
    call_count: 0,
    duration_ms: 0,
    model_duration_ms: null,
    tokens_in: null,
    tokens_out: null,
    usage_known: false,
    error,
  };
  return {
    ...trial,
    version: 1,
    confirmed: confirmValue,
    provider,
    writes: [],
    dreaming_calls: 0,
  };
}

function parseTrialSession(input: Record<string, unknown>): {
  sourceKey?: string;
  sessionId?: string;
  path?: string;
  lastActiveMs?: number;
} {
  const rawSession = input.session;
  if (isRecord(rawSession)) {
    const sourceKey =
      typeof rawSession.sourceKey === 'string'
        ? rawSession.sourceKey
        : typeof rawSession.source_key === 'string'
          ? rawSession.source_key
          : typeof input.sourceKey === 'string'
            ? input.sourceKey
            : undefined;
    const sessionId =
      typeof rawSession.sessionId === 'string'
        ? rawSession.sessionId
        : typeof rawSession.session_id === 'string'
          ? rawSession.session_id
          : typeof input.sessionId === 'string'
            ? input.sessionId
            : undefined;
    return {
      sourceKey,
      sessionId,
      path: typeof rawSession.path === 'string' ? rawSession.path : undefined,
      lastActiveMs: typeof rawSession.lastActiveMs === 'number' ? rawSession.lastActiveMs : undefined,
    };
  }
  if (typeof rawSession === 'string') {
    return {
      sourceKey: typeof input.sourceKey === 'string' ? input.sourceKey : undefined,
      sessionId: rawSession,
    };
  }
  if (typeof input.sessionId === 'string') {
    return {
      sourceKey: typeof input.sourceKey === 'string' ? input.sourceKey : undefined,
      sessionId: input.sessionId,
    };
  }
  return {};
}

function findDiscoveredSession(
  cfg: AppConfig,
  draft: SetupDraft,
  ids: { sourceKey?: string; sessionId: string },
): { matches: SessionRef[] } {
  const harnesses: HarnessId[] = ids.sourceKey
    ? ((): HarnessId[] => {
        const parsed = parseSourceKey(ids.sourceKey);
        return parsed ? [parsed.harness] : [...HOST_ORDER];
      })()
    : draft.sources.length > 0
      ? [...draft.sources]
      : [...HOST_ORDER];
  const matches: SessionRef[] = [];
  const seen = new Set<string>();
  for (const harness of harnesses) {
    let projects: SourceProject[] = [];
    try {
      projects = discover(harness, 0, cfg);
    } catch {
      projects = [];
    }
    for (const project of projects) {
      if (ids.sourceKey && project.sourceKey !== ids.sourceKey) continue;
      for (const ref of project.sessions) {
        if (ref.sessionId !== ids.sessionId) continue;
        const key = sessionKey(ref);
        if (seen.has(key)) continue;
        seen.add(key);
        matches.push(ref);
      }
    }
  }
  return { matches };
}

export async function trialSetup(cfg: AppConfig, input: unknown): Promise<SetupTrialResult> {
  if (!isRecord(input)) throw new SetupError('INVALID_INPUT', 'trial input must be a JSON object', 'provider');
  if (input.confirm !== true && input.confirmed !== true && input.consent !== true) {
    throw new SetupError(
      'CONFIRMATION_REQUIRED',
      'trial requires explicit confirm:true consent for one model request',
      'provider',
    );
  }
  const planInput = isRecord(input.plan) ? input.plan : null;
  const draftRaw: unknown = planInput
    ? planInput.draft
    : isRecord(input.draft)
      ? input.draft
      : (() => {
          const copy: Record<string, unknown> = { ...input };
          delete copy.confirm;
          delete copy.confirmed;
          delete copy.session;
          delete copy.sessionId;
          delete copy.sourceKey;
          delete copy.plan;
          delete copy.draft;
          return copy;
        })();
  const settingsState = loadSettingsState(cfg);
  const base = planInput
    ? defaults()
    : settingsState.valid && settingsState.settings
      ? draftFromSettings(settingsState.settings)
      : defaults();
  const normalized = normalizeSetupDraft(draftRaw, base);
  const provider = await providerCheck(cfg, normalized.draft, normalized.providerError, normalized.providerFromInput);
  const parsed = parseTrialSession(input);
  let ref: Partial<SessionRef> | undefined = {
    sourceKey: parsed.sourceKey,
    sessionId: parsed.sessionId,
    path: parsed.path,
    lastActiveMs: parsed.lastActiveMs,
  };
  if (!provider.can_trial) {
    const code = normalized.providerError
      ? 'provider_invalid'
      : !normalized.draft.provider
        ? 'provider_missing'
        : 'provider_unavailable';
    return blockedTrial(provider, ref, code, true);
  }
  if (!parsed.sessionId && !parsed.path) {
    return blockedTrial(provider, ref, 'session_required', true);
  }
  if (parsed.path && parsed.sourceKey && parsed.sessionId) {
    ref = { ...ref, sourceKey: parsed.sourceKey, sessionId: parsed.sessionId, path: parsed.path };
  } else {
    const planSelected = planInput && isRecord(planInput.selection) && Array.isArray(planInput.selection.selected)
      ? (planInput.selection.selected as Array<Record<string, unknown>>)
      : [];
    let matched: Partial<SessionRef> | undefined;
    if (parsed.sessionId) {
      const candidates = planSelected.filter((s) => {
        const id = typeof s.sessionId === 'string' ? s.sessionId : typeof s.session_id === 'string' ? s.session_id : '';
        const sk = typeof s.sourceKey === 'string' ? s.sourceKey : typeof s.source_key === 'string' ? s.source_key : '';
        return id === parsed.sessionId && (!parsed.sourceKey || sk === parsed.sourceKey);
      });
      if (candidates.length === 1) {
        const c = candidates[0];
        matched = {
          sourceKey: String(c.sourceKey ?? c.source_key),
          sessionId: String(c.sessionId ?? c.session_id),
          path: String(c.path ?? ''),
          lastActiveMs: Number(c.lastActiveMs ?? c.last_active_ms ?? 0) || 0,
        };
      } else if (candidates.length > 1 && !parsed.sourceKey) {
        return blockedTrial(provider, ref, 'session_ambiguous', true);
      }
      if (!matched && parsed.sessionId) {
        const found = findDiscoveredSession(cfg, normalized.draft, {
          sourceKey: parsed.sourceKey,
          sessionId: parsed.sessionId,
        });
        if (found.matches.length === 0) {
          return blockedTrial(provider, ref, 'session_not_found', true);
        }
        if (found.matches.length > 1 && !parsed.sourceKey) {
          return blockedTrial(provider, ref, 'session_ambiguous', true);
        }
        const pick = found.matches[0];
        matched = {
          sourceKey: pick.sourceKey,
          sessionId: pick.sessionId,
          path: pick.path,
          lastActiveMs: pick.lastActiveMs,
        };
      }
    }
    if (!matched) return blockedTrial(provider, ref, 'session_not_found', true);
    ref = matched;
  }
  if (!ref.sourceKey || !ref.sessionId || !ref.path) {
    return blockedTrial(provider, ref, 'session_not_found', true);
  }
  let lastActiveMs = ref.lastActiveMs ?? 0;
  if (!lastActiveMs && ref.path) {
    try {
      lastActiveMs = fs.statSync(ref.path).mtimeMs;
    } catch {
      lastActiveMs = 0;
    }
  }
  const runner: LLMRunner = isMockMode(cfg)
    ? new MockRunner()
    : runnerFor(normalized.draft.provider as Provider, cfg);
  const trial = await runTrial(
    { sourceKey: ref.sourceKey, sessionId: ref.sessionId, path: ref.path, lastActiveMs },
    runner,
    { cwd: cfg.projectRoot },
  );
  return {
    ...trial,
    version: 1,
    confirmed: true,
    provider,
    writes: [],
    dreaming_calls: 0,
  };
}

// -------------------------------------------------------------------- public: apply

function canonicalSettings(s: Settings | SetupDraft): Record<string, unknown> {
  const modules: Record<string, unknown> = {};
  for (const h of ['codex', 'antigravity', 'claude'] as const) {
    const m = s.modules?.[h];
    modules[h] = {
      guidance: m?.guidance !== false,
      mcp: m?.mcp !== false,
      hook: m?.hook !== false,
      dreaming: m?.dreaming !== false,
      skill: m?.skill !== false,
    };
  }
  const cold: Record<string, unknown> = { mode: s.coldStart.mode, limit: s.coldStart.limit };
  if (s.coldStart.windowDays !== undefined) cold.windowDays = s.coldStart.windowDays;
  const overrides: Record<string, string> = {};
  for (const k of Object.keys(s.overrides ?? {}).sort()) overrides[k] = s.overrides[k];
  return {
    sources: [...(s.sources ?? [])],
    modules,
    provider: s.provider ?? null,
    autoEnable: s.autoEnable,
    windowDays: s.windowDays,
    coldStart: cold,
    ignoreGit: s.ignoreGit,
    overrides,
  };
}

function sameSettings(a: Settings | SetupDraft | null, b: Settings | SetupDraft): boolean {
  if (!a) return false;
  return JSON.stringify(canonicalSettings(a)) === JSON.stringify(canonicalSettings(b));
}

async function withStoreRetry<T>(cfg: AppConfig, fn: (store: Store) => T): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const store = new Store(cfg.dbPath);
      try {
        store.db.exec('PRAGMA busy_timeout=5000');
        return fn(store);
      } finally {
        store.close();
      }
    } catch (err) {
      lastErr = err;
      const msg = String((err as { message?: unknown })?.message ?? err);
      if (!/locked|busy/i.test(msg) || attempt === 3) throw err;
      await sleep(75 * (attempt + 1));
    }
  }
  throw lastErr;
}

function emptyVerification(state: SetupVerification['state']): SetupVerification {
  return {
    state,
    states: state === 'failed' ? ['failed'] : [],
    config_writes: { status: 'failed', paths: [] },
    host_trust: { status: 'not_required', steps: [] },
    tools: { status: 'unavailable', hosts: [] },
    generation: {
      status: 'not_run',
      job_id: null,
      selected: 0,
      processed: 0,
      failed: 0,
      skipped: 0,
      created: 0,
      updated: 0,
      invalidated: 0,
      tokens_in: 0,
      tokens_out: 0,
      llm_calls: 0,
      duration_ms: 0,
    },
    retrieval: { status: 'not_run', active_items: 0, samples: [] },
    next_steps: [],
  };
}

function blockedApply(code: string, message: string): SetupApplyResult {
  return {
    version: 1,
    ok: false,
    confirmed: true,
    steps: [{ id: 'validate', status: 'failed', detail: message, error: code }],
    verification: emptyVerification('failed'),
    error: { code, message },
  };
}

export async function applySetup(cfg: AppConfig, input: unknown): Promise<SetupApplyResult> {
  if (!isRecord(input)) throw new SetupError('INVALID_INPUT', 'apply input must be a JSON object', 'confirm');
  const rawPlanInput =
    !isRecord(input.plan) &&
    (input as any).version === 1 &&
    isRecord((input as any).draft) &&
    isRecord((input as any).selection)
      ? input
      : null;
  if (input.confirm === false || input.confirmed === false) {
    throw new SetupError('CONFIRMATION_REQUIRED', 'apply was cancelled (confirm:false); nothing was written', 'confirm');
  }
  if (!rawPlanInput && input.confirm !== true && input.confirmed !== true) {
    throw new SetupError('CONFIRMATION_REQUIRED', 'apply requires a confirmed plan with confirm:true', 'confirm');
  }
  const planRaw = isRecord(input.plan) ? input.plan : rawPlanInput;
  if (!planRaw || planRaw.version !== 1 || !isRecord(planRaw.draft) || !isRecord(planRaw.selection)) {
    throw new SetupError('PLAN_REQUIRED', 'apply requires a SetupPlan produced by `setup plan`', 'confirm');
  }
  const plan = planRaw as unknown as SetupPlan;
  if (!plan.ready || (Array.isArray(plan.blockers) && plan.blockers.length > 0)) {
    const reason = (plan.blockers ?? []).map((b) => `${b.code}: ${b.message}`).join('; ') || 'plan is not ready';
    return blockedApply('plan_not_ready', reason);
  }
  const normalized = normalizeSetupDraft(plan.draft, null);
  if (normalized.providerError) return blockedApply('plan_not_ready', normalized.providerError);
  const draft = normalized.draft;
  if (!draft.provider) return blockedApply('plan_not_ready', 'provider_missing');
  const provider = await providerCheck(cfg, draft, normalized.providerError, true);
  if (!provider.local.ok) return blockedApply('plan_not_ready', provider.local.detail);
  const configNow = loadMemoryConfig(cfg.projectRoot);
  if (!configNow.ok) return blockedApply('plan_stale', `project config is invalid: ${configNow.error}`);
  const selectedRaw = Array.isArray(plan.selection.selected) ? plan.selection.selected : [];
  const selected: SetupSelectionSession[] = [];
  for (const item of selectedRaw) {
    if (
      !isRecord(item) ||
      typeof item.sourceKey !== 'string' ||
      typeof item.sessionId !== 'string' ||
      typeof item.path !== 'string' ||
      !item.path
    ) {
      return blockedApply('plan_invalid', 'confirmed selection contains an invalid session');
    }
    const identity = parseSourceKey(item.sourceKey);
    if (!identity || !draft.sources.includes(identity.harness)) {
      return blockedApply('plan_invalid', `confirmed selection source is not enabled: ${item.sourceKey}`);
    }
    if (resolveActivation(draft, item.sourceKey) === 'off') {
      return blockedApply('plan_invalid', `confirmed selection source is disabled: ${item.sourceKey}`);
    }
    selected.push({
      sourceKey: item.sourceKey,
      sessionId: item.sessionId,
      path: item.path,
      lastActiveMs: typeof item.lastActiveMs === 'number' ? item.lastActiveMs : 0,
      ...(typeof item.incrementalFromMs === 'number' ? { incrementalFromMs: item.incrementalFromMs } : {}),
    });
  }
  let installNow: InstallPlan;
  try {
    installNow = planInstall(cfg, draft, [cfg.projectRoot]);
  } catch (err: any) {
    return blockedApply('install_plan_failed', String(err?.message ?? err));
  }
  const plannedPaths = Array.isArray(plan.install?.paths) ? [...plan.install.paths].sort() : null;
  const currentPaths = [...installNow.paths].sort();
  if (!plannedPaths || JSON.stringify(plannedPaths) !== JSON.stringify(currentPaths)) {
    return blockedApply('plan_stale', 'confirmed install plan no longer matches current local state; run setup plan again');
  }
  const skippedSelection = Array.isArray(plan.selection.skipped) ? plan.selection.skipped : [];
  const steps: SetupStepResult[] = [];
  const configWritePaths: string[] = [];
  let settingsFailed = false;

  // 1. user settings
  try {
    const target: Settings = { ...draft, provider: draft.provider };
    if (sameSettings(ctxExistingSettings(cfg), target)) {
      steps.push({ id: 'settings', status: 'unchanged', detail: 'user settings already match the confirmed draft' });
    } else {
      saveSettings(cfg.home, target);
      configWritePaths.push(settingsFilePath(cfg.home));
      steps.push({
        id: 'settings',
        status: 'applied',
        detail: 'wrote user-level settings',
        paths: [settingsFilePath(cfg.home)],
      });
    }
  } catch (err: any) {
    settingsFailed = true;
    steps.push({
      id: 'settings',
      status: 'failed',
      detail: 'failed to write user settings',
      error: String(err?.message ?? err),
    });
  }
  if (settingsFailed) {
    return finalizeApply(cfg, draft, plan, steps, configWritePaths, [], null, 'skipped', null);
  }

  // 2. host modules and git ignore
  let installFailed = false;
  try {
    const touched = [
      ...installNow.paths,
      ...(installNow.manifestChange ? [installNow.manifestPath] : []),
    ];
    const noChanges = installNow.changes.length === 0 && !installNow.manifestChange;
    if (noChanges) {
      steps.push({ id: 'install', status: 'unchanged', detail: 'host modules and git ignore already match' });
    } else {
      applyInstall(installNow);
      configWritePaths.push(...touched);
      steps.push({
        id: 'install',
        status: 'applied',
        detail: `applied ${installNow.changes.length} planned change(s)`,
        paths: touched,
      });
    }
  } catch (err: any) {
    installFailed = true;
    steps.push({
      id: 'install',
      status: 'failed',
      detail: 'failed to apply host installation plan',
      error: String(err?.message ?? err),
    });
  }
  if (installFailed) {
    return finalizeApply(cfg, draft, plan, steps, configWritePaths, [], null, 'not_run', null);
  }

  // 3. project memory config asset
  try {
    const created = ensureProjectConfig(cfg.projectRoot);
    if (created) configWritePaths.push(cfg.configPath);
    steps.push({
      id: 'project',
      status: created ? 'applied' : 'unchanged',
      detail: created ? 'created project memory config' : 'project memory config already exists',
      ...(created ? { paths: [cfg.configPath] } : {}),
    });
  } catch (err: any) {
    steps.push({
      id: 'project',
      status: 'failed',
      detail: 'failed to create project memory config',
      error: String(err?.message ?? err),
    });
    return finalizeApply(cfg, draft, plan, steps, configWritePaths, [], null, 'not_run', null);
  }

  // 4. formal generation (explicitly confirmed selection only)
  let report: GenerationReport | null = null;
  let skipReason: string | null = null;
  if (selected.length === 0) {
    skipReason =
      plan.selection.mode === 'cold' && draft.coldStart.mode === 'skip'
        ? 'history_skipped'
        : plan.selection.mode === 'incremental'
          ? 'no_new_sessions'
          : 'no_history';
    steps.push({
      id: 'generate',
      status: 'skipped',
      detail: skipReason,
      data: { reason: skipReason, selected: 0 },
    });
  } else {
    try {
      report = await callDaemon<GenerationReport>(
        cfg,
        'generate',
        {
          cwd: cfg.projectRoot,
          root: cfg.projectRoot,
          mode: plan.selection.mode === 'incremental' ? 'incremental' : 'cold',
          trigger: 'manual',
          selected: selected.map((s) => ({
            sourceKey: s.sourceKey,
            sessionId: s.sessionId,
            path: s.path,
            lastActiveMs: s.lastActiveMs,
            ...(s.incrementalFromMs !== undefined ? { incrementalFromMs: s.incrementalFromMs } : {}),
          })),
          selection_skipped: skippedSelection,
        },
        { timeoutMs: 600_000 },
      );
      const status: SetupStepResult['status'] =
        report.status === 'partial' ? 'partial' : report.status === 'failed' ? 'failed' : 'applied';
      steps.push({
        id: 'generate',
        status,
        detail: `generation ${report.status}: processed=${report.extraction.sessions_processed} failed=${report.extraction.sessions_failed} skipped=${report.extraction.sessions_skipped.length}`,
        ...(report.error ? { error: report.error } : {}),
        data: {
          job_id: report.job_id,
          status: report.status,
          tokens_in: report.tokens_in,
          tokens_out: report.tokens_out,
          llm_calls: report.usage.llm_calls,
        },
      });
    } catch (err: any) {
      steps.push({
        id: 'generate',
        status: 'failed',
        detail: 'generation request failed',
        error: String(err?.message ?? err),
      });
    }
  }

  // 5. source activation boundary / history-applied marker
  try {
    if (selected.length === 0) {
      steps.push({
        id: 'activation',
        status: 'skipped',
        detail: 'no sessions selected; enable boundary will be recorded on first qualifying run',
      });
      return finalizeApply(cfg, draft, plan, steps, configWritePaths, selected, report, skipReason, null);
    }
    const activeKeys = new Set<string>();
    if (Array.isArray(plan.selection.active_source_keys)) {
      for (const k of plan.selection.active_source_keys) activeKeys.add(k);
    }
    for (const s of selected) activeKeys.add(s.sourceKey);
    const coldKeys = new Set<string>(Array.isArray(plan.selection.cold_source_keys) ? plan.selection.cold_source_keys : []);
    for (const s of selected) {
      if (!(Array.isArray(plan.selection.incremental_source_keys) && plan.selection.incremental_source_keys.includes(s.sourceKey))) {
        coldKeys.add(s.sourceKey);
      }
    }
    const validKeys = [...activeKeys].filter((key) => {
      const id = parseSourceKey(key);
      return Boolean(id && draft.sources.includes(id.harness) && resolveActivation(draft, key) !== 'off');
    });
    if (validKeys.length === 0) {
      steps.push({ id: 'activation', status: 'skipped', detail: 'no enabled source projects discovered' });
    } else {
      const now = nowMs();
      const canMarkHistory = !report || report.status === 'done' || report.status === 'empty';
      const result = await withStoreRetry(cfg, (store) => {
        let changed = false;
        for (const key of validKeys) {
          const before = getSourceActivationState(store, key);
          const ensured = ensureSourceActivationState(store, key, now);
          if (ensured.created) changed = true;
          if (coldKeys.has(key) && canMarkHistory) {
            const current = getSourceActivationState(store, key);
            if (current && !current.historyApplied) {
              markSourceHistoryApplied(store, key);
              changed = true;
            }
          }
          if (!before && ensured.created) changed = true;
        }
        return changed;
      });
      steps.push({
        id: 'activation',
        status: result ? 'applied' : 'unchanged',
        detail: result
          ? canMarkHistory
            ? 'recorded source enable boundary and history policy'
            : 'recorded source enable boundary (history policy pending retry)'
          : 'source activation state already recorded',
        ...(result ? { paths: [cfg.dbPath] } : {}),
      });
    }
  } catch (err: any) {
    steps.push({
      id: 'activation',
      status: 'failed',
      detail: 'failed to record source activation state',
      error: String(err?.message ?? err),
    });
  }

  return finalizeApply(cfg, draft, plan, steps, configWritePaths, selected, report, skipReason, null);
}

function ctxExistingSettings(cfg: AppConfig): Settings | null {
  try {
    return loadSettings(cfg.home);
  } catch {
    return null;
  }
}

function finalizeApply(
  cfg: AppConfig,
  draft: SetupDraft,
  plan: SetupPlan,
  steps: SetupStepResult[],
  configWritePaths: string[],
  selected: SetupSelectionSession[],
  report: GenerationReport | null,
  skipReason: string | null,
  forcedFailure: string | null,
): SetupApplyResult {
  const readiness = collectHostReadiness(cfg, draft, {
    codexHome: cfg.codexHome,
    geminiHome: cfg.geminiHome,
    claudeHome: cfg.claudeHome,
  });
  const manualSteps = plan.manualSteps ?? plan.install?.manualSteps ?? [];
  const hostTrust = {
    status: (manualSteps.length > 0 ? 'pending' : 'not_required') as 'pending' | 'not_required',
    steps: manualSteps,
  };
  const selectedHosts = readiness.filter((r) => r.selected);
  let toolsStatus: 'available' | 'partial' | 'unavailable';
  if (selectedHosts.length === 0) toolsStatus = 'available';
  else if (selectedHosts.every((h) => h.tool_available)) toolsStatus = 'available';
  else if (selectedHosts.some((h) => h.tool_available)) toolsStatus = 'partial';
  else toolsStatus = 'unavailable';

  const generation: SetupVerification['generation'] = {
    status: 'not_run',
    job_id: report?.job_id ?? null,
    selected: selected.length,
    processed: 0,
    failed: 0,
    skipped: 0,
    created: 0,
    updated: 0,
    invalidated: 0,
    tokens_in: 0,
    tokens_out: 0,
    llm_calls: 0,
    duration_ms: 0,
  };
  if (skipReason) {
    generation.status = 'skipped';
    generation.reason = skipReason;
  } else if (report) {
    const ext = report.extraction;
    generation.status = report.status;
    generation.selected = ext.sessions_selected;
    generation.processed = ext.sessions_processed;
    generation.failed = ext.sessions_failed;
    generation.skipped = ext.sessions_skipped.length;
    generation.created = ext.totals.created;
    generation.updated = ext.totals.updated;
    generation.invalidated = ext.totals.invalidated;
    generation.tokens_in = report.tokens_in;
    generation.tokens_out = report.tokens_out;
    generation.llm_calls = report.usage.llm_calls;
    generation.duration_ms = report.duration_ms;
  } else {
    generation.status = 'failed';
    generation.reason = 'generation_error';
  }

  const insights = readProjectInsights(cfg, resolveProject({ cwd: cfg.projectRoot }).project_key, 3);
  const samples = readActiveItemSamples(cfg, resolveProject({ cwd: cfg.projectRoot }).project_key, 3);
  const retrievalStatus: SetupVerification['retrieval']['status'] =
    !insights.exists ? 'not_run' : insights.totals.active > 0 ? 'available' : 'empty';
  const retrieval: SetupVerification['retrieval'] = {
    status: retrievalStatus,
    active_items: insights.totals.active,
    samples,
    ...(samples.length > 0
      ? { suggested_question: `关于「${samples[0].title}」记录了什么约定或事实？` }
      : {}),
  };

  const failedStep = steps.find((s) => s.status === 'failed');
  const partialStep = steps.find((s) => s.status === 'partial');
  const failed = Boolean(forcedFailure) || Boolean(failedStep) || generation.status === 'failed';
  const partial = !failed && (Boolean(partialStep) || generation.status === 'partial');
  const noHistory =
    generation.status === 'skipped' &&
    (generation.reason === 'no_history' ||
      generation.reason === 'history_skipped' ||
      (generation.reason === 'no_new_sessions' && insights.totals.active === 0));
  const noContent = generation.status === 'empty' || (generation.status === 'done' && generation.created + generation.updated + generation.invalidated === 0);
  const pendingTrust = hostTrust.status === 'pending';
  const states: SetupVerification['states'] = [];
  if (failed) states.push('failed');
  if (partial) states.push('partial_failure');
  if (pendingTrust) states.push('pending_trust');
  if (noHistory) states.push('no_history');
  if (noContent) states.push('no_content');
  let state: SetupVerification['state'] = 'ready';
  if (failed) state = 'failed';
  else if (partial) state = 'partial_failure';
  else if (pendingTrust) state = 'pending_trust';
  else if (noHistory) state = 'no_history';
  else if (noContent) state = 'no_content';

  const nextSteps: string[] = [];
  if (manualSteps.length > 0) {
    for (const step of manualSteps) nextSteps.push(step.instruction);
  }
  if (noHistory) nextSteps.push('已配置，等待所选来源的有效会话；也可在 setup 中选择历史范围或显式补录。');
  if (noContent) nextSteps.push('本次没有产生有效记忆；检查会话内容或模型配置后可重新触发生成。');
  if (partial || failed) nextSteps.push('查看 setup inspect 的 history 或 status 失败详情，重试失败会话/批次。');
  if (retrieval.suggested_question) nextSteps.push(`可向 Agent 提问验证记忆：${retrieval.suggested_question}`);
  if (nextSteps.length === 0) nextSteps.push('接入完成，可在日常使用中按需检索或让 Agent 主动记住约定。');

  const configStatus: SetupVerification['config_writes']['status'] = failedStep
    ? 'failed'
    : configWritePaths.length > 0
      ? 'applied'
      : 'unchanged';
  const verification: SetupVerification = {
    state,
    states,
    config_writes: { status: configStatus, paths: configWritePaths },
    host_trust: hostTrust,
    tools: { status: toolsStatus, hosts: readiness },
    generation,
    retrieval,
    next_steps: nextSteps,
  };
  const ok = !failed && !partial;
  const error = failedStep
    ? { code: failedStep.error ?? 'step_failed', message: failedStep.detail }
    : forcedFailure
      ? { code: forcedFailure, message: forcedFailure }
      : undefined;
  return {
    version: 1,
    ok,
    confirmed: true,
    steps,
    verification,
    ...(error ? { error } : {}),
  };
}

function readActiveItemSamples(
  cfg: AppConfig,
  projectKey: string,
  limit: number,
): Array<{ id: string; page: string; title: string }> {
  const db = openReadOnlyDb(cfg.dbPath);
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        `SELECT id, page, title FROM items WHERE project_key = ? AND status = 'active' ORDER BY protection DESC, updated_at DESC, id ASC LIMIT ?`,
      )
      .all(projectKey, limit) as Array<{ id: string; page: string; title: string }>;
    return rows.map((r) => ({ id: r.id, page: r.page, title: r.title }));
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

