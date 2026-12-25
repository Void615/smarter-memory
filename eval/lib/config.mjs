import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (smarter-memory/): eval/lib/config.mjs -> ../.. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * SWE-Bench-CL dataset pin.
 * Source: https://github.com/thomasjoshi/agents-never-forget (MIT License, data/).
 * Pinned to commit 74a38a90baace25635f3827ee2f98caff24b3768 so evaluation is reproducible.
 */
export const DATASET_PIN = {
  repo: 'thomasjoshi/agents-never-forget',
  commit: '74a38a90baace25635f3827ee2f98caff24b3768',
  license: 'MIT',
  file: 'SWE-Bench-CL-Curriculum.json',
  url: 'https://raw.githubusercontent.com/thomasjoshi/agents-never-forget/74a38a90baace25635f3827ee2f98caff24b3768/data/SWE-Bench-CL-Curriculum.json',
  sha256: '91bc39a769b6218419bd44308650e5d2c846ecd3e6f7a6c086f74a37b6db90f7',
  taskStream: {
    file: 'SWE-Bench-CL-Task-Stream.json',
    url: 'https://raw.githubusercontent.com/thomasjoshi/agents-never-forget/74a38a90baace25635f3827ee2f98caff24b3768/data/SWE-Bench-CL-Task-Stream.json',
    sha256: '44aae01b44f02b0e91fb7bb5774f19f083d89192cb0bd11061234b213ba6cb3d',
  },
  counts: { sequences: 8, tasks: 273 },
};

export const PROVIDER_TYPES = ['openai', 'anthropic', 'mock', 'codex'];
export const AGENT_TYPES = ['mini', 'codex'];
export const CONDITIONS = ['none', 'native', 'smarter-memory'];
export const GRADER_TYPES = ['command', 'swebench'];

export function defaultConfig(root = REPO_ROOT) {
  return {
    provider: {
      type: 'mock',
      model: 'mock-1',
      base_url: null,
      api_key_env: null,
      api_key: null,
      temperature: 0,
      max_tokens: 4096,
      timeout_ms: 120000,
      extra_headers: {},
      script: null,
    },
    agent: {
      type: 'mini',
      max_steps: 40,
      command_timeout_ms: 60000,
      task_timeout_ms: 1800000,
      codex: {
        bin: 'codex',
        sandbox: 'workspace-write',
        extra_args: [],
        native_memories: null,
        bypass_hook_trust: true,
        auth_source: '~/.codex/auth.json',
      },
    },
    condition: 'none',
    memory: {
      cli: path.join(root, 'dist', 'cli.js'),
      root: path.join(root, 'eval', '.cache', 'memory'),
      drain_timeout_ms: 120000,
      llm_mode: 'codex',
    },
    dataset: {
      path: null,
      cache_dir: path.join(root, 'eval', '.cache', 'datasets'),
      auto_download: true,
    },
    workspace: {
      root: path.join(root, 'eval', '.cache', 'workspaces'),
      repos_dir: path.join(root, 'eval', '.cache', 'repos'),
      update_mirrors: false,
      clone_timeout_ms: 1200000,
      keep: false,
    },
    grader: {
      type: 'swebench',
      command: '',
      timeout_ms: 600000,
      swebench: {
        dataset_name: 'SWE-bench/SWE-bench_Verified',
        max_workers: 4,
      },
    },
    run: {
      dir: path.join(root, 'eval', 'runs'),
      run_id: null,
      sequences: null,
      limit: null,
      task_ids: null,
      resume: true,
    },
    metrics: {
      lambda_f: 1,
      lambda_ft: 1,
      lambda_bwt: 1,
      lambda_aulc: 1,
      beta: 1,
    },
  };
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}

/** Expand ${ENV_VAR} placeholders in all string values (missing vars -> ''). */
export function expandEnv(value) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => process.env[name] ?? '');
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandEnv(v);
    return out;
  }
  return value;
}

export function expandHome(p) {
  if (typeof p !== 'string' || !p) return p;
  if (p === '~') return process.env.HOME || p;
  if (p.startsWith('~/')) return path.join(process.env.HOME || '', p.slice(2));
  return p;
}

export function loadConfig(configPath, overrides = {}) {
  let fileCfg = {};
  if (configPath) {
    const abs = path.resolve(configPath);
    fileCfg = JSON.parse(fs.readFileSync(abs, 'utf8'));
  }
  const merged = deepMerge(deepMerge(defaultConfig(), fileCfg), overrides || {});
  const cfg = expandEnv(merged);
  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg) {
  const errors = [];
  if (!PROVIDER_TYPES.includes(cfg.provider?.type)) {
    errors.push(`provider.type must be one of ${PROVIDER_TYPES.join('|')} (got ${cfg.provider?.type})`);
  }
  if (!AGENT_TYPES.includes(cfg.agent?.type)) {
    errors.push(`agent.type must be one of ${AGENT_TYPES.join('|')} (got ${cfg.agent?.type})`);
  }
  if (!CONDITIONS.includes(cfg.condition)) {
    errors.push(`condition must be one of ${CONDITIONS.join('|')} (got ${cfg.condition})`);
  }
  if (!GRADER_TYPES.includes(cfg.grader?.type)) {
    errors.push(`grader.type must be one of ${GRADER_TYPES.join('|')} (got ${cfg.grader?.type})`);
  }
  if (cfg.agent?.type === 'mini' && cfg.condition === 'smarter-memory') {
    errors.push(
      'condition=smarter-memory requires agent.type=codex (it works through Codex hooks + MCP); use condition=none with the mini agent',
    );
  }
  if (cfg.grader?.type === 'command' && !cfg.grader?.command) {
    errors.push('grader.command is required when grader.type=command');
  }
  if (errors.length) {
    const err = new Error(`Invalid eval config:\n  - ${errors.join('\n  - ')}`);
    err.code = 'INVALID_CONFIG';
    throw err;
  }
  return true;
}

/** Safe, printable view of the resolved config (never leaks api_key). */
export function redactConfig(cfg) {
  const copy = JSON.parse(JSON.stringify(cfg));
  if (copy.provider?.api_key) copy.provider.api_key = '***';
  if (copy.provider?.extra_headers) {
    for (const k of Object.keys(copy.provider.extra_headers)) {
      if (/auth|key|token/i.test(k)) copy.provider.extra_headers[k] = '***';
    }
  }
  return copy;
}