import type { HarnessId, ManualStep } from './adapters/types';
import type { CodexProviderInfo } from './codex-config';
import type { InstallPlan } from './installer';
import type {
  ColdStartRule,
  DepositSummary,
  GenerationError,
  GenerationReport,
  HarnessModules,
  MetricsSummary,
  PageCatalogEntry,
  Provider,
  SearchResult,
  SetupDraft,
  WikiPageSummary,
} from './types';

export interface DaemonRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface DaemonResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface DaemonErrorShape {
  code: string;
  message: string;
}

export function makeError(code: string, message: string): DaemonErrorShape {
  return { code, message };
}

export type StatusResult = {
  daemon: {
    pid: number;
    uptime_ms: number;
    idle_timeout_ms: number;
    queued_jobs: number;
    running: boolean;
  };
  /** The project this daemon serves (one daemon per project directory). */
  project: {
    project_key: string;
    name: string;
    roots: string[];
    counts: Record<string, { active: number; invalidated: number }>;
    active: number;
    invalidated: number;
  };
  projects: Array<{
    project_key: string;
    name: string;
    roots: string[];
    counts: Record<string, { active: number; invalidated: number }>;
    active: number;
    invalidated: number;
  }>;
  catalog: PageCatalogEntry[];
  config_source: 'project' | 'default';
  totals: { active: number; invalidated: number; revisions: number };
  metrics: MetricsSummary;
  llm: {
    mode: string;
    codex_home?: string;
    codex_bin?: string;
    agy_bin?: string;
    provider?: CodexProviderInfo;
    configured_provider?: ConfiguredProviderStatus;
  };
  dream?: DreamStatus;
};

export interface ConfiguredProviderStatus {
  source: 'settings' | 'mock' | 'legacy' | 'invalid';
  kind: string;
  model?: string;
  baseUrl?: string;
  keyEnv?: string;
  keyConfigured?: boolean;
  error?: string;
}

export interface DreamStatus {
  auto_enabled: boolean;
  memory_md_exists: boolean;
  memory_md_path: string;
  pinned_md_exists: boolean;
  wiki_pages: WikiPageSummary[];
  last_run_at: string | null;
  last_revision_id: number | null;
  last_summary: string | null;
}

export type BootstrapResult = DepositSummary & { project: { project_key: string; name: string } };
export type GenerateResult = GenerationReport;

export interface RecentJobView {
  id: number;
  kind: string;
  session_id: string | null;
  status: string;
  created_at: number;
  finished_at: number | null;
  error: string | null;
  result: Record<string, unknown> | null;
  trigger: 'manual' | 'auto' | null;
  source_keys: string[];
  duration_ms: number;
  usage: { tokens_in: number; tokens_out: number; llm_calls: number | null };
  skipped: Array<{ session_id: string; reason: string }>;
  errors: GenerationError[];
}

export interface RecentJobsResult {
  project: Record<string, unknown>;
  jobs: RecentJobView[];
}
export type SearchRpcResult = SearchResult;

// ---------------------------------------------------------------- trial & usage

export type TrialStatus = 'extracted' | 'empty' | 'low_signal' | 'no_signal' | 'failed';

/** One temporary extraction operation shown as a trial sample; never applied to project storage. */
export interface TrialItem {
  page: string;
  op: 'create' | 'update' | 'invalidate';
  item_id?: string;
  title?: string;
  fields?: Record<string, string>;
  reason?: string;
}

export interface TrialResult {
  /** True when extraction completed (even if the model returned no operations). */
  ok: boolean;
  status: TrialStatus;
  session: { sourceKey: string; sessionId: string; path: string; lastActiveMs: number };
  /** Temporary sample extracted without reconcile/apply; never persisted as formal progress. */
  items: TrialItem[];
  pages: Array<{ page: string; op_count: number }>;
  /** Model call purposes attempted (at most one `deposit_extract`). */
  calls: string[];
  call_count: number;
  duration_ms: number;
  model_duration_ms: number | null;
  /** Provider-reported usage; null means unknown (never zero). */
  tokens_in: number | null;
  tokens_out: number | null;
  usage_known: boolean;
  model?: string;
  channel?: string;
  error?: string;
  note?: string;
}

/**
 * One historical usage record for previewing a plan. Fields that the provider did not report stay
 * null; a missing count is unknown and must never be coerced to zero.
 */
