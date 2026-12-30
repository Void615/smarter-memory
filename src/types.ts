/**
 * Smarter Memory v2 — 口径:
 *  - 「生成」= agent 从 session 到第一级（L1）memory 结果的过程。
 *  - L1 结果 = 结构化条目（SQLite），按配置里的「页」组织；每页有自己的业务字段。
 *  - 条目 = 控制字段（id/status/protection/version/...，系统维护）+ 业务字段（内容本身，配置声明）。
 */

import type { HarnessId } from './adapters/types';

export type ItemStatus = 'active' | 'invalidated';

/** protection: 0 = 自动生成, 1 = agent 纠偏（memory_edit）, 2 = 人工（CLI） */
export type Protection = 0 | 1 | 2;

/** 业务字段定义：字段名 + 给 LLM / 人看的说明。 */
export interface FieldDef {
  name: string;
  description?: string;
}

/** 一页 = 一种 memory 结构：做什么、有哪些业务字段、收录/不收录、信号。 */
export interface PageDef {
  id: string;
  title: string;
  description: string;
  fields: FieldDef[];
  include?: string;
  exclude?: string;
  /** regex source strings, matched against the Stage1 fact pack to decide whether this page runs (0-LLM gating). Empty/omitted = always run. */
  signals?: string[];
}

export interface MemoryConfigLimits {
  title_max: number;
  field_max: number;
}

export interface DreamSection {
  /** Markdown heading text without the leading "## ". */
  heading: string;
  guidance: string;
  /** Structural role; `wiki_index` marks the section that lists active L2 wiki pointers. */
  kind?: 'wiki_index';
}

export interface DreamConfig {
  enabled: boolean;
  min_changes: number;
  max_lines: number;
  max_chars: number;
  max_wiki_pages: number;
  wiki_max_lines: number;
  wiki_max_chars: number;
  l3: {
    sections: DreamSection[];
  };
  l2: {
    guidance: string[];
  };
}

export interface GenerationIssue {
  level: 'error' | 'warning';
  /** Dotted config path, e.g. `pages.nav.fields.what`. */
  path: string;
  message: string;
}

export interface WikiPageSummary {
  slug: string;
  title: string;
  path: string;
}

export interface DreamWikiOpResult {
  slug: string;
  action: 'upsert' | 'archive';
  title: string;
  summary: string;
  line_count: number;
  char_count: number;
  applied: boolean;
  content?: string;
}

/** Resolved `.smemory/config.yaml` (project-level generation config); all defaults are concrete. */
export interface MemoryConfig {
  version: 1;
  limits: MemoryConfigLimits;
  dream: DreamConfig;
  pages: PageDef[];
}

export interface DreamGuardReport {
  truncated_lines: boolean;
  truncated_chars: boolean;
  line_count: number;
  char_count: number;
  missing_protected_ids: string[];
  appended_protected_fallback: boolean;
  resurrected_invalidated_ids: string[];
  dropped_wiki_ops: string[];
  appended_wiki_index: boolean;
  warnings: string[];
}

export interface DreamResult {
  project_key: string;
  project_name: string;
  dry_run: boolean;
  skipped: boolean;
  skip_reason?: 'no_items' | 'up_to_date';
  memory_md_path: string;
  wiki_dir: string;
  written: boolean;
  memory_md: string;
  wiki_ops: DreamWikiOpResult[];
  active_wiki_pages: WikiPageSummary[];
  summary: string;
  cited_item_ids: string[];
  input_counts: {
    active: number;
    protected_human: number;
    protected_agent: number;
    invalidated: number;
    has_pinned: boolean;
    had_previous: boolean;
  };
  guard: DreamGuardReport;
  last_revision_id: number;
  tokens_in: number;
  tokens_out: number;
  duration_ms: number;
}

/** 控制字段 follows engine invariants; 业务字段 = fields (declared by page config). */
export interface ItemRecord {
  id: string;
  project_key: string;
  page: string;
  title: string;
  fields: Record<string, string>;
  status: ItemStatus;
  protection: number;
  version: number;
  use_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  invalidated_at: number | null;
  invalidated_reason: string | null;
}

export interface RevisionRecord {
  id: number;
  item_id: string;
  project_key: string;
  action: string;
  before_json: string | null;
  after_json: string | null;
  reason: string | null;
  /** Single precise session reference (host-native ID) only when exactly one session authored the change. */
  session_id: string | null;
  /** Source-qualified session keys of all candidate sessions in the batch that produced this revision. */
  session_keys: string[];
  source: string;
  created_at: number;
}

