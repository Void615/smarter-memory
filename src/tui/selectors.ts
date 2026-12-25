import type { ItemRecord } from '../types';
import type { UiState } from './types';

export function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(length - 1, index));
}

export function moveIndex(index: number, delta: number, length: number): number {
  if (length <= 0) return 0;
  return (index + delta + length) % length;
}

/** Items visible in the memory list for the current category / status / text filter. */
export function visibleMemoryItems(state: Pick<UiState, 'items' | 'category' | 'showInvalidated' | 'filter'>): ItemRecord[] {
  const q = state.filter.trim().toLowerCase();
  return state.items.filter((it) => {
    if (state.category !== 'all' && it.category !== state.category) return false;
    if (!state.showInvalidated && it.status !== 'active') return false;
    if (q) {
      const hay = `${it.title}\n${it.content}\n${it.id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function selectedMemoryItem(state: UiState): ItemRecord | null {
  const list = visibleMemoryItems(state);
  if (!list.length) return null;
  return list[clampIndex(state.listIndex, list.length)];
}

export function searchItems(state: UiState): ItemRecord[] {
  return (state.search.result?.items ?? []).map((it) => it as unknown as ItemRecord);
}

export function categoryCounts(items: ItemRecord[], includeInvalidated = true): Record<string, { active: number; invalidated: number }> {
  const out: Record<string, { active: number; invalidated: number }> = {};
  for (const it of items) {
    if (!out[it.category]) out[it.category] = { active: 0, invalidated: 0 };
    if (it.status === 'active') out[it.category].active++;
    else if (includeInvalidated) out[it.category].invalidated++;
  }
  return out;
}

export function totalActive(items: ItemRecord[]): number {
  return items.filter((i) => i.status === 'active').length;
}

export function protectedCount(items: ItemRecord[]): number {
  return items.filter((i) => i.status === 'active' && i.protection >= 1).length;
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

export function itemTitleLine(it: Pick<ItemRecord, 'category' | 'title' | 'status' | 'protection'>): string {
  const badges: string[] = [];
  if (it.status === 'invalidated') badges.push('已作废');
  if (it.protection >= 2) badges.push('人工锁定');
  else if (it.protection === 1) badges.push('agent 纠偏');
  return badges.length ? `${it.title}  [${badges.join(' · ')}]` : it.title;
}