export interface UsageSample {
  model: string | null;
  /** Sessions processed by the sample; used as the linear scaling basis. */
  sessions: number;
  calls: number | null;
  duration_ms: number;
  tokens_in: number | null;
  tokens_out: number | null;
  /** Stage kind; plan previews compare `extract` samples by default. */
  kind: string;
  source?: 'local' | 'reference';
}

export interface UsageEstimate {
  /** False when no comparable sample exists; numeric fields stay null. */
  known: boolean;
  sample_count: number;
  sessions: number;
  model: string | null;
  kind: string;
  source: 'none' | 'local' | 'reference' | 'mixed';
  calls: number | null;
  duration_ms: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  /** Human-readable basis for the estimate (sample count, model, scale) or why it is unknown. */
  basis: string;
}

export interface UsageReferenceSample {
  recorded_at: string;
  channel: string;
  note: string;
  samples: UsageSample[];
}

export interface PagesResult {
  project_key: string;
  config_source: 'project' | 'default';
  pages: PageCatalogEntry[];
  memory_md: {
    exists: boolean;
    path: string;
    last_run_at: string | null;
  };
  wiki: WikiPageSummary[];
}

// ---------------------------------------------------------------- setup

export type SetupStageId =
  | 'understand'
  | 'sources'
  | 'provider'
  | 'authorization'
  | 'strategy'
  | 'confirm'
  | 'execute';

export type SetupState = 'new' | 'configured' | 'legacy_install' | 'invalid_settings';

export interface SetupStage {
  id: SetupStageId;
  order: number;
  title: string;
  description: string;
  decisions: string[];
}

export interface SetupHostOption {
  id: HarnessId;
  label: string;
  description: string;
}

export interface SetupModuleOption {
  id: keyof HarnessModules;
  label: string;
  description: string;
  impact: string;
  disabled_behavior: string;
  default: boolean;
  host_files: Record<HarnessId, string[]>;
}

export interface SetupOptions {
  version: 1;
  stages: SetupStage[];
  hosts: SetupHostOption[];
  modules: SetupModuleOption[];
  dreaming: { default: boolean; description: string; disabled_behavior: string };
  cold_start: {
    modes: Array<{ mode: ColdStartRule['mode']; label: string; description: string; default_limit?: number }>;
    default_window_days: number;
    default_limit: number;
  };
  new_project_policy: Array<{ value: boolean; label: string; description: string }>;
  git_ignore: {
    default: boolean;
    description: string;
    disabled_behavior: string;
    non_git_behavior: string;
    rule: string;
  };
  providers: Array<{
    kind: Provider['kind'];
    label: string;
    description: string;
    fields: string[];
  }>;
  usage: { reference: UsageReferenceSample; note: string };
  defaults: SetupDraft;
}

export interface SetupProviderInfo {
  configured: boolean;
  source: 'draft' | 'settings' | 'missing' | 'invalid';
  kind?: string;
  model?: string;
  baseUrl?: string;
  keyEnv?: string;
  keyConfigured?: boolean;
  summary: string;
  error?: string;
}

export interface SetupProviderCheck extends SetupProviderInfo {
  /** Local configuration check only; never a model call. */
  local: { ok: boolean; detail: string };
  /** Local config passed but real connectivity is unverified; verifying requires one explicit call. */
  needs_trial_request: boolean;
  trial_requires_consent: boolean;
  can_trial: boolean;
  shared_with_dreaming: boolean;
  data_sent: string[];
}

export interface SetupBlocker {
  code: string;
  stage: SetupStageId | 'draft';
  message: string;
  severity?: 'error' | 'warning';
}

export interface HostReadiness {
  harness: HarnessId;
  label: string;
  selected: boolean;
  detected: boolean;
  installed: boolean;
  enabled_modules: HarnessModules;
  missing_modules: Array<keyof HarnessModules>;
  missing_files: string[];
  tool_available: boolean;
  manual_steps: ManualStep[];
  trust: 'pending' | 'not_required';
}

export interface SetupSelectionSession {
  sourceKey: string;
  sessionId: string;
  path: string;
  lastActiveMs: number;
  incrementalFromMs?: number;
}

export interface SetupSelectionSkipped extends SetupSelectionSession {
  reason: string;
}

export interface SetupSelection {
  mode: 'cold' | 'incremental';
  selected: SetupSelectionSession[];
  skipped: SetupSelectionSkipped[];
  selected_count: number;
  skipped_count: number;
  source_modes: Record<string, 'cold' | 'incremental'>;
  active_source_keys: string[];
  cold_source_keys: string[];
  incremental_source_keys: string[];
  by_source: Record<string, { selected: number; skipped: number; mode?: 'cold' | 'incremental' }>;
}

