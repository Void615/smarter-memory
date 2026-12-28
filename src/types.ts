/**
 * Smarter Memory v2 — 口径:
 *  - 「生成」= agent 从 session 到第一级（L1）memory 结果的过程。
 *  - L1 结果 = 结构化条目（SQLite），按配置里的「页」组织；每页有自己的业务字段。
 *  - 条目 = 控制字段（id/status/protection/version/...，系统维护）+ 业务字段（内容本身，配置声明）。
 */

export type ItemStatus = 'active' | 'invalidated';

/** protection: 0 = 自动生成, 1 = agent 纠偏（memory_edit）, 2 = 人工（CLI / TUI） */
export type Protection = 0 | 1 | 2;

/** 业务字段定义：字段名 + 给 LLM / 人看的说明。 */
export interface FieldDef {
  name: string;
  description?: string;
}

/** 一页 = 一种 memory 结构：做什么、有哪些业务字段、收录/不收录、信号、可选 prompt。 */
export interface PageDef {
  id: string;
  title: string;
  description: string;
  fields: FieldDef[];
  include?: string;
  exclude?: string;
  /** regex source strings, matched against the Stage1 fact pack to decide whether this page runs (0-LLM gating). Empty/omitted = always run. */
  signals?: string[];
  /** optional per-page prompt template override; supports {{placeholders}}. */
  prompt?: string;
}

export interface MemoryConfigLimits {
  title_max?: number;
  field_max?: number;
}

export interface DreamConfig {
  /** Whether low-frequency background auto-triggering is enabled (default true). */
  enabled?: boolean;
  /** Minimum revision delta since last dream before deposit auto-triggers (default 5, clamped [1, 100]). */
  min_changes?: number;
  /** Minimum cooldown ms between auto-triggered dream runs on deposit (default 1_800_000, clamped [0, 86_400_000]). */
  cooldown_ms?: number;
  /** Hard line budget for L3 MEMORY.md (default 120, clamped [30, 300]). */
  max_lines?: number;
  /** Hard character budget for L3 MEMORY.md (default 6000, clamped [1000, 20000]). */
  max_chars?: number;
  /** Maximum active L2 topic wiki pages under .smemory/wiki/ (default 6, clamped [0, 20]). */
  max_wiki_pages?: number;
  /** Hard line budget per L2 topic wiki page (default 160, clamped [30, 400]). */
  wiki_max_lines?: number;
  /** Hard character budget per L2 topic wiki page (default 8000, clamped [1000, 30000]). */
  wiki_max_chars?: number;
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

/** `.smemory/config.json` (project-level generation config). */
export interface MemoryConfig {
  version?: number;
  limits?: MemoryConfigLimits;
  dream?: DreamConfig;
  prompts?: {
    extract?: string;
    reconcile?: string;
  };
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
  session_id: string | null;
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
  transcript_path: string;
  cwd?: string;
  recency?: number;
}

/** 自动沉淀仅注册 SessionStart（新会话启动时异步捞取历史未沉淀会话）；Stop 保留类型仅用于向后兼容旧钩子静默忽略。 */
export type HookEvent = 'SessionStart' | 'Stop';

export interface HookPayload {
  event: HookEvent;
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  received_at?: number;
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

export interface DepositSummary {
  project_key: string;
  kind: 'bootstrap' | 'deposit';
  sessions_selected: number;
  sessions_processed: number;
  sessions_skipped: Array<{ session_id: string; reason: string }>;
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