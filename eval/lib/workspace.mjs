import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function gitEnv() {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}

export function git(args, { cwd, timeoutMs = 120000, allowFail = false, input } = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
    env: gitEnv(),
    input,
  });
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${(res.stderr || '').slice(0, 800)}`);
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/** Local bare mirror cache of a GitHub repo (repo = "owner/name"). */
export function ensureRepoMirror(repo, cfg, { log = () => {} } = {}) {
  const mirrorDir = path.join(cfg.workspace.repos_dir, `${repo.replace(/\//g, '__')}.git`);
  const exists = fs.existsSync(path.join(mirrorDir, 'HEAD'));
  if (!exists) {
    fs.mkdirSync(path.dirname(mirrorDir), { recursive: true });
    const url = cfg.workspace.repo_url_base
      ? `${String(cfg.workspace.repo_url_base).replace(/\/$/, '')}/${repo}.git`
      : `https://github.com/${repo}.git`;
    log(`[workspace] cloning mirror ${url} …`);
    git(['clone', '--mirror', url, mirrorDir], { timeoutMs: cfg.workspace.clone_timeout_ms });
  } else if (cfg.workspace.update_mirrors) {
    git(['remote', 'update', '--prune'], { cwd: mirrorDir, timeoutMs: cfg.workspace.clone_timeout_ms, allowFail: true });
  }
  return mirrorDir;
}

/**
 * Create an isolated checkout for one task at task.base_commit.
 * Fixture tasks may carry `repo_path` (a local git repository) instead of a GitHub slug.
 */
export function prepareWorkspace(task, cfg, dir, { log = () => {} } = {}) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  let source;
  if (task.repo_path) {
    source = path.resolve(task.repo_path);
  } else {
    source = ensureRepoMirror(task.repo, cfg, { log });
  }
  if (task.repo_path) {
    git(['clone', '--quiet', source, dir], { timeoutMs: 120000 });
  } else {
    git(['clone', '--quiet', '--shared', '--no-checkout', source, dir], { timeoutMs: 300000 });
  }
  git(['checkout', '--quiet', '--detach', task.base_commit], { cwd: dir, timeoutMs: 300000 });
  const head = git(['rev-parse', 'HEAD'], { cwd: dir }).stdout.trim();
  if (head !== task.base_commit) {
    throw new Error(`workspace HEAD ${head} != base_commit ${task.base_commit} for ${task.instance_id}`);
  }
  // Make commits work in the checkout even if global git identity is missing.
  git(['config', 'user.email', 'eval@smarter-memory.local'], { cwd: dir, allowFail: true });
  git(['config', 'user.name', 'Smarter Memory Eval'], { cwd: dir, allowFail: true });
  // Keep build/cache artifacts produced by the agent (or by tests) out of the collected patch.
  const excludeFile = path.join(dir, '.git', 'info', 'exclude');
  try {
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    fs.appendFileSync(excludeFile, `\n# smarter-memory eval — ignore runtime artifacts\n${JUNK_PATTERNS.join('\n')}\n`);
  } catch {
    /* ignore */
  }
  return dir;
}

/** Patterns that must never end up in a model patch (bytecode, caches, virtualenvs, deps). */
export const JUNK_PATTERNS = [
  '__pycache__/',
  '*.py[cod]',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.tox/',
  '.coverage',
  '.coverage.*',
  'htmlcov/',
  '*.egg-info/',
  '.venv/',
  'venv/',
  'node_modules/',
  '.DS_Store',
];

function isJunkPath(p) {
  const clean = String(p || '').replace(/^"|"$/g, '');
  if (!clean) return false;
  return JUNK_PATTERNS.some((pat) => {
    if (pat.endsWith('/')) {
      const dir = pat.slice(0, -1);
      return clean.includes(`/${dir}/`) || clean.startsWith(`${dir}/`);
    }
    if (pat.includes('*')) {
      const re = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
      return re.test(path.posix.basename(clean));
    }
    return clean === pat || clean.endsWith(`/${pat}`);
  });
}

/** Drop junk-file sections (bytecode, caches, node_modules, …) from a unified diff. */
export function sanitizePatch(patch) {
  const text = String(patch || '');
  if (!text.trim()) return '';
  const parts = text.split(/^(?=diff --git )/m).filter((p) => p.trim());
  const kept = [];
  for (const part of parts) {
    const first = part.split('\n', 1)[0];
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(first);
    const p = m ? m[2] : '';
    if (p && isJunkPath(p)) continue;
    kept.push(part.endsWith('\n') ? part : `${part}\n`);
  }
  return kept.join('');
}

/** Collect the agent's changes as a unified diff relative to the task base commit. */
export function collectPatch(dir) {
  git(['add', '-A'], { cwd: dir, timeoutMs: 60000 });
  const diff = git(['diff', '--cached', '--no-color', 'HEAD'], { cwd: dir, timeoutMs: 60000 }).stdout;
  return sanitizePatch(diff);
}

export function patchStats(patch) {
  const files = new Set();
  for (const line of String(patch || '').split('\n')) {
    const m = /^\+\+\+ b\/(.+)$/.exec(line);
    if (m) files.add(m[1]);
  }
  return { files: Array.from(files), chars: String(patch || '').length };
}