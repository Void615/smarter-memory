import type { DoctorCheck } from '../doctor';
import type { BootstrapResult, OnboardingPlan, OnboardingStatus, StatusResult } from '../protocol';
import type { ItemRecord, PageCatalogEntry, RevisionRecord, SearchResult } from '../types';

export type Tab = 'overview' | 'memory' | 'search' | 'status' | 'maintenance';
export type OnboardingStep = 'welcome' | 'checks' | 'project' | 'running' | 'result' | 'error';
export type FormMode =
  | 'none'
  | 'filter'
  | 'edit_title'
  | 'edit_field'
  | 'edit_reason'
  | 'search_input'
  | 'maintenance_confirm';

export interface Toast {
  text: string;
  level: 'info' | 'ok' | 'warn' | 'error';
}

export interface MemoryFormState {
  mode: FormMode;
  /** edit_title buffer */
  title: string;
  /** generic single-line input buffer (filter / search / field edit / reason / maintenance confirm) */
  value: string;
  cursor: number;
  reason: string;
  action: string;
  /** field wizard: page field names being edited in order */
  editFields: string[];
  editIndex: number;
  fieldValues: Record<string, string>;
}

export interface DetailState {
  item: ItemRecord;
  page: { id: string; title: string; fields: Array<{ name: string; description?: string }> } | null;
  revisions: RevisionRecord[];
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
  catalog: PageCatalogEntry[];
  /** memory tab page filter: 'all' or a page id */
  pageFilter: string | 'all';
  showInvalidated: boolean;
  filter: string;
  listIndex: number;
  detail: DetailState | null;
  memoryLoading: boolean;
  memoryError: string | null;
  form: MemoryFormState;
  search: {
    page: string;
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
    value: '',
    cursor: 0,
    reason: '',
    action: '',
    editFields: [],
    editIndex: 0,
    fieldValues: {},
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
    catalog: [],
    pageFilter: 'all',
    showInvalidated: false,
    filter: '',
    listIndex: 0,
    detail: null,
    memoryLoading: false,
    memoryError: null,
    form: emptyForm(),
    search: { page: '', query: '', result: null, loading: false, error: null, selectedIndex: 0 },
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
  { id: 'maintenance', key: '5', label: '配置' },
];

export const MAINTENANCE_ACTIONS: Array<{
  id: string;
  label: string;
  desc: string;
  danger?: boolean;
  confirm?: string;
}> = [
  {
    id: 'init_config',
    label: '写出 / 修复项目配置（.smarter-memory/config.json）',
    desc: '不存在时写入默认 9 页预设；已存在则保留你的修改。页面结构、字段、规则都在这个文件里定义',
  },
  {
    id: 'install',
    label: '安装 / 修复 Codex Stop hook 与 MCP',
    desc: '幂等写入 hooks.json 的 Stop 事件与 config.toml 的 MCP 托管块，可反悔卸载',
  },
  {
    id: 'reonboard',
    label: '重新运行首次引导（可对当前项目重新冷启）',
    desc: '只重置引导标记，不清空记忆；冷启本身幂等，已沉淀会话自动跳过',
  },
  {
    id: 'clear',
    label: '清空当前项目记忆',
    desc: '删除当前项目的条目、修订历史与会话沉淀记录（不可恢复）',
    danger: true,
    confirm: 'yes',
  },
  {
    id: 'toggle_disable',
    label: '停用 / 启用插件',
    desc: '停用后 Hook 静默、MCP 报错、daemon 退出；启用后恢复（不卸载配置）',
  },
];