export interface SetupProjectSessionView {
  sessionId: string;
  sourceKey: string;
  path: string;
  lastActiveMs: number;
  processed: boolean;
  status: 'processed' | 'pending' | 'changed' | 'missing';
  reason?: string;
}

export interface SetupProjectView {
  projectId: string;
  sourceKey: string;
  name: string;
  root: string;
  target_root: boolean;
  enabled: boolean;
  activation: 'off' | 'first' | 'active';
  enabled_at: number | null;
  history_applied: boolean;
  counts: { total: number; processed: number; pending: number };
  sessions: SetupProjectSessionView[];
}

export interface SetupAgentView {
  harness: HarnessId;
  label: string;
  selected: boolean;
  detected: boolean;
  readiness: HostReadiness;
  projects: SetupProjectView[];
  counts: { projects: number; sessions: number; processed: number; pending: number };
}

export interface SetupHistoryEntry {
  id: number;
  kind: string;
  status: string;
  trigger: 'manual' | 'auto' | null;
  created_at: number;
  finished_at: number | null;
  duration_ms: number;
  source_keys: string[];
  sessions_selected?: number;
  sessions_processed?: number;
  sessions_failed?: number;
  totals?: {
    created: number;
    updated: number;
    invalidated: number;
    skipped: number;
    llm_calls: number;
    tokens_in: number;
    tokens_out: number;
  };
  usage?: { tokens_in: number; tokens_out: number; llm_calls: number | null };
  skipped: Array<{ session_id: string; reason: string }>;
  errors: unknown[];
  error: string | null;
  summary?: string | null;
}

export interface SetupStatusView {
  available: boolean;
  project_key: string;
  name: string;
  roots: string[];
  config: {
    exists: boolean;
    path: string;
    source: 'project' | 'default' | 'invalid';
    valid: boolean;
    pages: number;
    error?: string;
  };
  memory_dir_exists: boolean;
  store_exists: boolean;
  setup_state: SetupState;
  totals: { active: number; invalidated: number; revisions: number };
  pages: Array<{ page: string; active: number; invalidated: number }>;
  metrics: MetricsSummary;
  dream: {
    auto_enabled: boolean;
    memory_md_exists: boolean;
    wiki_pages: WikiPageSummary[];
    last_run_at: string | null;
    last_summary: string | null;
    last_revision_id: number | null;
  };
  last_generation: SetupHistoryEntry | null;
}

export interface SetupInspect {
  version: 1;
  generated_at: string;
  project: {
    project_key: string;
    name: string;
    roots: string[];
    target_root: string;
    config_path: string;
    memory_dir: string;
  };
  setup_state: SetupState;
  existing_install: boolean;
  draft: SetupDraft;
  settings: {
    exists: boolean;
    valid: boolean;
    path: string;
    error?: string;
    diagnostic?: Record<string, unknown>;
  };
  provider: SetupProviderInfo;
  agents: SetupAgentView[];
  status: SetupStatusView;
  history: SetupHistoryEntry[];
  manual_steps: ManualStep[];
  warnings: SetupBlocker[];
}

export interface SetupCheck {
  version: 1;
  generated_at: string;
  setup_state: SetupState;
  draft: SetupDraft;
  ok: boolean;
  authorization_ready: boolean;
  execution_ready: boolean;
  trial_ready: boolean;
  provider: SetupProviderCheck;
  sources: Array<{
    harness: HarnessId;
    selected: boolean;
    detected: boolean;
    projects: number;
    sessions: number;
    processed: number;
    pending: number;
    enabled_projects: number;
  }>;
  hosts: HostReadiness[];
  blockers: SetupBlocker[];
  warnings: SetupBlocker[];
  confirmation: {
    required: true;
    planned_writes: number;
    model_calls: 0;
    trial_requires_consent: boolean;
  };
  manual_steps: ManualStep[];
}

export interface SetupUsagePlan {
  sessions: number;
  expected_batches: number;
  estimate: UsageEstimate;
  reference: UsageReferenceSample;
  dreaming: { shared_provider: true; auto_after_generation: boolean; extra_steps: string[] };
  note: string;
}

