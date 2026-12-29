import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expandHome } from './config.mjs';
import { buildIsolatedCodexConfig, resolveLocalCodexHome } from './codex-config.mjs';

function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
}

function runMemoryCli(cfg, args, env, timeoutMs = 60000) {
  if (!fs.existsSync(cfg.memory.cli)) {
    throw new Error(
      `Smarter Memory CLI not found at ${cfg.memory.cli}. Run \`npm run build\` in the repository root first (condition=smarter-memory needs dist/cli.js).`,
    );
  }
  const cwd = env?.SMARTER_MEMORY_PROJECT && fs.existsSync(env.SMARTER_MEMORY_PROJECT)
    ? env.SMARTER_MEMORY_PROJECT
    : undefined;
  const res = spawnSync(process.execPath, [cfg.memory.cli, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    cwd,
    env,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null };
}

function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Build the isolated environment (CODEX_HOME + optional memory home/socket) for one sequence. */
export function prepareSeqEnv({ cfg, runDir, sequence, condition = cfg.condition, log = () => {} }) {
  const base = path.join(runDir, 'env', safeName(sequence.id));
  const codexHome = path.join(base, 'codex');
  fs.mkdirSync(codexHome, { recursive: true });

  // Inherit the user's local Codex provider/model settings (config.toml) and auth.
  const localHome = resolveLocalCodexHome(cfg);
  const localConfigPath = path.join(localHome, 'config.toml');
  const localConfigText = fs.existsSync(localConfigPath) ? fs.readFileSync(localConfigPath, 'utf8') : '';
  const explicitAuth = cfg.agent?.codex?.auth_source ? expandHome(cfg.agent.codex.auth_source) : null;
  const authCandidates = [path.join(localHome, 'auth.json'), expandHome('~/.codex/auth.json'), explicitAuth].filter(Boolean);
  const authSource = authCandidates.find((p) => fs.existsSync(p)) || null;
  const authDest = path.join(codexHome, 'auth.json');
  if (authSource) {
    fs.copyFileSync(authSource, authDest);
    try {
      fs.chmodSync(authDest, 0o600);
    } catch {
      /* ignore */
    }
  } else if (cfg.agent.type === 'codex') {
    log(
      `[memory] warning: no Codex auth.json found under ${localHome} or ~/.codex; if your local provider is API-key/gateway based make sure ${path.join(localHome, 'config.toml')} and its env_key are set`,
    );
  }

  const memoriesOn = condition === 'native' ? true : condition === 'smarter-memory' ? cfg.agent?.codex?.native_memories === true : false;
  const configText = buildIsolatedCodexConfig({
    localConfigText,
    memoriesOn,
    extraToml: cfg.agent?.codex?.config_toml_extra || cfg.agent?.codex?.extra_config_toml || '',
  });
  const isolatedConfigPath = path.join(codexHome, 'config.toml');
  fs.writeFileSync(isolatedConfigPath, configText);

  const env = { ...process.env, CODEX_HOME: codexHome };
  const result = {
    id: sequence.id,
    condition,
    dir: base,
    codexHome,
    localCodexHome: localHome,
    env,
    memoryHome: null,
    projectDir: null,
    socketPath: null,
    projects: new Map(), // cwd(workspace) -> project name recorded when first seen
  };

  if (condition === 'smarter-memory') {
    const projectDir = path.join(base, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const memoryHome = path.join(base, 'memory');
    const socketPath = path.join(base, 'memory.sock');
    const memEnv = {
      ...env,
      SMARTER_MEMORY_HOME: memoryHome,
      SMARTER_MEMORY_PROJECT: projectDir,
      SMARTER_MEMORY_SOCKET: socketPath,
      SMARTER_MEMORY_AGENTS_HOME: path.join(base, 'agents'),
      SMARTER_MEMORY_CODEX_HOME: codexHome,
      SMARTER_MEMORY_LLM: cfg.memory.llm_mode || 'codex',
    };
    const install = runMemoryCli(cfg, ['install', '--codex-home', codexHome], memEnv, 60000);
    if (install.status !== 0) {
      throw new Error(
        `smarter-memory install failed (${install.status}): ${(install.stderr || install.stdout).slice(0, 600)}`,
      );
    }
    result.memoryHome = memoryHome;
    result.projectDir = projectDir;
    result.socketPath = socketPath;
    result.env = memEnv;
    log(`[memory] prepared smarter-memory condition for ${sequence.id} (home=${memoryHome})`);
  }
  log(`[memory] isolated CODEX_HOME=${codexHome} inherits local config from ${localConfigPath}`);
  return result;
}

export function readMemoryStatus(seqEnv, cfg) {
  if (!seqEnv?.memoryHome) return null;
  const res = runMemoryCli(cfg, ['status', '--json'], seqEnv.env, 60000);
  const parsed = parseJsonOutput(res.stdout);
  if (!parsed && res.status !== 0) {
    throw new Error(`smarter-memory status --json failed (${res.status}): ${(res.stderr || res.stdout).slice(0, 400)}`);
  }
  return parsed;
}

export function snapshotMemory(seqEnv, cfg) {
  const status = readMemoryStatus(seqEnv, cfg);
  if (!status) return null;
  return {
    daemon: status.daemon || null,
    totals: status.totals || null,
    metrics: status.metrics || null,
    llm: status.llm || null,
    projects: (status.projects || []).map((p) => ({
      project: p.project ?? p.name ?? null,
      counts: p.counts ?? null,
      active: p.counts?.active ?? p.active ?? null,
      invalidated: p.counts?.invalidated ?? p.invalidated ?? null,
    })),
  };
}

const METRIC_KEYS = [
  'llm_calls',
  'llm_tokens_in',
  'llm_tokens_out',
  'hooks',
  'hook_hits',
  'searches',
  'deposits',
  'deposit_skipped',
  'job_errors',
  'markdown_human_edits',
  'mutations',
];

export function pickMetrics(metrics) {
  const out = {};
  for (const k of METRIC_KEYS) out[k] = Number(metrics?.[k] ?? 0);
  return out;
}

export function deltaMetrics(before, after) {
  const b = before || {};
  const a = after || {};
  const delta = {};
  for (const k of METRIC_KEYS) delta[k] = Math.max(0, Number(a[k] ?? 0) - Number(b[k] ?? 0));
  const totals = {
    active_delta: Math.max(0, Number(a.totals?.active ?? 0) - Number(b.totals?.active ?? 0)),
    invalidated_delta: Math.max(0, Number(a.totals?.invalidated ?? 0) - Number(b.totals?.invalidated ?? 0)),
    revisions_delta: Math.max(0, Number(a.totals?.revisions ?? 0) - Number(b.totals?.revisions ?? 0)),
  };
  return { metrics: delta, totals };
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** One daemon RPC over the sequence's isolated IPC endpoint (used for history reads only). */
function daemonRpc(socketPath, method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    const sock = net.createConnection(socketPath);
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`daemon rpc timeout (${method})`)), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      try {
        sock.write(JSON.stringify({ id: 1, method, params }) + '\n');
      } catch (e) {
        finish(e);
      }
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      try {
        const resp = JSON.parse(buf.slice(0, idx));
        if (resp.ok) finish(null, resp.result);
        else finish(new Error(resp.error?.message || 'daemon error'));
      } catch (e) {
        finish(e);
      }
    });
    sock.on('error', (e) => finish(e));
    sock.on('close', () => {
      if (!settled) finish(new Error('socket closed before response'));
    });
  });
}

