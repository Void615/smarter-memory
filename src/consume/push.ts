import { AppConfig } from '../config';
import { extractFilePaths } from '../session-reader';
import { Store } from '../store/store';
import {
  CATEGORIES,
  CATEGORY_META,
  Category,
  HookOutcome,
  ItemRecord,
  ResolvedProject,
} from '../types';
import { clip, firstLine } from '../util';
import {
  commandMatches,
  errorFingerprintMatches,
  extractToolCommand,
  extractToolOutput,
  extractToolPaths,
  keywordMatches,
  pathMatches,
} from './matcher';

/**
 * Stable, cache-friendly SessionStart digest (0-LLM).
 * Deterministic ordering + no timestamps so the injected prefix stays identical across a session.
 */
export function buildSessionDigest(
  project: { name: string },
  items: ItemRecord[],
  maxChars: number,
): string | undefined {
  const active = items.filter((i) => i.status === 'active').sort((a, b) => a.id.localeCompare(b.id));
  if (active.length === 0) return undefined;
  const byCat: Record<Category, ItemRecord[]> = { nav: [], convention: [], pitfall: [], recent: [] };
  for (const it of active) byCat[it.category].push(it);

  const lines: string[] = [`<smarter-memory project="${project.name}">`];
  if (byCat.nav.length) {
    const titles = byCat.nav.slice(0, 2).map((i) => clip(i.title, 40));
    lines.push(`导航: ${titles.join(' ; ')}`);
  }
  for (const cat of ['convention', 'pitfall', 'recent'] as Category[]) {
    const arr = byCat[cat];
    if (!arr.length) continue;
    lines.push(`${CATEGORY_META[cat].shortLabel}(${arr.length}): ${clip(arr[0].title, 32)}`);
  }
  lines.push('</smarter-memory>');

  const head = lines[0];
  const tail = lines[lines.length - 1];
  const middle = lines.slice(1, -1);
  const total = () => head.length + middle.reduce((n, l) => n + l.length + 1, 0) + tail.length + 1;
  while (middle.length > 1 && total() > maxChars) middle.pop();
  let text = [head, ...middle, tail].join('\n');
  if (text.length > maxChars) text = clip(head, Math.max(1, maxChars - tail.length - 2)) + '\n' + tail;
  return text;
}

function composeHint(items: ItemRecord[]): string {
  const lines = ['<smarter-memory-hint>'];
  for (const it of items) {
    const label = CATEGORY_META[it.category].shortLabel;
    lines.push(`- [${label}] ${clip(it.title, 48)}: ${clip(firstLine(it.content), 80)}`);
  }
  lines.push('</smarter-memory-hint>');
  return lines.join('\n');
}

/** Session-level dedupe: the same item is pushed at most once per session per hook event. */
function tryPush(store: Store, sessionId: string | undefined, event: string, item: ItemRecord): boolean {
  if (!sessionId) return true; // no session identity → do not persist dedupe
  const fp = `${sessionId}|${event}|${item.id}`;
  if (store.hasPush(fp)) return false;
  store.addPush(fp, sessionId, item.id, event);
  return true;
}

export function handleSessionStart(
  store: Store,
  cfg: AppConfig,
  project: ResolvedProject,
  _sessionId?: string,
): HookOutcome {
  const items = store.listItems(project.project_key);
  const digest = buildSessionDigest(project, items, cfg.digestMaxChars);
  if (!digest) return { hit: false, note: 'empty_memory' };
  return { hit: true, additionalContext: digest };
}

export function handleUserPromptSubmit(
  store: Store,
  cfg: AppConfig,
  project: ResolvedProject,
  sessionId: string | undefined,
  prompt: string | undefined,
): HookOutcome {
  if (!prompt || !prompt.trim()) return { hit: false };
  const items = store.listItems(project.project_key);
  const promptPaths = extractFilePaths(prompt);
  const scored: Array<{ item: ItemRecord; score: number }> = [];
  for (const it of items) {
    let score = 0;
    for (const kw of it.triggers.keywords ?? []) {
      if (keywordMatches(prompt, kw)) score += Math.min(kw.length, 12);
    }
    for (const cmd of it.triggers.commands ?? []) {
      if (commandMatches(prompt, cmd)) score += 5;
    }
    for (const p of it.triggers.paths ?? []) {
      if (promptPaths.some((pp) => pathMatches(pp, p)) || keywordMatches(prompt, p)) score += 6;
    }
    if (score > 0) scored.push({ item: it, score });
  }
  if (!scored.length) return { hit: false };
  scored.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  const picked: ItemRecord[] = [];
  for (const s of scored) {
    if (picked.length >= cfg.pushMaxItems) break;
    if (tryPush(store, sessionId, 'UserPromptSubmit', s.item)) picked.push(s.item);
  }
  if (!picked.length) return { hit: false, note: 'deduped' };
  return { hit: true, additionalContext: composeHint(picked), items: picked.map((p) => p.id) };
}

export function handlePreToolUse(
  store: Store,
  cfg: AppConfig,
  project: ResolvedProject,
  sessionId: string | undefined,
  _toolName: string | undefined,
  toolInput: unknown,
): HookOutcome {
  const paths = extractToolPaths(toolInput);
  const command = extractToolCommand(toolInput);
  if (!paths.length && !command) return { hit: false };
  const items = store.listItems(project.project_key);
  const scored: Array<{ item: ItemRecord; score: number }> = [];
  for (const it of items) {
    let score = 0;
    for (const trg of it.triggers.paths ?? []) {
      if (paths.some((p) => pathMatches(p, trg))) score += 6;
    }
    for (const trg of it.triggers.commands ?? []) {
      if (commandMatches(command, trg)) score += 6;
    }
    if (score > 0) scored.push({ item: it, score });
  }
  if (!scored.length) return { hit: false };
  scored.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  const picked: ItemRecord[] = [];
  for (const s of scored) {
    if (picked.length >= cfg.pushMaxItems) break;
    if (tryPush(store, sessionId, 'PreToolUse', s.item)) picked.push(s.item);
  }
  if (!picked.length) return { hit: false, note: 'deduped' };
  return { hit: true, additionalContext: composeHint(picked), items: picked.map((p) => p.id) };
}

export function handlePostToolUse(
  store: Store,
  cfg: AppConfig,
  project: ResolvedProject,
  sessionId: string | undefined,
  _toolName: string | undefined,
  toolResponse: unknown,
): HookOutcome {
  const output = extractToolOutput(toolResponse);
  if (!output || output.trim().length < 8) return { hit: false };
  const items = store.listItems(project.project_key);
  const hits: ItemRecord[] = [];
  for (const it of items) {
    const fps = it.triggers.error_fingerprints ?? [];
    if (fps.some((fp) => errorFingerprintMatches(output, fp))) hits.push(it);
  }
  if (!hits.length) return { hit: false };
  hits.sort((a, b) => a.id.localeCompare(b.id));
  const picked: ItemRecord[] = [];
  for (const it of hits) {
    if (picked.length >= Math.min(1, cfg.pushMaxItems)) break;
    if (tryPush(store, sessionId, 'PostToolUse', it)) picked.push(it);
  }
  if (!picked.length) return { hit: false, note: 'deduped' };
  return { hit: true, additionalContext: composeHint(picked), items: picked.map((p) => p.id) };
}

export function allHookEvents(): string[] {
  return ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];
}

export function categoryOrder(): Category[] {
  return [...CATEGORIES];
}