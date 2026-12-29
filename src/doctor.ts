import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { antigravityAdapter, antigravityInstallStatus } from './adapters/antigravity';
import { claudeAdapter, claudeInstallStatus } from './adapters/claude';
import { codexAdapter } from './adapters/codex';
import { resolveTargets, type InstallTarget } from './adapters/index';
import { resolveCodexProvider } from './codex-config';
import { AppConfig } from './config';
import { isDaemonAlive } from './daemon/client';
import { formatIssues, legacyMemoryConfigPath, loadMemoryConfig, memoryConfigPath } from './memory-config';
import { checkProvider, selectProvider } from './llm';
import { ensureDir } from './util';

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL';

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  group?: 'runtime' | 'codex' | 'claude' | 'install' | 'daemon' | 'llm';
}

export interface DoctorOptions {
  codexHome?: string;
  geminiHome?: string;
  claudeHome?: string;
  target?: InstallTarget;
  /** Include the live daemon probe (needs async socket ping). Default true. */
  probeDaemon?: boolean;
}

/** Collect environment & harness checks shared by `smarter-memory doctor` and the TUI onboarding. */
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

  try {
    ensureDir(cfg.home);
    fs.accessSync(cfg.home, fs.constants.W_OK);
    checks.push({ name: 'data_home', group: 'runtime', status: 'PASS', detail: `global home ${cfg.home} writable` });
  } catch (e: any) {
    checks.push({ name: 'data_home', group: 'runtime', status: 'FAIL', detail: String(e?.message ?? e) });
  }

  try {
    const cfgFile = memoryConfigPath(cfg.projectRoot);
    const legacyFile = legacyMemoryConfigPath(cfg.projectRoot);
    const exists = fs.existsSync(cfgFile);
    const legacyExists = fs.existsSync(legacyFile);
    const loaded = loadMemoryConfig(cfg.projectRoot);
    if (!loaded.ok) {
      checks.push({
        name: 'memory_config',
        group: 'runtime',
        status: 'FAIL',
        detail: `${cfgFile} is invalid — generation blocked until fixed (${formatIssues(loaded.issues)})`,
      });
    } else if (legacyExists) {
      checks.push({
        name: 'memory_config',
        group: 'runtime',
        status: 'WARN',
        detail: `legacy ${legacyFile} is ignored — remove it after migrating to ${cfgFile}`,
      });
    } else if (exists) {
      const warnings = loaded.issues.filter((i) => i.level === 'warning');
      checks.push({
        name: 'memory_config',
        group: 'runtime',
        status: warnings.length > 0 ? 'WARN' : 'PASS',
        detail:
          `${loaded.config.pages.length} pages from ${cfgFile}: ${loaded.config.pages.map((p) => p.id).join(', ')}` +
          (warnings.length > 0 ? ` — ${formatIssues(warnings)}` : ''),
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

  const targets = resolveTargets(opts.target, cfg, {
    codexHome: opts.codexHome,
    geminiHome: opts.geminiHome,
    claudeHome: opts.claudeHome,
  });
  const includeCodex = targets.includes('codex');
  const includeAgy =
    targets.includes('antigravity') ||
    Boolean(opts.geminiHome) ||
    antigravityInstallStatus(cfg, opts.geminiHome).installed;
  const includeClaude =
    targets.includes('claude') ||
    Boolean(opts.claudeHome) ||
    claudeInstallStatus(cfg, opts.claudeHome).installed;

  if (includeCodex) {
    checks.push(...codexAdapter.collectDoctorChecks(cfg, opts));
  }
  if (includeAgy) {
    checks.push(...antigravityAdapter.collectDoctorChecks(cfg, opts));
  }
  if (includeClaude) {
    checks.push(...claudeAdapter.collectDoctorChecks(cfg, opts));
  }

  if (opts.probeDaemon !== false) {
    const alive = await isDaemonAlive(cfg, 300);
    checks.push({
      name: 'daemon',
      group: 'daemon',
      status: alive ? 'PASS' : 'WARN',
      detail: alive ? `running (socket ${cfg.socketPath})` : 'not running (starts lazily on demand)',
    });
  }

  const codexHome = path.resolve(opts.codexHome || cfg.codexHome);
  const provider = resolveCodexProvider(codexHome, process.env);
  const legacyDetail =
    cfg.llmMode === 'mock'
      ? 'mock runner (deterministic offline)'
      : cfg.llmMode === 'claude'
        ? `claude -p (${cfg.claudeBin})`
        : cfg.llmMode === 'agy'
          ? `agy -p (${cfg.agyBin})`
          : cfg.llmMode === 'auto'
            ? `auto (codex → agy → claude; codex=${cfg.codexBin}, agy=${cfg.agyBin}, claude=${cfg.claudeBin})`
            : `codex exec (${cfg.codexBin}) → ${provider.providerId}${provider.model ? ` / ${provider.model}` : ''}`;
  try {
    const selection = selectProvider(cfg);
    if (selection.source === 'settings' && selection.provider) {
      const checkCfg = opts.codexHome ? { ...cfg, codexHome } : cfg;
      const res = await checkProvider(selection.provider, checkCfg);
      checks.push({
        name: 'llm_provider',
        group: 'llm',
        status: res.ok ? 'PASS' : 'FAIL',
        detail: `settings: ${res.detail}`,
      });
    } else if (selection.source === 'mock') {
      checks.push({
        name: 'llm_provider',
        group: 'llm',
        status: 'PASS',
        detail: 'mock runner (deterministic offline)',
      });
    } else {
      checks.push({
        name: 'llm_provider',
        group: 'llm',
        status: 'PASS',
        detail: legacyDetail,
      });
    }
  } catch (err: any) {
    checks.push({
      name: 'llm_provider',
      group: 'llm',
      status: 'FAIL',
      detail: `invalid user settings: ${String(err?.message ?? err).slice(0, 300)}`,
    });
  }
  return checks;
}
