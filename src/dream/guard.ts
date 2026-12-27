import { DreamGuardReport, ItemRecord } from '../types';
import { clip, normalizeTitle } from '../util';

export interface DreamGuardOptions {
  protectedHumanItems: ItemRecord[];
  invalidatedItems: ItemRecord[];
  activeWikiPages?: Array<{ slug: string; title: string }>;
  maxLines: number;
  maxChars: number;
}

export interface RawDreamWikiOp {
  slug: string;
  action: 'upsert' | 'archive';
  title: string;
  summary: string;
  content: string;
  cited_item_ids?: string[];
}

export interface GuardedWikiUpsert {
  slug: string;
  action: 'upsert';
  title: string;
  summary: string;
  content: string;
  line_count: number;
  char_count: number;
  cited_item_ids: string[];
}

export interface GuardedWikiArchive {
  slug: string;
  action: 'archive';
  title: string;
  summary: string;
}

export interface WikiGuardOptions {
  existingPages: Array<{ slug: string; title: string }>;
  disallowedSlugs: Set<string>;
  invalidatedItems: ItemRecord[];
  maxWikiPages: number;
  wikiMaxLines: number;
  wikiMaxChars: number;
}

export interface WikiGuardResult {
  upserts: GuardedWikiUpsert[];
  archives: GuardedWikiArchive[];
  finalActivePages: Array<{ slug: string; title: string }>;
  droppedWikiOps: string[];
  resurrectedInvalidatedIds: string[];
  warnings: string[];
}

const FALLBACK_HEADING = '## 人工锁定红线（系统护栏兜底）';
const WIKI_INDEX_HEADING = '## L2 专题文档';
const WIKI_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,48}$/;