export interface SetupProjectChange {
  path: string;
  action: 'create' | 'update' | 'unchanged' | 'skip';
  kind: 'settings' | 'project-config' | 'git-ignore' | 'host' | 'manifest';
  detail?: string;
  /** Landing root for project-config and git-ignore changes. */
  root?: string;
}

export interface SetupPlanTargetProject {
  harness: HarnessId;
  projectId: string;
  sourceKey: string;
  name: string;
  root: string;
  selected: number;
  skipped: number;
  mode?: 'cold' | 'incremental';
}

/** One landing root selected for onboarding: all hosts written to the same directory share it once. */
export interface SetupPlanTarget {
  root: string;
  project_key: string;
  name: string;
  memory_dir: string;
  /** True only for the launch-directory new project configured when no source project is discovered. */
  new_project: boolean;
  /** Planned project config value, or null when the existing config is invalid. */
  dreaming_enabled: boolean | null;
  sources: HarnessId[];
  projects: SetupPlanTargetProject[];
  selected: number;
  skipped: number;
  changes: SetupProjectChange[];
  writes: string[];
}

export interface SetupPlanSummary {
  project: { project_key: string; name: string; root: string };
  per_source: Array<{
    harness: HarnessId;
    selected: number;
    skipped: number;
    projects: Array<{
      name: string;
      sourceKey: string;
      root: string;
      selected: number;
      skipped: number;
      mode?: 'cold' | 'incremental';
    }>;
  }>;
  model: string;
  modules: Record<HarnessId, HarnessModules>;
  new_project_policy: 'auto' | 'manual';
  cold_start: ColdStartRule;
  ignore_git: boolean;
  files: Array<{ path: string; action: string; module?: string }>;
}

export interface SetupPlan {
  version: 1;
  generated_at: string;
  ready: boolean;
  blockers: SetupBlocker[];
  warnings: SetupBlocker[];
  draft: SetupDraft;
  selection: SetupSelection;
  provider: SetupProviderCheck;
  install: InstallPlan;
  manualSteps: ManualStep[];
  project_changes: SetupProjectChange[];
  targets: SetupPlanTarget[];
  usage: SetupUsagePlan;
  summary: SetupPlanSummary;
  confirmation: { required: true; writes: string[]; model_calls: 0 };
}

export interface SetupTrialResult extends TrialResult {
  version: 1;
  confirmed: boolean;
  provider: SetupProviderCheck;
  writes: string[];
  dreaming_calls: 0;
}

export interface SetupStepResult {
  id: string;
  status: 'applied' | 'unchanged' | 'skipped' | 'partial' | 'failed';
  detail: string;
  paths?: string[];
  error?: string;
  data?: Record<string, unknown>;
}

export type SetupGenerationVerification = {
  status: 'done' | 'partial' | 'failed' | 'empty' | 'skipped' | 'not_run';
  reason?: string;
  job_id: number | null;
  selected: number;
  processed: number;
  failed: number;
  skipped: number;
  created: number;
  updated: number;
  invalidated: number;
  tokens_in: number;
  tokens_out: number;
  llm_calls: number;
  duration_ms: number;
};

export type SetupRetrievalVerification = {
  status: 'available' | 'empty' | 'not_run';
  active_items: number;
  samples: Array<{ id: string; page: string; title: string }>;
  suggested_question?: string;
};

/** Per-landing-root verification so multi-root apply never blends progress across projects. */
export interface SetupVerificationTarget {
  root: string;
  project_key: string;
  name: string;
  new_project: boolean;
  selected: number;
  config_writes: string[];
  generation: SetupGenerationVerification;
  retrieval: SetupRetrievalVerification;
  error?: string;
}

export interface SetupVerification {
  state: 'ready' | 'pending_trust' | 'no_history' | 'no_content' | 'partial_failure' | 'failed';
  states: Array<'pending_trust' | 'no_history' | 'no_content' | 'partial_failure' | 'failed'>;
  config_writes: { status: 'applied' | 'unchanged' | 'failed'; paths: string[] };
  host_trust: { status: 'pending' | 'not_required'; steps: ManualStep[] };
  tools: { status: 'available' | 'partial' | 'unavailable'; hosts: HostReadiness[] };
  generation: SetupGenerationVerification;
  retrieval: SetupRetrievalVerification;
  targets: SetupVerificationTarget[];
  next_steps: string[];
}

export interface SetupApplyResult {
  version: 1;
  ok: boolean;
  confirmed: boolean;
  steps: SetupStepResult[];
  verification: SetupVerification;
  error?: { code: string; message: string };
}
