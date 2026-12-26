import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import { AppConfig } from './config';
import { describeCodexProvider, resolveCodexProvider } from './codex-config';
import { installStatus } from './installer';
import { loadMemoryConfig, memoryConfigPath } from './memory-config';
import { isDaemonAlive } from './daemon/client';
import { ensureDir } from './util';

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL';

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  group?: 'runtime' | 'codex' | 'install' | 'daemon' | 'llm';
}

export interface DoctorOptions {
  codexHome?: string;
  /** Include the live daemon probe (needs async socket ping). Default true. */
  probeDaemon?: boolean;
}

/** Collect the 11+ environment checks shared by `smarter-memory doctor` and the TUI onboarding. */
export async function collectDoctorChecks(cfg: AppConfig, opts: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number(process.versions.node.split('.')[1] ?? 0);
  checks.push({
    name: 'node_version',
    group: 'runtime',
    status: major > 22 || (major === 22 && minor >= 5) ? 'PASS' : 'FAIL',
    detail: `node ${process.versions.node} (need >= 22.5)`,
  });
  try {
    const db = new DatabaseSync(':memory:');
    db.close();
    checks.push({ name: 'node_sqlite', group: 'runtime', status: 'PASS', detail: 'node:sqlite available' });
  } catch (e: any) {
    checks.push({ name: 'node_sqlite', group: 'runtime', status: 'FAIL', detail: String(e?.message ?? e) });
  }

  const ver = spawnSync(cfg.codexBin, ['--version'], { encoding: 'utf8', timeout: 8000 });
  const verLine = `${ver.stdout ?? ''}\n${ver.stderr ?? ''}`
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('WARNING'))
    .pop();
  checks.push({
    name: 'codex_binary',
    group: 'codex',
    status: ver.status === 0 ? 'PASS' : 'WARN',
    detail:
      ver.status === 0
        ? verLine || 'codex found'
        : `codex not runnable (${cfg.codexBin}) — set SMARTER_MEMORY_LLM=mock for offline use`,
  });
  if (ver.status === 0) {
    const login = spawnSync(cfg.codexBin, ['login', 'status'], { encoding: 'utf8', timeout: 8000 });
    const out = `${login.stdout ?? ''}${login.stderr ?? ''}`;
    const loggedIn = /logged in/i.test(out) && !/not logged in/i.test(out);
    checks.push({
      name: 'codex_login',
      group: 'codex',
      status: loggedIn ? 'PASS' : 'WARN',
      detail: loggedIn
        ? 'codex is logged in (real codex exec channel available)'
        : 'codex not logged in — LLM channel will fail until login or SMARTER_MEMORY_LLM=mock',
    });
  }

  const provider = resolveCodexProvider(cfg.codexHome, process.env);
  checks.push({
    name: 'codex_provider',
    group: 'codex',
    status: provider.ready || cfg.llmMode === 'mock' ? 'PASS' : 'WARN',
    detail: `${describeCodexProvider(provider)} · config=${provider.configExists ? provider.configPath : 'not found (Codex default)'}`,
  });

  try {
    ensureDir(cfg.home);
    fs.accessSync(cfg.home, fs.constants.W_OK);
    checks.push({ name: 'data_home', group: 'runtime', status: 'PASS', detail: `global home ${cfg.home} writable` });
  } catch (e: any) {
    checks.push({ name: 'data_home', group: 'runtime', status: 'FAIL', detail: String(e?.message ?? e) });
  }
  // Project-scoped checks: config.json (page preset) + .smarter-memory/ directory.
  try {
    const cfgFile = memoryConfigPath(cfg.projectRoot);
    const exists = fs.existsSync(cfgFile);
    const loaded = loadMemoryConfig(cfg.projectRoot);
    if (loaded.source === 'invalid_fallback') {
      checks.push({
        name: 'memory_config',
        group: 'runtime',
        status: 'FAIL',
        detail: `${cfgFile} is invalid — falling back to built-in ${loaded.config.pages.length}-page preset (${loaded.error ?? ''})`,
      });
    } else if (exists) {
      checks.push({
        name: 'memory_config',
        group: 'runtime',
        status: 'PASS',
        detail: `${loaded.config.pages.length} pages from ${cfgFile}: ${loaded.config.pages.map((p) => p.id).join(', ')}`,
      });
    } else {
      checks.push({
        name: 'memory_config',
        group: 'runtime',
        status: 'PASS',
        detail: `no ${cfgFile} yet — built-in ${loaded.config.pages.length}-page preset will be written on first generation`,
      });
    }
  } catch (e: any) {
    checks.push({ name: 'memory_config', group: 'runtime', status: 'FAIL', detail: String(e?.message ?? e) });
  }
  try {
    ensureDir(cfg.projectDir);
    fs.accessSync(cfg.projectDir, fs.constants.W_OK);
    checks.push({ name: 'memory_dir', group: 'runtime', status: 'PASS', detail: `${cfg.projectDir} writable` });
  } catch (e: any) {
    checks.push({ name: 'memory_dir', group: 'runtime', status: 'FAIL', detail: String(e?.message ?? e) });
  }

  const st = installStatus(cfg, opts.codexHome);
  checks.push({
    name: 'hooks',
    group: 'install',
    status: st.hooksInstalled ? 'PASS' : 'WARN',
    detail: st.hooksInstalled
      ? `${st.hookEvents.length} events (${st.hookEvents.join(', ')}) in ${st.codexHome}/hooks.json`
      : `not installed in ${st.codexHome}/hooks.json (run \`smarter-memory install\`)`,
  });
  checks.push({
    name: 'mcp',
    group: 'install',
    status: st.mcpConfigured ? 'PASS' : 'WARN',
    detail: st.mcpConfigured
      ? `mcp_servers.smarter-memory configured in ${st.codexHome}/config.toml`
      : 'MCP block not configured',
  });
  const missingSkills = st.skills.filter((s) => !s.installed);
  checks.push({
    name: 'skill',
    group: 'install',
    status: missingSkills.length ? 'WARN' : 'PASS',
    detail: missingSkills.length
      ? `not installed: ${missingSkills.map((s) => s.path).join(', ')} (run \`smarter-memory install\`)`
      : `Codex skills installed at ${st.skills.map((s) => s.path).join(', ')}`,
  });
  const alive = opts.probeDaemon === false ? await isDaemonAlive(cfg, 300) : await isDaemonAlive(cfg, 300);
  checks.push({
    name: 'daemon',
    group: 'daemon',
    status: alive ? 'PASS' : 'WARN',
    detail: alive ? `running (socket ${cfg.socketPath})` : 'not running (starts lazily on demand)',
  });
  checks.push({
    name: 'llm_mode',
    group: 'llm',
    status: 'PASS',
    detail:
      cfg.llmMode === 'mock'
        ? 'mock runner (deterministic offline)'
        : `codex exec (${cfg.codexBin}) → ${provider.providerId}${provider.model ? ` / ${provider.model}` : ''}`,
  });
  return checks;
}
