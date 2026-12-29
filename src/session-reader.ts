import * as fs from 'node:fs';
import { antigravityAdapter } from './adapters/antigravity';
import { claudeAdapter } from './adapters/claude';
import { safeJsonParse, uniq } from './util';

export interface CommandEvent {
  command: string;
  output: string;
  exit: number | null;
  failed: boolean;
}

export interface TranscriptEvents {
  session_id?: string;
  cwd?: string;
  users: string[];
  assistants: string[];
  commands: CommandEvent[];
  orphan_outputs: string[];
  files: string[];
  original_chars: number;
  lines: number;
}

/** Incremental read contract: when `afterMs` is set, content records at or before the boundary are dropped. */
export interface ReadTranscriptOptions {
  afterMs?: number;
}

const RECORD_TIMESTAMP_KEYS = ['timestamp', 'created_at', 'createdAt', 'time'];

function parseRecordTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Timestamp of a transcript record in epoch ms, checking common top-level and payload fields. */
export function recordTimestampMs(rec: unknown): number | null {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const obj = rec as Record<string, unknown>;
  for (const key of RECORD_TIMESTAMP_KEYS) {
    const ts = parseRecordTime(obj[key]);
    if (ts !== null) return ts;
  }
  const payload = obj.payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const p = payload as Record<string, unknown>;
    for (const key of RECORD_TIMESTAMP_KEYS) {
      const ts = parseRecordTime(p[key]);
      if (ts !== null) return ts;
    }
  }
  return null;
}

/** True when the record is timestamped at or before the incremental boundary. Untimestamped records are kept. */
export function isAtOrBeforeBoundary(rec: unknown, opts?: ReadTranscriptOptions): boolean {
  if (!opts || opts.afterMs === undefined) return false;
  const ts = recordTimestampMs(rec);
  return ts !== null && ts <= opts.afterMs;
}