export function isValidWikiSlug(slug: string, disallowedSlugs: Set<string>): boolean {
  if (!WIKI_SLUG_RE.test(slug)) return false;
  if (disallowedSlugs.has(slug)) return false;
  return true;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compactFieldValues(fields: Record<string, string>, maxFields = 2, maxLen = 80): string {
  const parts = Object.entries(fields)
    .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
    .slice(0, maxFields)
    .map(([, v]) => clip(v.replace(/\r?\n/g, ' ').trim(), maxLen));
  return parts.join('；');
}

function formatFallbackLine(item: ItemRecord): string {
  const compact = compactFieldValues(item.fields);
  return compact ? `- [${item.id}] ${item.title}：${compact}` : `- [${item.id}] ${item.title}`;
}

function normalizeNewlines(s: string): string {
  return s
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

function collapseBlankLines(s: string): string {
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

function truncateTextToBudget(
  body: string,
  fallbackBlock: string,
  maxLines: number,
  maxChars: number,
): { text: string; truncatedLines: boolean; truncatedChars: boolean } {
  const combined = fallbackBlock ? (body ? `${body}\n\n${fallbackBlock}` : fallbackBlock) : body;
  const origLines = combined ? combined.split('\n').length : 0;
  const origChars = combined.length;

  let truncatedLines = origLines > maxLines;
  let truncatedChars = origChars > maxChars;

  if (!truncatedLines && !truncatedChars) {
    return { text: combined, truncatedLines: false, truncatedChars: false };
  }

  // If no fallback block, truncate the body directly.
  if (!fallbackBlock) {
    let lines = body ? body.split('\n') : [];
    if (lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      truncatedLines = true;
    }
    let out = lines.join('\n').trimEnd();
    if (out.length > maxChars) {
      out = out.slice(0, maxChars).trimEnd();
      truncatedChars = true;
    }
    return { text: out, truncatedLines, truncatedChars };
  }

  // Preserve the appended protected fallback block whenever possible.
  const fbLines = fallbackBlock.split('\n');
  const separatorLines = 1; // blank line between body and fallback block
  const separatorChars = 2; // "\n\n"

  const fbFitsAlone = fbLines.length <= maxLines && fallbackBlock.length <= maxChars;
  if (!fbFitsAlone) {
    // Even the fallback block exceeds the hard budget; keep as much of it as fits strictly.
    let kept = fbLines.slice(0, maxLines).join('\n').trimEnd();
    if (kept.length > maxChars) {
      kept = kept.slice(0, maxChars).trimEnd();
    }
    return { text: kept, truncatedLines, truncatedChars };
  }

  // Budget remaining for body before `\n\n${fallbackBlock}`
  const bodyMaxLines = maxLines - fbLines.length - separatorLines;
  const bodyMaxChars = maxChars - fallbackBlock.length - separatorChars;

  if (bodyMaxLines <= 0 || bodyMaxChars <= 0 || !body) {
    return { text: fallbackBlock, truncatedLines, truncatedChars };
  }

  let bodyLines = body.split('\n');
  if (bodyLines.length > bodyMaxLines) {
    bodyLines = bodyLines.slice(0, bodyMaxLines);
    truncatedLines = true;
  }
  let trimmedBody = bodyLines.join('\n').trimEnd();
  if (trimmedBody.length > bodyMaxChars) {
    // Prefer cutting on line boundary first to keep Markdown tidy.
    const keptLines: string[] = [];
    let len = 0;
    for (const line of bodyLines) {
      const add = keptLines.length === 0 ? line.length : line.length + 1;
      if (len + add > bodyMaxChars) break;
      keptLines.push(line);
      len += add;
    }
    trimmedBody = keptLines.length > 0 ? keptLines.join('\n').trimEnd() : trimmedBody.slice(0, bodyMaxChars).trimEnd();
    truncatedChars = true;
  }

  const finalOut = trimmedBody ? `${trimmedBody}\n\n${fallbackBlock}` : fallbackBlock;
  return {
    text: finalOut,
    truncatedLines: truncatedLines || origLines > maxLines,
    truncatedChars: truncatedChars || origChars > maxChars,
  };
}

function stripInvalidatedFromText(
  raw: string,
  invalidatedItems: ItemRecord[],
  label?: string,
): { text: string; resurrectedIds: string[]; warnings: string[] } {
  const warnings: string[] = [];
  let text = normalizeNewlines(raw);
  const resurrectedSet = new Set<string>();
  const directIdRes: RegExp[] = [];
  const normTextInitial = normalizeTitle(text);
  const prefix = label ? `[${label}] ` : '';

  for (const inv of invalidatedItems) {
    const idRe = new RegExp(`(?<![a-zA-Z0-9_])${escapeRegExp(inv.id)}(?![a-zA-Z0-9_])`);
    const hasId = idRe.test(text);
    if (hasId) directIdRes.push(idRe);
    const normTitle = normalizeTitle(inv.title);
    const hasTitle = normTitle.length >= 6 && normTextInitial.includes(normTitle);
    if (hasId || hasTitle) {
      resurrectedSet.add(inv.id);
      warnings.push(
        hasId
          ? `${prefix}检测到已作废条目 ${inv.id}（${inv.title}）被直接引用，已移除对应行`
          : `${prefix}检测到已作废条目标题 ${inv.id}（${inv.title}）可能被复活，请人工复核`,
      );
    }
  }

  if (directIdRes.length > 0) {
    text = text
      .split('\n')
      .filter((line) => !directIdRes.some((re) => re.test(line)))
      .join('\n');
    text = collapseBlankLines(text);
  }

  return { text, resurrectedIds: Array.from(resurrectedSet), warnings };
}

/**
 * Deterministic post-LLM guards for L2 `.smemory/wiki/<slug>.md` operations.
 */
export function applyWikiGuards(rawOps: RawDreamWikiOp[], opts: WikiGuardOptions): WikiGuardResult {
  const warnings: string[] = [];
  const droppedWikiOps: string[] = [];
  const resurrectedSet = new Set<string>();
  const existingMap = new Map<string, string>(opts.existingPages.map((p) => [p.slug, p.title]));

  // Deduplicate by slug (last op wins) after rejecting invalid slugs.
  const deduped = new Map<string, RawDreamWikiOp>();
  for (const op of rawOps) {
    const rawSlug = typeof op?.slug === 'string' ? op.slug.trim() : '';
    if (!rawSlug || !isValidWikiSlug(rawSlug, opts.disallowedSlugs)) {
      const reason = !WIKI_SLUG_RE.test(rawSlug)
        ? `非法 slug（须匹配 /^[a-z0-9][a-z0-9-]{0,48}$/）`
        : `禁止镜像 L1 页面 slug`;
      droppedWikiOps.push(`${rawSlug || '(empty)'}:${reason}`);
      warnings.push(`已丢弃 L2 专题操作 "${rawSlug || '(empty)'}"：${reason}`);
      continue;
    }
    const action = op.action === 'archive' ? 'archive' : op.action === 'upsert' ? 'upsert' : '';
    if (!action) {
      droppedWikiOps.push(`${rawSlug}:未知 action`);
      warnings.push(`已丢弃 L2 专题操作 "${rawSlug}"：未知 action`);
      continue;
    }
    deduped.set(rawSlug, { ...op, slug: rawSlug, action });
  }

  const maxWikiPages = Math.max(0, Math.floor(opts.maxWikiPages));
  const wikiMaxLines = Math.max(1, Math.floor(opts.wikiMaxLines));
  const wikiMaxChars = Math.max(1, Math.floor(opts.wikiMaxChars));

  // Track active pages starting from existingPages, applying archives first.
  const activeMap = new Map<string, string>(existingMap);
  const archives: GuardedWikiArchive[] = [];
  const pendingUpserts: RawDreamWikiOp[] = [];

  for (const op of deduped.values()) {
    if (op.action === 'archive') {
      if (!activeMap.has(op.slug)) {
        droppedWikiOps.push(`${op.slug}:归档目标不存在`);
        warnings.push(`已忽略 L2 专题归档 "${op.slug}"：目标文件不存在`);
        continue;
      }
      const title = (typeof op.title === 'string' && op.title.trim()) ? op.title.trim() : (activeMap.get(op.slug) ?? op.slug);
      const summary = typeof op.summary === 'string' ? op.summary.trim() : '';
      activeMap.delete(op.slug);
      archives.push({ slug: op.slug, action: 'archive', title, summary });
    } else {
      pendingUpserts.push(op);
    }
  }

  const upserts: GuardedWikiUpsert[] = [];
  for (const op of pendingUpserts) {
    const isExisting = activeMap.has(op.slug);
    if (maxWikiPages <= 0) {
      droppedWikiOps.push(`${op.slug}:max_wiki_pages=0`);
      warnings.push(`已丢弃 L2 专题更新 "${op.slug}"：配置限制 max_wiki_pages=0`);
      continue;
    }
    if (!isExisting && activeMap.size >= maxWikiPages) {
      droppedWikiOps.push(`${op.slug}:超过 max_wiki_pages=${maxWikiPages}`);
      warnings.push(`已丢弃 L2 专题新增 "${op.slug}"：活跃专题数已达上限 max_wiki_pages=${maxWikiPages}`);
      continue;
    }

    const stripped = stripInvalidatedFromText(
      typeof op.content === 'string' ? op.content : '',
      opts.invalidatedItems,
      `wiki/${op.slug}.md`,
    );
    for (const id of stripped.resurrectedIds) resurrectedSet.add(id);
    warnings.push(...stripped.warnings);

    if (!stripped.text) {
      droppedWikiOps.push(`${op.slug}:净化后正文为空`);
      warnings.push(`已丢弃 L2 专题更新 "${op.slug}"：净化后正文为空`);
      continue;
    }

    const budgeted = truncateTextToBudget(stripped.text, '', wikiMaxLines, wikiMaxChars);
    if (budgeted.truncatedLines) {
      warnings.push(`[wiki/${op.slug}.md] 超过 wiki_max_lines=${wikiMaxLines}，已按硬上限截断`);
    }
    if (budgeted.truncatedChars) {
      warnings.push(`[wiki/${op.slug}.md] 超过 wiki_max_chars=${wikiMaxChars}，已按硬上限截断`);
    }

    const headingTitle = /^#\s+(.+)$/m.exec(budgeted.text)?.[1]?.trim();
    const title =
      (typeof op.title === 'string' && op.title.trim()) ||
      headingTitle ||
      activeMap.get(op.slug) ||
      op.slug;
    const summary = typeof op.summary === 'string' ? op.summary.trim() : '';
    const lineCount = budgeted.text.length === 0 ? 0 : budgeted.text.split('\n').length;
    const charCount = budgeted.text.length;
    const citedItemIds = Array.isArray(op.cited_item_ids)
      ? Array.from(new Set(op.cited_item_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)))
      : [];

    activeMap.set(op.slug, title);
    upserts.push({
      slug: op.slug,
      action: 'upsert',
      title,
      summary,
      content: budgeted.text,
      line_count: lineCount,
      char_count: charCount,
      cited_item_ids: citedItemIds,
    });
  }

  const finalActivePages = Array.from(activeMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, title]) => ({ slug, title }));

  return {
    upserts,
    archives,
    finalActivePages,
    droppedWikiOps,
    resurrectedInvalidatedIds: Array.from(resurrectedSet),
    warnings,
  };
}

