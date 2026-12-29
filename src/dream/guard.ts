import { DreamGuardReport, ItemRecord } from '../types';
import { clip, normalizeTitle } from '../util';

export interface DreamGuardOptions {
  protectedHumanItems: ItemRecord[];
  protectedAgentItems?: ItemRecord[];
  invalidatedItems: ItemRecord[];
  activeWikiPages?: Array<{ slug: string; title: string }>;
  /** Heading text (without "## ") of the L3 section that lists active L2 wiki pages. */
  wikiIndexHeading?: string;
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
  activeItemIds?: Set<string>;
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
const AGENT_FALLBACK_HEADING = '## Agent 纠偏规则（系统护栏兜底）';
const DEFAULT_WIKI_INDEX_HEADING = 'L2 专题文档';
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

function updateFenceState(line: string, currentMarker: string | null): string | null {
  if (currentMarker === null) {
    const open = /^\s{0,3}(`{3,})/.exec(line);
    return open ? open[1] : null;
  }
  const close = /^\s{0,3}(`{3,})\s*$/.exec(line);
  if (close && close[1].length >= currentMarker.length) return null;
  return currentMarker;
}

function findUnclosedFenceMarker(lines: string[]): string | null {
  let marker: string | null = null;
  for (const line of lines) {
    marker = updateFenceState(line, marker);
  }
  return marker;
}

function ensureClosedFences(text: string, maxLines: number, maxChars: number): string {
  if (!text) return text;
  const lines = text.split('\n');
  let marker = findUnclosedFenceMarker(lines);
  if (!marker) return text;

  // Prefer appending a closing fence when it fits inside the remaining budget.
  const withClose = `${lines.join('\n').trimEnd()}\n${marker}`;
  if (withClose.split('\n').length <= maxLines && withClose.length <= maxChars) {
    return withClose;
  }

  // Otherwise pop trailing lines until the fence closes or there is room to close it.
  while (lines.length > 0) {
    lines.pop();
    const trimmed = lines.join('\n').trimEnd();
    if (!trimmed) return '';
    marker = findUnclosedFenceMarker(trimmed.split('\n'));
    if (!marker) return trimmed;
    const candidate = `${trimmed}\n${marker}`;
    if (candidate.split('\n').length <= maxLines && candidate.length <= maxChars) {
      return candidate;
    }
  }
  return '';
}

function truncateBodyToBudget(
  body: string,
  maxLines: number,
  maxChars: number,
): { text: string; truncatedLines: boolean; truncatedChars: boolean } {
  if (!body || maxLines <= 0 || maxChars <= 0) {
    return {
      text: '',
      truncatedLines: Boolean(body) && maxLines <= 0,
      truncatedChars: Boolean(body) && maxChars <= 0,
    };
  }

  let lines = body.split('\n');
  let truncatedLines = false;
  let truncatedChars = false;

  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    truncatedLines = true;
  }

  let trimmed = lines.join('\n').trimEnd();
  if (trimmed.length > maxChars) {
    // Prefer cutting on line boundary first to keep Markdown tidy.
    const keptLines: string[] = [];
    let len = 0;
    for (const line of lines) {
      const add = keptLines.length === 0 ? line.length : line.length + 1;
      if (len + add > maxChars) break;
      keptLines.push(line);
      len += add;
    }
    trimmed = keptLines.length > 0 ? keptLines.join('\n').trimEnd() : trimmed.slice(0, maxChars).trimEnd();
    truncatedChars = true;
  }

  if (truncatedLines || truncatedChars) {
    trimmed = ensureClosedFences(trimmed, maxLines, maxChars);
  }

  return { text: trimmed, truncatedLines, truncatedChars };
}

function extractWikiIndexSection(text: string, heading: string): { body: string; wikiSection: string } {
  if (!text) return { body: text, wikiSection: '' };
  const wikiHeadingRe = new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`);
  const lines = text.split('\n');
  let marker: string | null = null;
  let start = -1;
  let end = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextMarker = updateFenceState(line, marker);
    if (marker === null && nextMarker === null) {
      if (start === -1 && wikiHeadingRe.test(line.trim())) {
        start = i;
      } else if (start !== -1 && /^#{1,2}\s+/.test(line)) {
        end = i;
        break;
      }
    }
    marker = nextMarker;
  }

  if (start === -1) return { body: text, wikiSection: '' };

  const wikiSection = lines.slice(start, end).join('\n').trim();
  const remaining = collapseBlankLines([...lines.slice(0, start), ...lines.slice(end)].join('\n'));
  return { body: remaining, wikiSection };
}

type ProtectedBlockKind = 'human' | 'wiki' | 'agent';

interface ProtectedBlock {
  kind: ProtectedBlockKind;
  text: string;
  displayOrder: number;
}

function truncateTextToBudget(
  body: string,
  fallbackBlock: string,
  maxLines: number,
  maxChars: number,
): { text: string; truncatedLines: boolean; truncatedChars: boolean } {
  return truncateWithProtectedBlocks(
    body,
    fallbackBlock ? [{ kind: 'human', text: fallbackBlock, displayOrder: 0 }] : [],
    maxLines,
    maxChars,
  );
}

function truncateWithProtectedBlocks(
  body: string,
  protectedBlocks: ProtectedBlock[],
  maxLines: number,
  maxChars: number,
): { text: string; truncatedLines: boolean; truncatedChars: boolean; droppedKinds: ProtectedBlockKind[] } {
  const activeBlocks = protectedBlocks.filter((b) => b.text.length > 0);
  const orderedAll = [...activeBlocks].sort((a, b) => a.displayOrder - b.displayOrder);
  const tailAll = orderedAll.map((b) => b.text).join('\n\n');
  const combined = tailAll ? (body ? `${body}\n\n${tailAll}` : tailAll) : body;
  const origLines = combined ? combined.split('\n').length : 0;
  const origChars = combined.length;

  const origOverLines = origLines > maxLines;
  const origOverChars = origChars > maxChars;

  if (!origOverLines && !origOverChars) {
    return { text: combined, truncatedLines: false, truncatedChars: false, droppedKinds: [] };
  }

  if (activeBlocks.length === 0) {
    const res = truncateBodyToBudget(body, maxLines, maxChars);
    return {
      text: res.text,
      truncatedLines: res.truncatedLines || origOverLines,
      truncatedChars: res.truncatedChars || origOverChars,
      droppedKinds: [],
    };
  }

  // Admit protected blocks in priority order (array order): human -> wiki -> agent.
  const admitted: ProtectedBlock[] = [];
  const droppedKinds: ProtectedBlockKind[] = [];
  let usedLines = 0;
  let usedChars = 0;

  for (const block of activeBlocks) {
    const blockLines = block.text.split('\n').length;
    const sepLines = admitted.length > 0 ? 1 : 0;
    const sepChars = admitted.length > 0 ? 2 : 0;
    if (usedLines + sepLines + blockLines <= maxLines && usedChars + sepChars + block.text.length <= maxChars) {
      admitted.push(block);
      usedLines += sepLines + blockLines;
      usedChars += sepChars + block.text.length;
    } else if (block.kind === 'human' && admitted.length === 0) {
      // Even the highest-priority human block exceeds the hard budget; keep as much as fits strictly.
      const strict = truncateBodyToBudget(block.text, maxLines, maxChars);
      const restDropped = activeBlocks.filter((b) => b.kind !== 'human').map((b) => b.kind);
      return {
        text: strict.text,
        truncatedLines: origOverLines || strict.truncatedLines,
        truncatedChars: origOverChars || strict.truncatedChars,
        droppedKinds: restDropped,
      };
    } else {
      droppedKinds.push(block.kind);
    }
  }

  const tailBlock = [...admitted]
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .map((b) => b.text)
    .join('\n\n');
  const tailLines = tailBlock ? tailBlock.split('\n').length : 0;
  const bodyMaxLines = tailBlock ? maxLines - tailLines - 1 : maxLines;
  const bodyMaxChars = tailBlock ? maxChars - tailBlock.length - 2 : maxChars;

  if (!body || bodyMaxLines <= 0 || bodyMaxChars <= 0) {
    return {
      text: tailBlock,
      truncatedLines: origOverLines,
      truncatedChars: origOverChars,
      droppedKinds,
    };
  }

  const bodyRes = truncateBodyToBudget(body, bodyMaxLines, bodyMaxChars);
  const finalOut = bodyRes.text ? (tailBlock ? `${bodyRes.text}\n\n${tailBlock}` : bodyRes.text) : tailBlock;
  return {
    text: finalOut,
    truncatedLines: bodyRes.truncatedLines || origOverLines,
    truncatedChars: bodyRes.truncatedChars || origOverChars,
    droppedKinds,
  };
}

function findMissingProtectedItems(text: string, normText: string, items: ItemRecord[]): ItemRecord[] {
  const missing: ItemRecord[] = [];
  for (const item of items) {
    const idRe = new RegExp(`(?<![a-zA-Z0-9_])${escapeRegExp(item.id)}(?![a-zA-Z0-9_])`);
    const coveredById = idRe.test(text);
    const normTitle = normalizeTitle(item.title);
    const coveredByTitle = normTitle.length >= 2 && normText.includes(normTitle);
    if (!coveredById && !coveredByTitle) {
      missing.push(item);
    }
  }
  return missing;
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
  const invalidatedIdSet = new Set(opts.invalidatedItems.map((i) => i.id));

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
    const rawCitedItemIds = Array.isArray(op.cited_item_ids)
      ? Array.from(
          new Set(
            op.cited_item_ids
              .filter((x): x is string => typeof x === 'string')
              .map((x) => x.trim())
              .filter((x) => x.length > 0),
          ),
        )
      : [];
    const droppedInvalidatedCited: string[] = [];
    const droppedUnknownCited: string[] = [];
    const citedItemIds = rawCitedItemIds.filter((id) => {
      if (invalidatedIdSet.has(id)) {
        droppedInvalidatedCited.push(id);
        resurrectedSet.add(id);
        return false;
      }
      if (opts.activeItemIds && !opts.activeItemIds.has(id)) {
        droppedUnknownCited.push(id);
        return false;
      }
      return true;
    });
    if (droppedInvalidatedCited.length > 0) {
      warnings.push(
        `[wiki/${op.slug}.md] cited_item_ids 包含已作废条目 ID，已过滤：${droppedInvalidatedCited.join(', ')}`,
      );
    }
    if (droppedUnknownCited.length > 0) {
      warnings.push(
        `[wiki/${op.slug}.md] cited_item_ids 包含不存在或非活跃的条目 ID，已过滤：${droppedUnknownCited.join(', ')}`,
      );
    }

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

  // 2. Human-protected (protection === 2) and Agent-protected (protection === 1) coverage guards
  const normTextAfterStrip = normalizeTitle(text);
  const missingProtected = findMissingProtectedItems(text, normTextAfterStrip, opts.protectedHumanItems);
  const missingProtectedAgent = findMissingProtectedItems(text, normTextAfterStrip, opts.protectedAgentItems ?? []);

  let humanFallbackBlock = '';
  let appendedProtectedFallback = false;
  if (missingProtected.length > 0) {
    appendedProtectedFallback = true;
    humanFallbackBlock = [FALLBACK_HEADING, ...missingProtected.map(formatFallbackLine)].join('\n');
    warnings.push(
      `模型输出遗漏 ${missingProtected.length} 条人工锁定条目（protection=2），已由系统护栏兜底追加：${missingProtected.map((i) => i.id).join(', ')}`,
    );
  }

  let agentFallbackBlock = '';
  if (missingProtectedAgent.length > 0) {
    agentFallbackBlock = [AGENT_FALLBACK_HEADING, ...missingProtectedAgent.map(formatFallbackLine)].join('\n');
  }

  // 3. L2 wiki downward index guard
  const activeWikiPages = opts.activeWikiPages ?? [];
  const missingWiki: Array<{ slug: string; title: string }> = [];
  for (const wp of activeWikiPages) {
    const slugRe = new RegExp(`(?<![a-zA-Z0-9-])${escapeRegExp(wp.slug)}(?![a-zA-Z0-9-])`);
    if (!text.includes(`wiki/${wp.slug}.md`) && !slugRe.test(text)) {
      missingWiki.push(wp);
    }
  }

  const wikiIndexHeading = (opts.wikiIndexHeading ?? DEFAULT_WIKI_INDEX_HEADING).trim() || DEFAULT_WIKI_INDEX_HEADING;
  const appendedWikiIndex = missingWiki.length > 0;
  const missingWikiLines = missingWiki.map((wp) => `- .smemory/wiki/${wp.slug}.md — ${wp.title}`);
  const missingWikiBlock = appendedWikiIndex ? [`## ${wikiIndexHeading}`, ...missingWikiLines].join('\n') : '';

  // 4. Hard budget enforcement with priority protection:
  //    human (protection=2) > L2 wiki pointers > agent (protection=1) > body.
  const maxLines = Math.max(1, Math.floor(opts.maxLines));
  const maxChars = Math.max(1, Math.floor(opts.maxChars));
  const appendOnlyTail = [missingWikiBlock, humanFallbackBlock, agentFallbackBlock].filter(Boolean).join('\n\n');
  const origTotalLines = (text ? text.split('\n').length : 0) + (appendOnlyTail ? (text ? 1 : 0) + appendOnlyTail.split('\n').length : 0);
  const origTotalChars = text.length + (appendOnlyTail ? (text ? 2 : 0) + appendOnlyTail.length : 0);

  let finalMarkdown: string;
  let truncatedLines = false;
  let truncatedChars = false;
  let droppedKinds: ProtectedBlockKind[] = [];

  if (origTotalLines <= maxLines && origTotalChars <= maxChars) {
    finalMarkdown = appendOnlyTail ? (text ? `${text}\n\n${appendOnlyTail}` : appendOnlyTail) : text;
  } else {
    const extracted = activeWikiPages.length > 0 ? extractWikiIndexSection(text, wikiIndexHeading) : { body: text, wikiSection: '' };
    const protectedWikiBlock = extracted.wikiSection
      ? [extracted.wikiSection, ...missingWikiLines].join('\n')
      : missingWikiBlock;
    const protectedBlocks: ProtectedBlock[] = [
      { kind: 'human', text: humanFallbackBlock, displayOrder: 1 },
      { kind: 'wiki', text: protectedWikiBlock, displayOrder: 0 },
      { kind: 'agent', text: agentFallbackBlock, displayOrder: 2 },
    ];
    const budgeted = truncateWithProtectedBlocks(extracted.body, protectedBlocks, maxLines, maxChars);
    finalMarkdown = budgeted.text;
    truncatedLines = budgeted.truncatedLines;
    truncatedChars = budgeted.truncatedChars;
    droppedKinds = budgeted.droppedKinds;
  }

  if (missingProtectedAgent.length > 0) {
    const agentIds = missingProtectedAgent.map((i) => i.id).join(', ');
    if (droppedKinds.includes('agent')) {
      warnings.push(
        `模型输出遗漏 ${missingProtectedAgent.length} 条 Agent 纠偏条目（protection=1），因预算优先保留人工锁定红线与 L2 专题指针未能追加兜底：${agentIds}`,
      );
    } else {
      warnings.push(
        `模型输出遗漏 ${missingProtectedAgent.length} 条 Agent 纠偏条目（protection=1），已由系统护栏兜底追加：${agentIds}`,
      );
    }
  }
  if (droppedKinds.includes('wiki')) {
    warnings.push('输出超过预算且人工锁定红线优先占满空间，L2 专题指针块未能完整保留');
  }
  if (truncatedLines) {
    warnings.push(`输出超过 max_lines=${maxLines}，已按硬上限截断`);
  }
  if (truncatedChars) {
    warnings.push(`输出超过 max_chars=${maxChars}，已按硬上限截断`);
  }

  const lineCount = finalMarkdown.length === 0 ? 0 : finalMarkdown.split('\n').length;
  const charCount = finalMarkdown.length;

  return {
    markdown: finalMarkdown,
    report: {
      truncated_lines: truncatedLines,
      truncated_chars: truncatedChars,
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