const FILE_RE =
  /(?:^|[\s"'`(=,:：，、])((?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w.@-]+[\\/])+[\w.@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|c|h|cpp|hpp|json|md|toml|yaml|yml|sql|sh|graphql|proto|css|html|vue|svelte))/g;

export function extractFilePaths(text: string): string[] {
  const out: string[] = [];
  FILE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_RE.exec(text)) !== null) {
    let p = m[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (p.length > 120) continue;
    if (/(^|\/)(node_modules|\.git|dist|build|\.next|coverage)\//.test(p)) continue;
    out.push(p);
  }
  return uniq(out);
}

function extractText(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object') {
          const o = c as Record<string, unknown>;
          if (typeof o.text === 'string') return o.text;
          if (typeof o.content === 'string') return o.content;
          if (Array.isArray(o.content)) return extractText(o.content);
          if (typeof o.thinking === 'string') return '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object') {
    const o = content as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (typeof o.content === 'string') return o.content;
    if (typeof o.output === 'string') return o.output;
    if (typeof o.stdout === 'string' || typeof o.stderr === 'string') {
      return [o.stdout, o.stderr].filter((x): x is string => typeof x === 'string').join('\n');
    }
  }
  return '';
}

export function objectToText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const direct = extractText(v);
  if (direct) return direct;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function normalizeCommand(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return raw.trim() || null;
  if (Array.isArray(raw)) return raw.map((x) => String(x)).join(' ').trim() || null;
  return null;
}

export function parseCallCommand(name: string | undefined, argsRaw: unknown): string | null {
  if (argsRaw && typeof argsRaw === 'object') {
    const o = argsRaw as Record<string, unknown>;
    const cmd = normalizeCommand(o.command ?? o.cmd ?? o.cmdline ?? o.script);
    if (cmd) return cmd;
    return null;
  }
  if (typeof argsRaw !== 'string') return null;
  const parsed = safeJsonParse<Record<string, unknown>>(argsRaw);
  if (parsed && typeof parsed === 'object') {
    const cmd = normalizeCommand(parsed.command ?? parsed.cmd ?? parsed.cmdline ?? parsed.script);
    if (cmd) return cmd;
    return null;
  }
  if (name && /shell|exec|bash|terminal|command/i.test(name)) return argsRaw.trim() || null;
  return null;
}

export function detectExitCode(output: string): number | null {
  const patterns = [
    /exit(?:ed)?\s*(?:with)?\s*(?:code|status)\s*[:=]?\s*(-?\d+)/i,
    /exit_code["']?\s*[:=]\s*(-?\d+)/i,
    /process exited with code\s+(-?\d+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(output);
    if (m) return Number(m[1]);
  }
  return null;
}

export function looksFailed(output: string, exit: number | null): boolean {
  if (exit !== null) return exit !== 0;
  const head = output.slice(0, 4000);
  if (/\b0 errors?\b/i.test(head)) return false;
  return /(error:|error\b|exception|traceback|assertionerror|failed|failing|✗|command failed)/i.test(head);
}

export function parseCodexTranscript(raw: string, opts?: ReadTranscriptOptions): TranscriptEvents {
  const lines = raw.split('\n');
  const events: TranscriptEvents = {
    users: [],
    assistants: [],
    commands: [],
    orphan_outputs: [],
    files: [],
    original_chars: 0,
    lines: lines.length,
  };
  const pendingCalls: Array<{ call_id?: string; command?: string; nonCommandArgs?: string }> = [];
  const pendingByCallId = new Map<string, { command?: string }>();
  let lastCommandIdx = -1;
  const corpusParts: string[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    const rec = safeJsonParse<any>(line);
    if (!rec || typeof rec !== 'object') continue;
    if (rec.type === 'session_meta' || (!rec.payload && rec.id && rec.cwd)) {
      const p = rec.payload ?? rec;
      if (p.id) events.session_id = String(p.id);
      if (p.cwd) events.cwd = String(p.cwd);
      continue;
    }
    if (isAtOrBeforeBoundary(rec, opts)) continue;
    const p = rec.payload ?? rec;
    const t = p.type ?? rec.type;
    const role = p.role ?? rec.role;

    if (role || t === 'message') {
      const text = extractText(p.content ?? rec.content);
      if (!text) continue;
      events.original_chars += text.length;
      corpusParts.push(text);
      if (role === 'user') events.users.push(text);
      else if (role === 'assistant') events.assistants.push(text);
      else events.orphan_outputs.push(text);
      continue;
    }

    if (t === 'function_call' || t === 'custom_tool_call' || t === 'local_shell_call' || (p.name && (p.arguments !== undefined || p.input !== undefined))) {
      const name = typeof p.name === 'string' ? p.name : undefined;
      const argsRaw = p.arguments ?? p.input ?? p.action;
      const callId = p.call_id ?? p.id;
      const command = parseCallCommand(name, argsRaw);
      if (command) {
        const idx = events.commands.push({ command, output: '', exit: null, failed: false }) - 1;
        lastCommandIdx = idx;
        if (callId) pendingByCallId.set(String(callId), { command });
        pendingCalls.push({ call_id: callId ? String(callId) : undefined, command });
      } else if (argsRaw !== undefined) {
        const text = typeof argsRaw === 'string' ? argsRaw : objectToText(argsRaw);
        if (text) {
          events.original_chars += text.length;
          corpusParts.push(text);
          pendingCalls.push({ call_id: callId ? String(callId) : undefined, nonCommandArgs: text });
        }
      }
      continue;
    }

    if (
      t === 'function_call_output' ||
      t === 'custom_tool_call_output' ||
      t === 'local_shell_call_output' ||
      p.call_id !== undefined
    ) {
      const output = objectToText(p.output ?? p.result ?? p.content ?? '');
      if (!output) continue;
      events.original_chars += output.length;
      corpusParts.push(output);
      const callId = p.call_id !== undefined ? String(p.call_id) : undefined;
      let attached = false;
      if (callId && pendingByCallId.has(callId)) {
        const cmd = pendingByCallId.get(callId)!.command;
        for (let i = events.commands.length - 1; i >= 0; i--) {
          if (events.commands[i].command === cmd && events.commands[i].output === '') {
            events.commands[i].output = output;
            attached = true;
            break;
          }
        }
      }
      if (!attached && lastCommandIdx >= 0 && events.commands[lastCommandIdx].output === '') {
        events.commands[lastCommandIdx].output = output;
        attached = true;
      }
      if (!attached) events.orphan_outputs.push(output);
      continue;
    }

    // Anthropic-style content blocks: [{type:'tool_use'...},{type:'tool_result'...}]
    if (Array.isArray(rec.content)) {
      for (const item of rec.content) {
        if (!item || typeof item !== 'object') continue;
        const it = item as Record<string, unknown>;
        if (it.type === 'tool_use') {
          const cmd = parseCallCommand(it.name as string, it.input);
          if (cmd) {
            const idx = events.commands.push({ command: cmd, output: '', exit: null, failed: false }) - 1;
            lastCommandIdx = idx;
            if (it.id) pendingByCallId.set(String(it.id), { command: cmd });
          }
        } else if (it.type === 'tool_result') {
          const output = objectToText(it.content);
          events.original_chars += output.length;
          corpusParts.push(output);
          if (lastCommandIdx >= 0 && events.commands[lastCommandIdx].output === '') {
            events.commands[lastCommandIdx].output = output;
          }
        }
      }
    }
  }

  for (const c of events.commands) {
    c.exit = detectExitCode(c.output);
    c.failed = looksFailed(c.output, c.exit);
  }
  events.files = extractFilePaths(corpusParts.join('\n')).slice(0, 40);
  return events;
}

export function readTranscript(file: string, opts?: ReadTranscriptOptions): TranscriptEvents {
  const raw = fs.readFileSync(file, 'utf8');
  let checked = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const rec = safeJsonParse<unknown>(line);
    if (antigravityAdapter.canParseTranscript(rec)) return antigravityAdapter.parseTranscript(raw, opts);
    if (claudeAdapter.canParseTranscript(rec)) return claudeAdapter.parseTranscript(raw, opts);
    // Codex transcripts are the fallback; only scan a bounded header before falling back.
    if (++checked >= 40) break;
  }
  return parseCodexTranscript(raw, opts);
}