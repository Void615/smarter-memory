import { DreamGuardReport, ItemRecord } from '../types';
import { clip, normalizeTitle } from '../util';

export interface DreamGuardOptions {
  protectedHumanItems: ItemRecord[];
  invalidatedItems: ItemRecord[];
  maxLines: number;
  maxChars: number;
}

const FALLBACK_HEADING = '## 人工锁定红线（系统护栏兜底）';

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

/**
 * Deterministic post-LLM guards for L3 MEMORY.md:
 * 1. Normalize line endings & trailing whitespace.
 * 2. Detect & strip direct references to invalidated items (anti-resurrection blacklist).
 * 3. Guarantee coverage of human-locked (protection === 2) items, appending a compact fallback section if missing.
 * 4. Enforce hard line and character budgets (maxLines / maxChars).
 */
export function applyDreamGuards(
  rawMarkdown: string,
  opts: DreamGuardOptions,
): { markdown: string; report: DreamGuardReport } {
  const warnings: string[] = [];
  let text = normalizeNewlines(rawMarkdown);

  // 1. Invalidated blacklist guard
  const resurrectedSet = new Set<string>();
  const directIdRes: RegExp[] = [];
  const normTextInitial = normalizeTitle(text);

  for (const inv of opts.invalidatedItems) {
    const idRe = new RegExp(`(?<![a-zA-Z0-9_])${escapeRegExp(inv.id)}(?![a-zA-Z0-9_])`);
    const hasId = idRe.test(text);
    if (hasId) directIdRes.push(idRe);
    const normTitle = normalizeTitle(inv.title);
    const hasTitle = normTitle.length >= 6 && normTextInitial.includes(normTitle);
    if (hasId || hasTitle) {
      resurrectedSet.add(inv.id);
      warnings.push(
        hasId
          ? `检测到已作废条目 ${inv.id}（${inv.title}）被直接引用，已移除对应行`
          : `检测到已作废条目标题 ${inv.id}（${inv.title}）可能被复活，请人工复核`,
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

  // 3. Hard budget enforcement
  const maxLines = Math.max(1, Math.floor(opts.maxLines));
  const maxChars = Math.max(1, Math.floor(opts.maxChars));
  const budgeted = truncateTextToBudget(text, fallbackBlock, maxLines, maxChars);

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
      resurrected_invalidated_ids: Array.from(resurrectedSet),
      warnings,
    },
  };
}
