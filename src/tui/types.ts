import type { DoctorCheck } from '../doctor';
import type { BootstrapResult, OnboardingPlan, OnboardingStatus, StatusResult } from '../protocol';
import type { Category, ItemRecord, RevisionRecord, SearchResult } from '../types';

export type Tab = 'overview' | 'memory' | 'search' | 'status' | 'maintenance';
export type OnboardingStep = 'welcome' | 'checks' | 'project' | 'running' | 'result' | 'error';
export type FormMode =
  | 'none'
  | 'filter'
  | 'edit_title'
  | 'edit_content'
  | 'edit_reason'
  | 'invalidate_reason'
  | 'search_input'
  | 'maintenance_confirm';

export interface Toast {
  text: string;
  level: 'info' | 'ok' | 'warn' | 'error';
}

export interface MemoryFormState {
  mode: FormMode;
  title: string;
  content: string;
  value: string;
  cursor: number;
  field: 'title' | 'content' | 'value';
  reason: string;
  action: string;
}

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
    editingCwd: boolean;
    cwdCursor: number;
    running: boolean;
    installing: boolean;
    spinner: number;
    result: BootstrapResult | null;
    error: string | null;
  };
  tab: Tab;
  status: StatusResult | null;
  statusError: string | null;
  items: ItemRecord[];
  category: Category | 'all';
  showInvalidated: boolean;
  filter: string;
  listIndex: number;
  detail: { item: ItemRecord; revisions: RevisionRecord[] } | null;
  memoryLoading: boolean;
  memoryError: string | null;
  form: MemoryFormState;
  search: {
    query: string;
    result: SearchResult | null;
    loading: boolean;
    error: string | null;
    selectedIndex: number;
  };
  maintenanceIndex: number;
  showHelp: boolean;
  toast: Toast | null;
  busy: boolean;
}

export function emptyForm(): MemoryFormState {
  return {
    mode: 'none',
    title: '',
    content: '',
    value: '',
    cursor: 0,
    field: 'value',
    reason: '',
    action: '',
  };
}

export function initialState(opts: { version: string; cwd: string; color?: boolean; tab?: Tab }): UiState {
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
      editingCwd: false,
      cwdCursor: opts.cwd.length,
      running: false,
      installing: false,
      spinner: 0,
      result: null,
      error: null,
    },
    tab: opts.tab ?? 'overview',
    status: null,
    statusError: null,
    items: [],
    category: 'all',
    showInvalidated: false,
    filter: '',
    listIndex: 0,
    detail: null,
    memoryLoading: false,
    memoryError: null,
    form: emptyForm(),
    search: { query: '', result: null, loading: false, error: null, selectedIndex: 0 },
    maintenanceIndex: 0,
    showHelp: false,
    toast: null,
    busy: false,
  };
}

export const TAB_LABELS: Array<{ id: Tab; key: string; label: string }> = [
  { id: 'overview', key: '1', label: '概览' },
  { id: 'memory', key: '2', label: '记忆' },
  { id: 'search', key: '3', label: '检索' },
  { id: 'status', key: '4', label: '状态' },
  { id: 'maintenance', key: '5', label: '维护' },
];

export const MAINTENANCE_ACTIONS: Array<{
  id: string;
  label: string;
  desc: string;
  danger?: boolean;
  confirm?: string;
}> = [
  {
    id: 'install',
    label: '安装 / 修复 Codex hooks 与 MCP',
    desc: '幂等写入 hooks.json 的 5 个事件与 config.toml 的 MCP 托管块，可反悔卸载',
  },
  {
    id: 'sync',
    label: '同步 Markdown 手工修改',
    desc: '扫描 4 个 Markdown 视图，把手改回填到真源并锁定 protection=2',
  },
  {
    id: 'reonboard',
    label: '重新运行首次引导（可对当前项目重新冷启）',
    desc: '只重置引导标记，不清空记忆；冷启本身幂等，已沉淀会话自动跳过',
  },
  {
    id: 'clear',
    label: '清空当前项目记忆',
    desc: '删除当前项目的条目、修订历史、推送去重与 Markdown 视图（不可恢复）',
    danger: true,
    confirm: 'yes',
  },
  {
    id: 'toggle_disable',
    label: '停用 / 启用插件',
    desc: '停用后 Hook 静默、MCP 报错、daemon 退出；启用后恢复（不卸载配置）',
  },
];