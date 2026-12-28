import { CommandEvent, TranscriptEvents } from '../session-reader';
import { CONVENTION_RE, PITFALL_RE, RECENT_RE } from '../signals';
import { PageDef } from '../types';
import { collapseWhitespace, firstLine, uniq } from '../util';

export interface FactPack {
  session_id: string;
  cwd?: string;
  text: string;
  stats: {
    original_chars: number;
    kept_chars: number;
    reduction_ratio: number;
    command_count: number;
    file_count: number;
    key_line_count: number;
    dropped_output_chars: number;
  };
}

const NOISE_LINE_RE =
  /^(npm (warn|notice)|Downloading|Resolving|Fetching|Compiling|Building|Installing|Collecting|Requirement already|added \d+ packages|\[=+|-+>|>\s|\|\s|\s*$)/i;
const META_LINE_RE =
  /^(?:Created At:|Updated At:|Completed At:|Started At:|Command exited with code\s+-?\d+\.?|Process exited with code\s+-?\d+\.?|exit code:\s*-?\d+|Command output:)/i;
const ERROR_LINE_RE = /(error|exception|traceback|assertionerror|failed|failing|✗|panic:|fatal:)/i;

function sanitize(s: string): string {
  return s
    .split('\n')
    .filter((l) => !l.includes('<<<') && !l.includes('>>>'))
    .join('\n')
    .trim();
}

/** Deterministic output compression: drop tool metadata headers and noise lines, keep a small head. */
export function compressOutput(output: string, budget = 180): { text: string; dropped: number } {
  const original = output.length;
  if (!output) return { text: '', dropped: 0 };
  const keptLines: string[] = [];
  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (META_LINE_RE.test(trimmed)) continue;
    if (NOISE_LINE_RE.test(rawLine)) continue;
    keptLines.push(rawLine);
    if (keptLines.length >= 4) break;
  }
  let text = keptLines.join('\n');
  if (text.length > budget) text = text.slice(0, budget - 1) + '…';
  return { text, dropped: Math.max(0, original - text.length) };
}

function summarizeCommand(c: CommandEvent): { line: string; dropped: number } {
  const cmd = collapseWhitespace(c.command).slice(0, 120);
  const { text, dropped } = compressOutput(c.output);
  if (c.failed) {
    const errorLine =
      c.output
        .split('\n')
        .map((l) => collapseWhitespace(l))
        .find((l) => l && !META_LINE_RE.test(l) && ERROR_LINE_RE.test(l)) ||
      firstLine(text) ||
      'failed';
    const exitPart = c.exit !== null ? ` (exit=${c.exit})` : '';
    return {
      line: `- \`${cmd}\` => FAILED${exitPart} :: ${errorLine.slice(0, 140)}`,
      dropped,
    };
  }
  return {
    line: `- \`${cmd}\` => OK :: ${firstLine(text).slice(0, 80) || 'done'}`,
    dropped,
  };
}

/** Keep failed commands first (newest first), then fill with the most recent commands, preserving original order. */
function selectCommands(commands: CommandEvent[], limit = 12): CommandEvent[] {
  if (commands.length <= limit) return commands;
  const keep = new Set<number>();
  for (let i = commands.length - 1; i >= 0 && keep.size < limit; i--) {
    if (commands[i].failed) keep.add(i);
  }
  for (let i = commands.length - 1; i >= 0 && keep.size < limit; i--) {
    keep.add(i);
  }
  return commands.filter((_c, i) => keep.has(i));
}

function compilePageSignalRegexes(pages?: PageDef[]): RegExp[] | null {
  if (!pages?.length) return null;
  const out: RegExp[] = [];
  for (const page of pages) {
    for (const src of page.signals ?? []) {
      if (!src || /\\n|\n/.test(src)) continue;
      try {
        out.push(new RegExp(src, 'i'));
      } catch {
        /* invalid regex in config -> skip */
      }
    }
  }
  return out.length ? out : null;
}

