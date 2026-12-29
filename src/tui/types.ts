import type { DoctorCheck } from '../doctor';
import type { BootstrapResult, OnboardingPlan, OnboardingStatus, StatusResult } from '../protocol';
import type { ItemRecord, PageCatalogEntry, RevisionRecord, SearchResult } from '../types';

/** Left navigation sections. `memory` owns the page filters underneath it. */
export type Section = 'memory' | 'deposits' | 'status' | 'ops';
/** Which pane currently receives ↑↓ / Enter. */
export type Focus = 'nav' | 'main';
export type OnboardingStep = 'welcome' | 'checks' | 'project' | 'running' | 'result' | 'error';

export interface Toast {
  text: string;
  level: 'info' | 'ok' | 'warn' | 'error';
}

export interface DetailState {
  item: ItemRecord;
  page: { id: string; title: string; fields: Array<{ name: string; description?: string }> } | null;
  revisions: RevisionRecord[];
}

/** Inline editor state for one item: rows = title, page fields…, reason. */
export interface EditState {
  itemId: string;
  fields: string[];
  values: Record<string, string>;
  original: Record<string, string>;
  reason: string;
  row: number;
  editing: boolean;
  buffer: string;
  cursor: number;
}

export interface JobResultView {
  sessions_processed?: number;
  sessions_skipped?: unknown[];
  totals?: {
    created: number;
    updated: number;
    invalidated: number;
    skipped: number;
    guards: number;
    errors?: number;
    llm_calls: number;
    tokens_in: number;
    tokens_out: number;
  };
  pages?: Array<{
    page: string;
    signal: boolean;
    applied: { created: number; updated: number; invalidated: number; skipped: number };
    guards: string[];
    error?: string;
  }>;
}

/** Row returned by the `recent_jobs` daemon RPC. */
export interface RecentJob {
  id: number;
  kind: string;
  session_id: string | null;
  status: string;
  created_at: number;
  finished_at: number | null;
  error: string | null;
  result: JobResultView | null;
}

/** Single-line input owned by the app: memory filter, onboarding cwd, dangerous-op confirm. */
export interface InputState {
  mode: 'filter' | 'cwd' | 'confirm';
  label: string;
  value: string;
  cursor: number;
  action?: string;
}

export interface OpsAction {
  id: string;
  label: string;
  desc: string;
  danger?: boolean;
  confirm?: string;
}

export const OPS_ACTIONS: OpsAction[] = [
  { id: 'init_config', label: '写出 / 修复项目配置（config.yaml）', desc: '不存在时写入默认 9 页预设；已存在则保留你的修改' },
  { id: 'install', label: '安装 / 修复 Codex SessionStart hook、MCP 与 skill', desc: '幂等写入 hooks.json / config.toml / 带参考资料的 Skill，可卸载还原' },
  { id: 'reonboard', label: '重新运行首次引导（可对当前项目重新冷启）', desc: '只重置引导标记，不清空记忆；冷启幂等，已沉淀会话自动跳过' },
  { id: 'clear', label: '清空当前项目记忆', desc: '删除当前项目的条目、修订与会话沉淀记录（不可恢复）', danger: true, confirm: 'yes' },
  { id: 'toggle_disable', label: '停用 / 启用插件', desc: '停用后 Hook 静默、MCP 报错、daemon 退出；启用即恢复' },
];

export interface UiState {
  version: string;
  color: boolean;
  cwd: string;
  screen: 'onboarding' | 'main';
  checks: DoctorCheck[];
  checksLoaded: boolean;
  onboarding: {
    step: OnboardingStep;
    status: OnboardingStatus | null;
    plan: OnboardingPlan | null;
    k: number;
    cwdInput: string;
    running: boolean;
    installing: boolean;
    spinner: number;
    result: BootstrapResult | null;
    error: string | null;
  };
  status: StatusResult | null;
  statusError: string | null;
  catalog: PageCatalogEntry[];
  items: ItemRecord[];
  itemsLoaded: boolean;
  itemsError: string | null;
  jobs: RecentJob[];
  jobsLoaded: boolean;
  jobsError: string | null;
  /** Current left-tree selection. */
  section: Section;
  pageFilter: string | 'all';
  memoryExpanded: boolean;
  focus: Focus;
  listIndex: number;
  showInvalidated: boolean;
  /** Applied in-page / cross-page query (filled by / in the memory view). */
  filter: string;
  searchResult: SearchResult | null;
  searchLoading: boolean;
  searchError: string | null;
  detail: DetailState | null;
  detailScroll: number;
  edit: EditState | null;
  jobDetail: RecentJob | null;
  opsIndex: number;
  input: InputState | null;
  showHelp: boolean;
  toast: Toast | null;
  busy: boolean;
}

export function initialState(opts: { version: string; cwd: string; color?: boolean }): UiState {
  return {
    version: opts.version,
    color: opts.color ?? true,
    cwd: opts.cwd,
    screen: 'onboarding',
    checks: [],
    checksLoaded: false,
    onboarding: {
      step: 'welcome',
      status: null,
      plan: null,
      k: 5,
      cwdInput: opts.cwd,
      running: false,
      installing: false,
      spinner: 0,
      result: null,
      error: null,
    },
    status: null,
    statusError: null,
    catalog: [],
    items: [],
    itemsLoaded: false,
    itemsError: null,
    jobs: [],
    jobsLoaded: false,
    jobsError: null,
    section: 'memory',
    pageFilter: 'all',
    memoryExpanded: true,
    focus: 'nav',
    listIndex: 0,
    showInvalidated: false,
    filter: '',
    searchResult: null,
    searchLoading: false,
    searchError: null,
    detail: null,
    detailScroll: 0,
    edit: null,
    jobDetail: null,
    opsIndex: 0,
    input: null,
    showHelp: false,
    toast: null,
    busy: false,
  };
}