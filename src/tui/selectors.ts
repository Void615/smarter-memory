import type { ItemRecord } from '../types';
import type { Section, UiState } from './types';

export function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(length - 1, index));
}

export function moveIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (index + delta + length) % length;
}

/** A single row in the left navigation tree. */
export interface NavRow {
  section: Section;
  /** For rows under 记忆: 'all' (the 记忆 header itself = every page) or a page id. */
  page: string | 'all' | null;
  /** True for the 记忆 header row (selecting it shows all pages). */
  header?: boolean;
  label: string;
  count: number | null;
}

/** Items shown in the plain memory list (search results replace this when a filter is applied). */
export function visibleItems(state: Pick<UiState, 'items' | 'pageFilter' | 'showInvalidated'>): ItemRecord[] {
  return state.items.filter((it) => {
    if (state.pageFilter !== 'all' && it.page !== state.pageFilter) return false;
    if (!state.showInvalidated && it.status !== 'active') return false;
    return true;
  });
}

/** Per-page counts from the loaded items (active/invalidated). */
export function pageCounts(
  items: ItemRecord[],
  includeInvalidated = true,
): Record<string, { active: number; invalidated: number }> {
  const out: Record<string, { active: number; invalidated: number }> = {};
  for (const it of items) {
    if (!out[it.page]) out[it.page] = { active: 0, invalidated: 0 };
    if (it.status === 'active') out[it.page].active++;
    else if (includeInvalidated) out[it.page].invalidated++;
  }
  return out;
}

export function pageLabel(state: Pick<UiState, 'catalog'>, pageId: string): string {
  if (pageId === 'all') return '全部';
  const entry = state.catalog.find((c) => c.page === pageId);
  return entry ? entry.title : pageId;
}

export function buildNavRows(state: Pick<UiState, 'items' | 'catalog' | 'memoryExpanded' | 'jobs'>): NavRow[] {
  const counts = pageCounts(state.items, false);
  const active = state.items.filter((i) => i.status === 'active').length;
  // The 记忆 header doubles as the "全部" view: selecting it lists every active item across pages.
  const rows: NavRow[] = [{ section: 'memory', page: 'all', header: true, label: '记忆 · 全部', count: active }];
  if (state.memoryExpanded) {
    for (const c of state.catalog) {
      rows.push({ section: 'memory', page: c.page, label: c.title, count: counts[c.page]?.active ?? 0 });
    }
  }
  rows.push({ section: 'deposits', page: null, label: '生成记录', count: state.jobs.length || null });
  rows.push({ section: 'status', page: null, label: '状态', count: null });
  rows.push({ section: 'ops', page: null, label: '运维', count: null });
  return rows;
}

/** Index of the row matching the current (section, pageFilter) selection. */
export function navIndexFor(state: Pick<UiState, 'items' | 'catalog' | 'memoryExpanded' | 'jobs' | 'section' | 'pageFilter'>): number {
  const rows = buildNavRows(state);
  if (state.section === 'memory') {
    const target = state.pageFilter === 'all' ? 'all' : state.pageFilter;
    const i = rows.findIndex((r) => r.section === 'memory' && r.page === target);
    if (i >= 0) return i;
    return 0;
  }
  const i = rows.findIndex((r) => r.section === state.section);
  return i >= 0 ? i : 0;
}

export function selectedJob(state: Pick<UiState, 'jobs' | 'listIndex'>) {
  if (!state.jobs.length) return null;
  return state.jobs[clampIndex(state.listIndex, state.jobs.length)];
}

export function relativeTime(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return '-';
  const diff = Math.max(0, now - ts);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(ts).toISOString().slice(0, 10);
}

export function protectionLabel(p: number): string {
  if (p >= 2) return '人工锁定';
  if (p === 1) return 'agent 纠偏';
  return '自动';
}

export function protectionBadge(p: number): string {
  if (p >= 2) return '人工';
  if (p === 1) return 'agent';
  return 'auto';
}

/** Current edit row key: 'title' | <field name> | 'reason'. */