/**
 * Deterministic post-LLM guards for L3 MEMORY.md:
 * 1. Normalize line endings & trailing whitespace.
 * 2. Detect & strip direct references to invalidated items (anti-resurrection blacklist).
 * 3. Guarantee coverage of human-locked (protection === 2) items, appending a compact fallback section if missing.
 * 4. Guarantee downward index pointers to all active L2 wiki pages when missing.
 * 5. Enforce hard line and character budgets (maxLines / maxChars).
 */
export function applyDreamGuards(
  rawMarkdown: string,
  opts: DreamGuardOptions,
): { markdown: string; report: DreamGuardReport } {
  const stripped = stripInvalidatedFromText(rawMarkdown, opts.invalidatedItems);
  const warnings: string[] = [...stripped.warnings];
  const text = stripped.text;

  // 2. Human-protected (protection === 2) coverage guard
  const missingProtected: ItemRecord[] = [];
  const normTextAfterStrip = normalizeTitle(text);

  for (const item of opts.protectedHumanItems) {
    const idRe = new RegExp(`(?<![a-zA-Z0-9_])${escapeRegExp(item.id)}(?![a-zA-Z0-9_])`);
    const coveredById = idRe.test(text);
    const normTitle = normalizeTitle(item.title);
    const coveredByTitle = normTitle.length >= 2 && normTextAfterStrip.includes(normTitle);
    if (!coveredById && !coveredByTitle) {
      missingProtected.push(item);
    }
  }

  let fallbackBlock = '';
  let appendedProtectedFallback = false;
  if (missingProtected.length > 0) {
    appendedProtectedFallback = true;
    fallbackBlock = [FALLBACK_HEADING, ...missingProtected.map(formatFallbackLine)].join('\n');
    warnings.push(
      `模型输出遗漏 ${missingProtected.length} 条人工锁定条目（protection=2），已由系统护栏兜底追加：${missingProtected.map((i) => i.id).join(', ')}`,
    );
  }

  // 3. L2 wiki downward index guard
  const missingWiki: Array<{ slug: string; title: string }> = [];
  for (const wp of opts.activeWikiPages ?? []) {
    const slugRe = new RegExp(`(?<![a-zA-Z0-9-])${escapeRegExp(wp.slug)}(?![a-zA-Z0-9-])`);
    if (!text.includes(`wiki/${wp.slug}.md`) && !slugRe.test(text)) {
      missingWiki.push(wp);
    }
  }

  let appendedWikiIndex = false;
  let combinedFallback = fallbackBlock;
  if (missingWiki.length > 0) {
    appendedWikiIndex = true;
    const wikiBlock = [
      WIKI_INDEX_HEADING,
      ...missingWiki.map((wp) => `- .smemory/wiki/${wp.slug}.md — ${wp.title}`),
    ].join('\n');
    combinedFallback = combinedFallback ? `${wikiBlock}\n\n${combinedFallback}` : wikiBlock;
  }

  // 4. Hard budget enforcement
  const maxLines = Math.max(1, Math.floor(opts.maxLines));
  const maxChars = Math.max(1, Math.floor(opts.maxChars));
  const budgeted = truncateTextToBudget(text, combinedFallback, maxLines, maxChars);

  if (budgeted.truncatedLines) {
    warnings.push(`输出超过 max_lines=${maxLines}，已按硬上限截断`);
  }
  if (budgeted.truncatedChars) {
    warnings.push(`输出超过 max_chars=${maxChars}，已按硬上限截断`);
  }

  const finalMarkdown = budgeted.text;
  const lineCount = finalMarkdown.length === 0 ? 0 : finalMarkdown.split('\n').length;
  const charCount = finalMarkdown.length;

  return {
    markdown: finalMarkdown,
    report: {
      truncated_lines: budgeted.truncatedLines,
      truncated_chars: budgeted.truncatedChars,
      line_count: lineCount,
      char_count: charCount,
      missing_protected_ids: missingProtected.map((i) => i.id),
      appended_protected_fallback: appendedProtectedFallback,
      resurrected_invalidated_ids: stripped.resurrectedIds,
      dropped_wiki_ops: [],
      appended_wiki_index: appendedWikiIndex,
      warnings,
    },
  };
}
