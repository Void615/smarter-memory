export type Category = 'nav' | 'convention' | 'pitfall' | 'recent';

export const CATEGORIES: Category[] = ['nav', 'convention', 'pitfall', 'recent'];

export interface CategoryMeta {
  id: Category;
  file: string;
  index: string;
  title: string;
  shortLabel: string;
  goal: string;
  admit: string;
  deny: string;
}

export const CATEGORY_META: Record<Category, CategoryMeta> = {
  nav: {
    id: 'nav',
    file: '01-navigation.md',
    index: '01',
    title: '代码导航与系统脉络',
    shortLabel: '导航',
    goal: '简化新任务初期的代码摸排',
    admit: '模块职责边界、核心入口位置、关键业务主链路、常用构建与验证路径',
    deny: '大段源码摘抄、完整目录树罗列、仓库 README 已有泛泛介绍',
  },
  convention: {
    id: 'convention',
    file: '02-conventions.md',
    index: '02',
    title: '业务约定与隐性约束',
    shortLabel: '约定',
    goal: '遵守项目隐性规矩，减少原则性失误',
    admit: '协作中确认的架构约束、数据与接口边界、业务特例、不可触碰的红线',
    deny: '指令文件已写明的个人通用风格、一次性临时口头要求',
  },
  pitfall: {
    id: 'pitfall',
    file: '03-pitfalls.md',
    index: '03',
    title: '踩坑与避坑经验',
    shortLabel: '避坑',
    goal: '避免重复踩坑与无效返工',
    admit: '已定位并解决的典型故障根因、被验证走不通的方案（负向知识）、环境与依赖暗坑',
    deny: '未经验证的猜测、低级拼写笔误、尚未收尾的排障流水账',
  },
  recent: {
    id: 'recent',
    file: '04-recent.md',
    index: '04',
    title: '近期业务动态与决策',
    shortLabel: '动态',
    goal: '跨会话衔接上下文，避免断片',
    admit: '近期落地的核心改动背景、阶段性技术决策及取舍依据、待续工作上下文',
    deny: '过期日常琐碎记录、已被推翻且无警示价值的旧状态',
  },
};

export function isCategory(v: unknown): v is Category {
  return typeof v === 'string' && (CATEGORIES as string[]).includes(v);
}

export interface Triggers {
  paths?: string[];
  commands?: string[];
  keywords?: string[];
  error_fingerprints?: string[];
}

export type ItemStatus = 'active' | 'invalidated';

/** protection: 0 = auto, 1 = agent-corrected (via memory_mutate), 2 = human (markdown / CLI) */
export type Protection = 0 | 1 | 2;

export interface ItemRecord {
  id: string;
  project_key: string;
  category: Category;
  title: string;
  content: string;
  triggers: Triggers;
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
  codex_project_id: string | null;
  name: string;
  roots: string[];
}

export interface ResolvedSession {
  session_id: string;
  transcript_path: string;
  cwd?: string;
  recency?: number;
}

export type HookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop';

export interface HookPayload {
  event: HookEvent;
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  received_at?: number;
}

export interface HookOutcome {
  additionalContext?: string;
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

export interface SearchItemResult {
  id: string;
  category: Category;
  title: string;
  content: string;
  triggers: Triggers;
  status: ItemStatus;
  protection: number;
  updated_at: number;
  score: number;
  relevance?: number;
  sources: SourceInfo[];
}

export interface SearchResult {
  project_key: string;
  query: string;
  strategy: 'empty' | 'short_circuit' | 'judge' | 'judge_fallback';
  routed_categories: Category[];
  candidate_count: number;
  reranked: boolean;
  tokens: { input: number; output: number };
  latency_ms: number;
  result_count: number;
  items: SearchItemResult[];
}

export interface CategoryTrace {
  category: Category;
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
  categories: CategoryTrace[];
  totals: {
    created: number;
    updated: number;
    invalidated: number;
    skipped: number;
    guards: number;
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