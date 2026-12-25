import type { DepositSummary, MetricsSummary, SearchResult } from './types';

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
  projects: Array<{
    project_key: string;
    name: string;
    roots: string[];
    counts: Record<string, { active: number; invalidated: number }>;
    markdown_files: string[];
  }>;
  totals: { active: number; invalidated: number; revisions: number };
  metrics: MetricsSummary;
  llm: { mode: string };
};

export type BootstrapResult = DepositSummary & { project: { project_key: string; name: string } };
export type SearchRpcResult = SearchResult;