export interface ResolvedProject {
  project_key: string;
  name: string;
  roots: string[];
}

export interface ResolvedSession {
  session_id: string;
  /** Source identity (harness + projectId) when known; absent for legacy callers without source metadata. */
  sourceKey?: string;
  transcript_path: string;
  cwd?: string;
  recency?: number;
  /** Incremental selection boundary (epoch ms): only transcript records after it are extracted. */
  incrementalFromMs?: number;
}

/** 自动沉淀仅注册 SessionStart（新会话启动时异步捞取历史未沉淀会话）；Stop 保留类型仅用于向后兼容旧钩子静默忽略。 */
export type HookEvent = 'SessionStart' | 'Stop';

export interface HookPayload {
  event: HookEvent;
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  received_at?: number;
  /** Host harness resolved by the hook bridge; preserved through spool replay. */
  harness?: HarnessId;
  /** Source identity `JSON.stringify([harness, projectId])`; preserved through spool replay. */
  sourceKey?: string;
}

export interface HookOutcome {
  hit: boolean;
  items?: string[];
  note?: string;
}

export interface SourceInfo {
  session_id: string | null;
  source: string;
  created_at: number;
  action: string;
}

/** 召回：页目录里的一个页面。 */
export interface PageCatalogEntry {
  page: string;
  title: string;
  description: string;
  fields: string[];
  count: number;
}

export interface SearchHit {
  id: string;
  page: string;
  title: string;
  fields: Record<string, string>;
  score: number;
  updated_at: number;
}

export interface SearchResult {
  project_key: string;
  page: string;
  query: string;
  candidate_count: number;
  result_count: number;
  latency_ms: number;
  items: SearchHit[];
}

export interface PageTrace {
  page: string;
  signal_active: boolean;
  evidence_count: number;
  nodes: Array<{
    name: string;
    skipped?: boolean;
    skip_reason?: string;
    tokens_in?: number;
    tokens_out?: number;
    latency_ms?: number;
    op_count?: number;
  }>;
  applied: { created: number; updated: number; invalidated: number; skipped: number };
  guards: string[];
  tokens_in: number;
  tokens_out: number;
  error?: string;
}

export type GenerationStatus = 'done' | 'partial' | 'failed' | 'empty';
export type GenerationTrigger = 'manual' | 'auto';
export type GenerationMode = 'cold' | 'incremental' | 'manual' | 'bootstrap' | 'catchup' | 'deposit';
export type DreamScheduleReason =
  | 'scheduled'
  | 'disabled'
  | 'config_disabled'
  | 'no_changes'
  | 'below_threshold'
  | 'already_queued';

/** Per-session traceable outcome of one generation run (never dropped, including failed batches). */
export interface SessionGenerationOutcome {
  session_id: string;
  source_key: string;
  session_key: string;
  status: 'processed' | 'skipped' | 'failed';
  reason?: string;
  error?: string;
  batch_index?: number | null;
  transcript_path?: string;
  transcript_hash?: string;
  incremental_from_ms?: number;
}

/** One fact-pack batch executed with a single page DAG pass. */
export interface GenerationBatchSummary {
  index: number;
  session_keys: string[];
  session_ids: string[];
  source_keys: string[];
  chars: number;
  status: 'done' | 'partial' | 'failed';
  error?: string;
  duration_ms: number;
  tokens_in: number;
  tokens_out: number;
  llm_calls: number;
  pages: PageTrace[];
}

export interface GenerationError {
  error: string;
  batch_index?: number;
  page?: string;
  session_id?: string;
  source_key?: string;
  session_key?: string;
}

export interface GenerationExtraction {
  status: GenerationStatus;
  sessions_selected: number;
  sessions_processed: number;
  sessions_failed: number;
  sessions_skipped: Array<{ session_id: string; reason: string }>;
  sessions: SessionGenerationOutcome[];
  batches: GenerationBatchSummary[];
  pages: PageTrace[];
  totals: {
    created: number;
    updated: number;
    invalidated: number;
    skipped: number;
    guards: number;
    errors?: number;
    tokens_in: number;
    tokens_out: number;
    llm_calls: number;
  };
  duration_ms: number;
  note?: string;
}

export interface GenerationDream {
  auto: boolean;
  scheduled: boolean;
  job_id: number | null;
  reason: DreamScheduleReason;
  changed: number;
  trigger: 'bootstrap' | 'deposit';
}

