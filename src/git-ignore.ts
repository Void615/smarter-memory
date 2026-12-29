import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizePathKey } from './platform';

export const GITIGNORE_FILE = '.gitignore';
export const SMEMORY_IGNORE_RULE = '.smemory/';

export type GitIgnoreAction = 'create' | 'update' | 'none' | 'skip';
export type GitIgnoreSkipReason = 'disabled' | 'not-git' | 'already-ignored';

export interface GitIgnorePlanEntry {
  root: string;
  path: string;
  action: GitIgnoreAction;
  reason?: GitIgnoreSkipReason;
  /** Full `.gitignore` content after the planned change (create/update only). */
  content?: string;
}

/** A project is a Git project when it (or an ancestor) has a `.git` directory or worktree file. */
export function isGitProject(root: string): boolean {
  try {
    const abs = path.resolve(root);
    if (!fs.statSync(abs).isDirectory()) return false;
    let cur = abs;
    for (;;) {
      if (fs.existsSync(path.join(cur, '.git'))) return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  } catch {
    return false;
  }
}

function canonicalRootKey(root: string): string {
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(root) : fs.realpathSync(root);
    return normalizePathKey(real);
  } catch {
    return normalizePathKey(path.resolve(root));
  }
}

/** Count active ignore lines that match `.smemory/` (with or without a leading slash). */
export function countIgnoreEntries(content: string): number {
  let count = 0;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\/?\.smemory(?:\/(?:\*\*|\*)?)?$/.test(line)) count++;
  }
  return count;
}

export function hasIgnoreRule(content: string): boolean {
  return countIgnoreEntries(content) > 0;
}

/** Append the managed rule once while preserving existing content and line endings. */
export function appendIgnoreRule(content: string, rule: string = SMEMORY_IGNORE_RULE): string {
  if (hasIgnoreRule(content)) return content;
  if (content.length === 0) return `${rule}\n`;
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const separator = content.endsWith('\n') ? '' : eol;
  return `${content}${separator}${rule}${eol}`;
}

/**
 * Plan project `.gitignore` updates for the selected roots. Duplicate roots (including
 * symlinks) are handled once; non-Git projects and disabled settings are skipped untouched.
 */
export function planGitIgnore(roots: string[], enabled: boolean): GitIgnorePlanEntry[] {
  const seen = new Set<string>();
  const out: GitIgnorePlanEntry[] = [];
  for (const rawRoot of roots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const root = path.resolve(rawRoot);
    const key = canonicalRootKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    const ignorePath = path.join(root, GITIGNORE_FILE);
    if (!enabled) {
      out.push({ root, path: ignorePath, action: 'skip', reason: 'disabled' });
      continue;
    }
    if (!isGitProject(root)) {
      out.push({ root, path: ignorePath, action: 'skip', reason: 'not-git' });
      continue;
    }
    const existed = fs.existsSync(ignorePath);
    const current = existed ? fs.readFileSync(ignorePath, 'utf8') : '';
    if (hasIgnoreRule(current)) {
      out.push({ root, path: ignorePath, action: 'none', reason: 'already-ignored' });
      continue;
    }
    out.push({
      root,
      path: ignorePath,
      action: existed ? 'update' : 'create',
      content: appendIgnoreRule(current),
    });
  }
  return out;
}
