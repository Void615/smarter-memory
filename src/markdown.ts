import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig } from './config';
import { Store } from './store/store';
import {
  Category,
  CATEGORIES,
  CATEGORY_META,
  ItemRecord,
  Triggers,
} from './types';
import { atomicWriteFileSync, ensureDir, iso, sha256 } from './util';

export function projectMarkdownDir(cfg: AppConfig, projectKey: string): string {
  return path.join(cfg.projectsDir, projectKey);
}

export function markdownPath(cfg: AppConfig, projectKey: string, category: Category): string {
  return path.join(projectMarkdownDir(cfg, projectKey), CATEGORY_META[category].file);
}

function sanitizeBlockText(s: string): string {
  return s.replace(/<!--/g, '‹!--').replace(/-->/g, '--›');
}

function triggerFooter(item: ItemRecord, store: Store): string[] {
  const lines: string[] = [];
  const t: Triggers = item.triggers ?? {};
  if (t.paths && t.paths.length) lines.push(`- 触发路径: ${t.paths.map((p) => `\`${p}\``).join(', ')}`);
  if (t.commands && t.commands.length)
    lines.push(`- 触发命令: ${t.commands.map((p) => `\`${p}\``).join(', ')}`);
  if (t.keywords && t.keywords.length) lines.push(`- 触发关键词: ${t.keywords.join(', ')}`);
  if (t.error_fingerprints && t.error_fingerprints.length)
    lines.push(`- 错误指纹: ${t.error_fingerprints.map((p) => `\`${p}\``).join(', ')}`);
  const src = store.latestSource(item.id);
  const sid = src.session_id ? ` session=${src.session_id}` : '';
  lines.push(`- 溯源: source=${src.source}${sid} action=${src.action} @ ${iso(src.created_at)}`);
  return lines;
}

function renderItemBlock(item: ItemRecord, store: Store): string {
  const meta = JSON.stringify({
    id: item.id,
    protection: item.protection,
    status: item.status,
  });
  const footer = triggerFooter(item, store).join('\n');
  return [
    `<!-- sm:item ${meta} -->`,
    `## ${sanitizeBlockText(item.title)}`,
    sanitizeBlockText(item.content).trim(),
    '---',
    footer,
    '<!-- /sm:item -->',
  ].join('\n');
}

export function renderCategoryMarkdown(
  projectKey: string,
  category: Category,
  items: ItemRecord[],
  store: Store,
): string {
  const meta = CATEGORY_META[category];
  const active = items.filter((i) => i.status === 'active');
  const invalidated = items.filter((i) => i.status !== 'active');
  const parts: string[] = [
    `# ${meta.index} · ${meta.title}`,
    '',
    '> Smarter Memory 自动维护 · 可直接手工编辑（手工修改会回填到真源并锁定，自动沉淀不会覆盖）',
    '',
    `<!-- sm:meta project="${projectKey}" category="${category}" -->`,
    '',
  ];
  if (active.length === 0) {
    parts.push('_（暂无条目）_', '');
  }
  for (const it of active) {
    parts.push(renderItemBlock(it, store), '');
  }
  if (invalidated.length > 0) {
    parts.push('## 已作废（不再召回）', '');
    for (const it of invalidated) {
      parts.push(renderItemBlock(it, store), '');
    }
  }
  return parts.join('\n');
}

export interface ParsedMarkdownBlock {
  id: string | null;
  protection: number;
  status: 'active' | 'invalidated';
  title: string;
  content: string;
}

const BLOCK_RE = /<!-- sm:item (\{[^\n]*?\}) -->\r?\n([\s\S]*?)<!-- \/sm:item -->/g;

export function parseMarkdownBlocks(raw: string): ParsedMarkdownBlock[] {
  const blocks: ParsedMarkdownBlock[] = [];
  let m: RegExpExecArray | null;
  BLOCK_RE.lastIndex = 0;
  while ((m = BLOCK_RE.exec(raw)) !== null) {
    let meta: { id?: string; protection?: number; status?: string } = {};
    try {
      meta = JSON.parse(m[1]);
    } catch {
      meta = {};
    }
    const body = m[2].replace(/\r\n/g, '\n');
    const lines = body.split('\n');
    let title = '';
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('## ')) {
        title = lines[i].slice(3).trim();
        start = i + 1;
        break;
      }
    }
    let end = lines.length;
    for (let i = start; i < lines.length; i++) {
      if (lines[i].trim() === '---') {
        end = i;
        break;
      }
    }
    const content = lines.slice(start, end).join('\n').trim();
    blocks.push({
      id: typeof meta.id === 'string' && meta.id.length > 0 ? meta.id : null,
      protection: typeof meta.protection === 'number' ? meta.protection : 0,
      status: meta.status === 'invalidated' ? 'invalidated' : 'active',
      title,
      content,
    });
  }
  return blocks;
}