export interface SelectionSkippedEcho {
  sourceKey: string;
  sessionId: string;
  reason: string;
  path?: string;
  lastActiveMs?: number;
}

export interface GenerationReport {
  project: ResolvedProject;
  mode: GenerationMode;
  trigger: GenerationTrigger;
  job_id: number | null;
  status: GenerationStatus;
  extraction: GenerationExtraction;
  dream: GenerationDream;
  duration_ms: number;
  tokens_in: number;
  tokens_out: number;
  usage: { tokens_in: number; tokens_out: number; llm_calls: number };
  source_keys: string[];
  errors: GenerationError[];
  error?: string;
  selection_skipped: SelectionSkippedEcho[];
}

export interface DepositSummary {
  project_key: string;
  kind: 'bootstrap' | 'deposit';
  sessions_selected: number;
  sessions_processed: number;
  sessions_failed?: number;
  sessions_skipped: Array<{ session_id: string; reason: string }>;
  sessions?: SessionGenerationOutcome[];
  batches?: GenerationBatchSummary[];
  duration_ms?: number;
  stage1: Array<{
    session_id: string;
    original_chars: number;
    kept_chars: number;
    reduction_ratio: number;
  }>;
  pages: PageTrace[];
  totals: {
    created: number;
    updated: number;
    invalidated: number;
    skipped: number;
    guards: number;
    errors?: number;
    tokens_in: number;
    tokens_out: number;
    llm_calls: number;
  };
  note?: string;
}

export interface MetricsSummary {
  llm_calls: number;
  llm_tokens_in: number;
  llm_tokens_out: number;
  hooks: number;
  hook_hits: number;
  searches: number;
  deposits: number;
  deposit_skipped: number;
  job_errors: number;
  markdown_human_edits: number;
  mutations: number;
  by_kind: Record<string, { count: number; tokens_in: number; tokens_out: number; latency_ms: number }>;
}

// ---------------------------------------------------------------- user settings

/**
 * Shared generation/Dreaming model choice.
 * - `{ kind: HarnessId }` reuses that harness's local model configuration.
 * - `{ kind: 'api', ... }` calls an OpenAI-compatible endpoint; `keyEnv` names a local env var, never the secret value.
 */
export type Provider =
  | { kind: HarnessId }
  | { kind: 'api'; baseUrl: string; model: string; keyEnv: string };

/** Per-harness host modules. Source selection lives separately in `Settings.sources`. */
export interface HarnessModules {
  /** Managed recall instructions block (AGENTS.md / CLAUDE.md / rules). */
  guidance: boolean;
  /** Host MCP server registration. */
  mcp: boolean;
  /** SessionStart hook registration. */
  hook: boolean;
  /** Legacy host module setting. Automatic Dreaming is configured per project. */
  dreaming: boolean;
  /** Bundled skill installation for this harness. */
  skill: boolean;
}

/** Explicit per-source exception; absent from `overrides` means unset. */
export type SourceOverride = 'on' | 'off';

/**
 * Rule shared by all source projects for cold start. One-off session picks are
 * runtime input and are never persisted here.
 */
export interface ColdStartRule {
  /** `recent` = latest `limit` sessions per source project; `window` = all within the window; `skip` = no history. */
  mode: 'recent' | 'window' | 'skip';
  limit: number;
  /** Overrides `Settings.windowDays` for cold start when present. */
  windowDays?: number;
}

/** Persisted user-level integration settings (`<home>/config.yaml`). */
export interface Settings {
  /** Selected source harnesses. Unselected harnesses are never enabled. */
  sources: HarnessId[];
  modules: Record<HarnessId, HarnessModules>;
  provider: Provider;
  /** Whether newly discovered sources of selected harnesses are enabled automatically. */
  autoEnable: boolean;
  /** Rolling discovery window in days. */
  windowDays: number;
  coldStart: ColdStartRule;
  /** Append `.smemory/` to project `.gitignore`. */
  ignoreGit: boolean;
  /** Keyed by source key (`JSON.stringify([harness, projectId])`): `off` beats autoEnable; `on` enables in manual mode. */
  overrides: Record<string, SourceOverride>;
}

/** Onboarding draft: same shape as Settings, provider may be missing until the model step. */
export interface SetupDraft extends Omit<Settings, 'provider'> {
  provider?: Provider;
  /** One choice for the selected landing roots. Omit to leave their Dreaming settings alone. */
  dreaming?: boolean;
}
