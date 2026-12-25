import { extractFilePaths } from '../session-reader';
import { normalizeErrorText } from '../util';

export function normalizePathStr(p: string): string {
  let s = p.trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s.toLowerCase();
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = esc.replace(/\*\*/g, '§§').replace(/\*/g, '[^/]*').replace(/§§/g, '.*');
  return new RegExp(`^${pattern}$`);
}

/** Does an input file path match a stored trigger path (exact, dir prefix, or simple glob)? */
export function pathMatches(inputPath: string, triggerPath: string): boolean {
  const input = normalizePathStr(inputPath);
  let trigger = normalizePathStr(triggerPath);
  if (!input || !trigger) return false;
  const trailingSlash = trigger.endsWith('/');
  trigger = trigger.replace(/\/+$/, '');
  if (!trigger) return false;
  if (trigger.includes('*')) {
    return globToRegExp(trigger).test(input) || input.startsWith(trigger.replace(/\*.*$/, ''));
  }
  if (input === trigger) return true;
  if (input.startsWith(trigger + '/')) return true;
  if (trailingSlash) return false;
  // input path may be absolute while triggers are repo-relative
  if (input.endsWith('/' + trigger)) return true;
  return false;
}

export function commandMatches(command: string | null | undefined, trigger: string): boolean {
  if (!command || !trigger) return false;
  const c = command.toLowerCase().replace(/\s+/g, ' ').trim();
  const t = trigger.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (c === t) return true;
  // Match on command-word boundaries so "pnpm test" never matches trigger "npm test".
  const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s;&|()])${esc}(?=$|[\\s;&|()])`).test(c);
}

export function keywordMatches(text: string, keyword: string): boolean {
  if (!text || !keyword) return false;
  const k = keyword.trim().toLowerCase();
  if (k.length < 2) return false;
  return text.toLowerCase().includes(k);
}

export function errorFingerprintMatches(outputText: string, fingerprint: string): boolean {
  if (!outputText || !fingerprint) return false;
  const fpRaw = fingerprint.toLowerCase().trim();
  if (outputText.toLowerCase().includes(fpRaw)) return true;
  const normOut = normalizeErrorText(outputText);
  const normFp = normalizeErrorText(fingerprint);
  return normFp.length >= 8 && normOut.includes(normFp);
}

function collectStrings(v: unknown, out: string[], depth = 0): void {
  if (depth > 4 || v === null || v === undefined) return;
  if (typeof v === 'string') {
    out.push(v);
    return;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return;
  if (Array.isArray(v)) {
    for (const x of v) collectStrings(x, out, depth + 1);
    return;
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const preferred = ['command', 'cmd', 'cmdline', 'file_path', 'path', 'file', 'files', 'paths', 'target_file', 'notebook_path', 'input', 'patch', 'content', 'text', 'output', 'stdout', 'stderr', 'message', 'result'];
    let hit = false;
    for (const k of preferred) {
      if (o[k] !== undefined && typeof o[k] !== 'function') {
        collectStrings(o[k], out, depth + 1);
        hit = true;
      }
    }
    if (!hit) {
      for (const k of Object.keys(o)) collectStrings(o[k], out, depth + 1);
    }
  }
}

/** Extract candidate file paths from whatever shape tool_input arrives in. */
export function extractToolPaths(toolInput: unknown): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    const t = s.trim().replace(/^["'`]|["'`]$/g, '');
    if (t && t.length <= 300) out.push(t);
  };
  if (typeof toolInput === 'string') {
    const patchRe = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = patchRe.exec(toolInput)) !== null) push(m[1]);
    if (!out.length) {
      const looksPath = /^[\w./@-]+\.\w{1,8}$/.test(toolInput.trim()) || /^[\w.-]+\/[\w./-]+$/.test(toolInput.trim());
      if (looksPath) push(toolInput);
    }
    for (const f of extractFilePaths(toolInput)) push(f);
    return Array.from(new Set(out));
  }
  if (toolInput && typeof toolInput === 'object') {
    const o = toolInput as Record<string, unknown>;
    for (const key of ['file_path', 'path', 'file', 'filename', 'filePath', 'target_file', 'notebook_path']) {
      const v = o[key];
      if (typeof v === 'string') push(v);
    }
    for (const key of ['files', 'paths', 'file_paths']) {
      const v = o[key];
      if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') push(x);
    }
    const texts: string[] = [];
    collectStrings(toolInput, texts);
    for (const t of texts) {
      for (const f of extractFilePaths(t)) push(f);
      const patchRe = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
      let m: RegExpExecArray | null;
      while ((m = patchRe.exec(t)) !== null) push(m[1]);
    }
  }
  return Array.from(new Set(out));
}

export function extractToolCommand(toolInput: unknown): string | null {
  if (typeof toolInput === 'string') return toolInput.slice(0, 2000);
  if (toolInput && typeof toolInput === 'object') {
    const o = toolInput as Record<string, unknown>;
    for (const key of ['command', 'cmd', 'cmdline']) {
      const v = o[key];
      if (typeof v === 'string') return v.slice(0, 2000);
      if (Array.isArray(v)) return v.map((x) => String(x)).join(' ').slice(0, 2000);
    }
  }
  return null;
}

export function extractToolOutput(toolResponse: unknown): string {
  if (typeof toolResponse === 'string') return toolResponse.slice(0, 20000);
  const parts: string[] = [];
  collectStrings(toolResponse, parts);
  if (parts.length) return parts.join('\n').slice(0, 20000);
  try {
    return JSON.stringify(toolResponse ?? '').slice(0, 20000);
  } catch {
    return '';
  }
}