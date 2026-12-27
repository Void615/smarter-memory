import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalPath, isWindows, normalizePathKey } from './platform';

export { canonicalPath, normalizePathKey };

export function nowMs(): number {
  return Date.now();
}

export function iso(ts: number | null | undefined): string {
  if (!ts) return '';
  try {
    return new Date(ts).toISOString();
  } catch {
    return '';
  }
}

export function sha1(s: string | Buffer): string {
  return crypto.createHash('sha1').update(s).digest('hex');
}

export function sha256(s: string | Buffer): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function randomId(prefix: string, bytes = 5): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/** Atomic write: write to a temp file in the same directory, then rename (with Windows lock retry). */
export function atomicWriteFileSync(file: string, content: string | Buffer): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, content);
  const maxAttempts = isWindows ? 4 : 1;
  const sleepBuf = isWindows ? new Int32Array(new SharedArrayBuffer(4)) : null;
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err: any) {
      const code = err?.code;
      const retryable = isWindows && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES');
      if (!retryable || attempt >= maxAttempts) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        throw err;
      }
      Atomics.wait(sleepBuf!, 0, 0, 25 * attempt);
    }
  }
}

export function readJsonSafe<T>(file: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function safeJsonParse<T = unknown>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, max);
  return s.slice(0, max - 1) + '…';
}

export function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function firstLine(s: string): string {
  const i = s.indexOf('\n');
  return collapseWhitespace(i >= 0 ? s.slice(0, i) : s);
}

/** Normalize a title so that near-identical titles can be compared for anti-rollback / merge. */
export function normalizeTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：,.!?;:'"“”‘’（）()\[\]【】<>《》·…\-—_|/\\]/g, '')
    .trim();
}

/**
 * Normalize error text into a stable fingerprint:
 * lowercase, strip volatile parts (hex addresses, numbers, whitespace, temp paths).
 */
export function normalizeErrorText(s: string): string {
  return s
    .toLowerCase()
    .replace(/0x[0-9a-f]+/g, '<hex>')
    .replace(/[0-9a-f]{12,}/g, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\/tmp\/[^\s)]+/g, '<path>')
    .replace(/[a-z]:[\\/][^\s)]*[\\/]temp[\\/][^\s)]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/**
 * Simple bilingual tokenizer: ASCII words (len >= 2) + CJK character bigrams.
 * Deterministic and dependency-free — used for 0-LLM routing / lexical scoring.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  const ascii = lower.match(/[a-z_][a-z0-9_-]{1,}/g) ?? [];
  for (const w of ascii) out.push(w);
  const cjkChunks = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const chunk of cjkChunks) {
    if (chunk.length === 1) {
      out.push(chunk);
      continue;
    }
    for (let i = 0; i < chunk.length - 1; i++) out.push(chunk.slice(i, i + 2));
  }
  return Array.from(new Set(out));
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function uniq<T>(arr: T[]): T[] {
  return Array.from(new Set(arr));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function isPathWithin(child: string, parent: string): boolean {
  const c = normalizePathKey(child);
  const p = normalizePathKey(parent);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}