export function writeCategoryMarkdown(
  store: Store,
  cfg: AppConfig,
  projectKey: string,
  category: Category,
): string {
  const items = store.listItems(projectKey, { category, includeInvalidated: true });
  const file = markdownPath(cfg, projectKey, category);
  const content = renderCategoryMarkdown(projectKey, category, items, store);
  atomicWriteFileSync(file, content);
  store.setMdFile(projectKey, category, file, sha256(content));
  return file;
}

export function writeAllMarkdown(store: Store, cfg: AppConfig, projectKey: string): string[] {
  ensureDir(projectMarkdownDir(cfg, projectKey));
  return CATEGORIES.map((c) => writeCategoryMarkdown(store, cfg, projectKey, c));
}

export interface MarkdownSyncResult {
  human_edits: number;
  human_created: number;
  human_deleted: number;
  rewrote_files: number;
}

/**
 * Pre-write guard: compares the on-disk Markdown against the last hash we wrote.
 * If a human edited the file, changes are back-filled into SQLite and locked with
 * protection = 2 (highest), then the canonical file is rewritten atomically.
 */
export function syncAllMarkdown(store: Store, cfg: AppConfig, projectKey: string): MarkdownSyncResult {
  const result: MarkdownSyncResult = {
    human_edits: 0,
    human_created: 0,
    human_deleted: 0,
    rewrote_files: 0,
  };
  let changedAny = false;

  for (const category of CATEGORIES) {
    const file = markdownPath(cfg, projectKey, category);
    const exists = fs.existsSync(file);
    if (!exists) continue;
    const raw = fs.readFileSync(file, 'utf8');
    const hash = sha256(raw);
    const rec = store.getMdFile(projectKey, category);
    if (rec && rec.last_hash === hash) continue; // untouched

    const items = store.listItems(projectKey, { category, includeInvalidated: true });
    const byId = new Map(items.map((i) => [i.id, i]));
    const blocks = parseMarkdownBlocks(raw);
    const seen = new Set<string>();

    for (const b of blocks) {
      if (!b.id) continue;
      let id = b.id;
      const existing = byId.get(id);
      if (!existing && !/^itm_[a-z0-9]{4,32}$/.test(id)) continue;
      seen.add(id);
      if (existing) {
        const titleChanged = b.title && b.title !== existing.title;
        const contentChanged = b.content !== existing.content;
        const statusChanged = b.status !== existing.status;
        if (titleChanged || contentChanged || statusChanged) {
          store.updateItem(existing.id, {
            title: b.title || existing.title,
            content: b.content,
            status: b.status,
            protection: 2,
            source: 'human_markdown',
            action: statusChanged ? 'human_status' : 'human_edit',
            reason: 'edited in markdown',
            bumpVersion: true,
          });
          result.human_edits++;
          changedAny = true;
        }
      } else {
        store.createItem({
          id,
          project_key: projectKey,
          category,
          title: b.title || '(未命名)',
          content: b.content,
          protection: 2,
          status: b.status,
          source: 'human_markdown',
          action: 'human_create',
          reason: 'created in markdown',
        });
        result.human_created++;
        changedAny = true;
      }
    }

    for (const it of items) {
      if (it.status === 'active' && !seen.has(it.id)) {
        store.updateItem(it.id, {
          status: 'invalidated',
          protection: 2,
          source: 'human_markdown',
          action: 'human_delete',
          reason: 'deleted in markdown',
        });
        result.human_deleted++;
        changedAny = true;
      }
    }

    // Rewrite canonical view so the file matches SQLite exactly.
    writeCategoryMarkdown(store, cfg, projectKey, category);
    result.rewrote_files++;
  }

  if (changedAny && (result.human_edits || result.human_created || result.human_deleted)) {
    store.addMetric('markdown_human_edit', {
      project_key: projectKey,
      detail: { ...result },
    });
  }
  return result;
}