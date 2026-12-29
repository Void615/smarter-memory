import type { CodexProviderInfo } from './codex-config';
import type {
  DepositSummary,
  GenerationError,
  GenerationReport,
  MetricsSummary,
  PageCatalogEntry,
  SearchResult,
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
  onboarding?: OnboardingStatus;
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

export interface OnboardingStatus {
  completed: boolean;
  version: string;
  completed_at: string | null;
  project_key: string | null;
  summary: Record<string, unknown> | null;
  current_project?: {
    project_key: string;
    name: string;
    counts: Record<string, { active: number; invalidated: number }>;
    total_active: number;
    total_invalidated: number;
  };
}

export interface OnboardingPlan {
  project: { project_key: string; name: string; roots: string[] };
  sessions: Array<{
    session_id: string;
    cwd: string | null;
    transcript_path: string;
    recency: number | null;
    already_deposited: boolean;
  }>;
  existing_active: number;
  existing_invalidated: number;
  k: number;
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