/**
 * Stage 1 — deterministic trajectory cleaning (0-LLM).
 * Pure function: same transcript → same fact pack. Strips bulky tool output and keeps high-signal facts.
 */
export function buildFactPack(
  events: TranscriptEvents,
  sessionId: string,
  cwd?: string,
  pages?: PageDef[],
): FactPack {
  const users = uniq(events.users.map((u) => collapseWhitespace(sanitize(u)).slice(0, 300)).filter(Boolean)).slice(-5);
  const assistants = uniq(
    events.assistants.map((a) => collapseWhitespace(sanitize(a)).slice(0, 1000)).filter(Boolean),
  ).slice(-4);

  const selectedCommands = selectCommands(events.commands, 12);
  const cmdLines: string[] = [];
  let dropped = 0;
  for (const c of selectedCommands) {
    const s = summarizeCommand(c);
    cmdLines.push(s.line);
    dropped += s.dropped;
  }

  const files = events.files.slice(-15);

  const signalRes = compilePageSignalRegexes(pages);
  const textKeyCandidates: string[] = [];
  for (const text of [...events.users, ...events.assistants]) {
    for (const rawLine of text.split('\n')) {
      const line = collapseWhitespace(rawLine);
      if (!line || line.length < 4) continue;
      if (line.includes('<<<') || line.includes('>>>')) continue;
      const matched = signalRes
        ? signalRes.some((re) => re.test(line))
        : CONVENTION_RE.test(line) || PITFALL_RE.test(line) || RECENT_RE.test(line);
      if (matched) textKeyCandidates.push(line.slice(0, 240));
    }
  }
  const errorKeyCandidates: string[] = [];
  for (const c of selectedCommands) {
    if (c.failed) {
      for (const rawLine of c.output.split('\n')) {
        const line = collapseWhitespace(rawLine);
        if (line && !META_LINE_RE.test(line) && ERROR_LINE_RE.test(line)) {
          errorKeyCandidates.push(line.slice(0, 240));
        }
      }
    }
  }
  const uniqText = uniq(textKeyCandidates);
  const uniqErrors = uniq(errorKeyCandidates);
  const keyLines = (() => {
    if (!signalRes) return uniq([...uniqText, ...uniqErrors]).slice(0, 12);
    const maxErr = Math.min(uniqErrors.length, Math.max(4, 12 - uniqText.length));
    const errTail = maxErr > 0 ? uniqErrors.slice(-maxErr) : [];
    const textBudget = 12 - errTail.length;
    const textTail =
      textBudget > 0 ? uniqText.filter((l) => !errTail.includes(l)).slice(-textBudget) : [];
    return [...textTail, ...errTail];
  })();

  const parts: string[] = [`# SESSION ${sessionId}`];
  if (cwd) parts.push(`cwd: ${cwd}`);
  if (users.length) {
    parts.push('## User Requests', ...users.map((u) => `- ${u}`));
  }
  if (assistants.length) {
    parts.push('## Assistant Notes', ...assistants.map((a) => `- ${a}`));
  }
  if (cmdLines.length) {
    parts.push('## Commands', ...cmdLines);
  }
  if (files.length) {
    parts.push('## Files', ...files.map((f) => `- ${f}`));
  }
  if (keyLines.length) {
    parts.push('## Key Lines', ...keyLines.map((k) => `- ${k}`));
  }
  const text = parts.join('\n');
  const original = Math.max(events.original_chars, text.length);
  const reduction = original > 0 ? Math.max(0, 1 - text.length / original) : 0;
  return {
    session_id: sessionId,
    cwd,
    text,
    stats: {
      original_chars: original,
      kept_chars: text.length,
      reduction_ratio: Math.round(reduction * 1000) / 1000,
      command_count: events.commands.length,
      file_count: files.length,
      key_line_count: keyLines.length,
      dropped_output_chars: dropped,
    },
  };
}