/**
 * Consume `recent_jobs` result fields (source, result, duration, usage, skipped, errors)
 * for eval observability. Best-effort: missing daemon/socket returns null.
 */
export async function readRecentMemoryJobs(seqEnv, cfg, { limit = 10, timeoutMs = 5000 } = {}) {
  if (!seqEnv?.memoryHome || !seqEnv.socketPath) return null;
  try {
    const res = await daemonRpc(seqEnv.socketPath, 'recent_jobs', { limit, cwd: seqEnv.projectDir }, timeoutMs);
    return (res?.jobs || []).map((j) => ({
      id: j.id,
      kind: j.kind,
      status: j.status,
      trigger: j.trigger,
      source_keys: j.source_keys || [],
      duration_ms: j.duration_ms,
      usage: j.usage || null,
      skipped: j.skipped || [],
      errors: j.errors || [],
      error: j.error || null,
      result_status: j.result?.status ?? null,
      sessions_processed: j.result?.sessions_processed ?? null,
      sessions_failed: j.result?.sessions_failed ?? null,
      batches: Array.isArray(j.result?.batches) ? j.result.batches.length : null,
      tokens_in: j.result?.totals?.tokens_in ?? j.usage?.tokens_in ?? null,
      tokens_out: j.result?.totals?.tokens_out ?? j.usage?.tokens_out ?? null,
    }));
  } catch {
    return null;
  }
}

/** Wait until the Smarter Memory daemon finished its queued extraction jobs (SessionStart catch-up deposits are async). */
export async function drainMemory(seqEnv, cfg, { timeoutMs = cfg.memory?.drain_timeout_ms || 120000, log = () => {} } = {}) {
  if (!seqEnv?.memoryHome) return null;
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let logged = false;
  await sleep(300);
  for (;;) {
    let status;
    try {
      status = readMemoryStatus(seqEnv, cfg);
    } catch (e) {
      log(`[memory] status poll failed: ${String(e.message || e).slice(0, 200)}`);
      status = null;
    }
    last = status;
    if (status) {
      const d = status.daemon || {};
      const busy = Number(d.queued_jobs || 0) > 0 || d.running === true;
      if (!busy) break;
      if (!logged) {
        log(`[memory] draining daemon jobs (queued=${d.queued_jobs ?? '?'}, running=${d.running ?? '?'}) …`);
        logged = true;
      }
    }
    if (Date.now() >= deadline) {
      log(`[memory] warning: drain timed out after ${timeoutMs}ms`);
      break;
    }
    await sleep(500);
  }
  if (last) {
    try {
      last.recent_jobs = await readRecentMemoryJobs(seqEnv, cfg, { limit: 10 });
    } catch {
      /* best effort */
    }
  }
  return last;
}

export function stopMemoryDaemon(seqEnv, cfg) {
  if (!seqEnv?.memoryHome) return;
  try {
    runMemoryCli(cfg, ['daemon', 'stop'], seqEnv.env, 30000);
  } catch {
    /* best effort */
  }
}

/** Same helper for tests / smoke: run a memory CLI command. */
export function memoryCli(cfg, args, env, timeoutMs) {
  return runMemoryCli(cfg, args, env, timeoutMs);
}