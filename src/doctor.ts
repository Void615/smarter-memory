import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { antigravityAdapter, antigravityInstallStatus } from './adapters/antigravity';
import { claudeAdapter, claudeInstallStatus } from './adapters/claude';
import { codexAdapter, codexInstallStatus } from './adapters/codex';
import { getAdapter, resolveTargets, type InstallTarget } from './adapters/index';
import { resolveModuleFlags, type HarnessId } from './adapters/types';
import type { HarnessModules } from './types';
import { resolveCodexProvider } from './codex-config';
import { AppConfig } from './config';
import { isDaemonAlive } from './daemon/client';
import { planInstall } from './installer';
import { formatIssues, legacyMemoryConfigPath, loadMemoryConfig, memoryConfigPath } from './memory-config';
import { checkProvider, selectProvider } from './llm';
import { loadSettings, type Settings } from './settings';
import type { SetupDraft } from './types';
import type { HostReadiness } from './protocol';

export const HOST_LABELS: Record<HarnessId, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
};

/** `SKIP` marks an intentionally disabled or unselected module (distinct from a missing enabled one). */
export type CheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'SKIP';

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
  /** Override user settings; by default loaded from `<home>/config.yaml`. */
  settings?: Settings | null;
}

/**
 * Per-host setup readiness: installed artifacts for the requested modules, host-required manual
 * steps (hook trust / reload), and whether disabled or unselected modules are intentionally absent.
 * Pure read-only: plans installation without writing and never calls a model.
 */
export function collectHostReadiness(
  cfg: AppConfig,
  settings: Settings | SetupDraft | null,
  opts: DoctorOptions = {},
): HostReadiness[] {
  const harnesses: HarnessId[] = ['codex', 'antigravity', 'claude'];
  let planManual = new Map<HarnessId, HostReadiness['manual_steps']>();
  if (settings) {
    try {
      const plan = planInstall(cfg, settings, []);
      for (const step of plan.manualSteps) {
        const list = planManual.get(step.harness) ?? [];
        list.push(step);
        planManual.set(step.harness, list);
      }
    } catch {
      planManual = new Map();
    }
  }
  const codexStatus = codexInstallStatus(cfg, opts.codexHome);
  const claudeStatus = claudeInstallStatus(cfg, opts.claudeHome, settings?.modules?.claude);
  const agyStatus = antigravityInstallStatus(cfg, opts.geminiHome, settings?.modules?.antigravity);

  return harnesses.map((harness): HostReadiness => {
    const selected = Boolean(settings?.sources?.includes(harness));
    const configured = resolveModuleFlags(settings?.modules?.[harness]);
    const enabled = selected ? configured : { guidance: false, mcp: false, hook: false, dreaming: false, skill: false };
    const missingModules: Array<keyof HarnessModules> = [];
    const missingFiles: string[] = [];
    let anyHostArtifact = false;
    if (harness === 'codex') {
      if (enabled.guidance) {
        anyHostArtifact = true;
        if (!codexStatus.agentsMdInstalled) {
          missingModules.push('guidance');
          missingFiles.push(codexStatus.agentsMdPath);
        }
      }
      if (enabled.mcp) {
        anyHostArtifact = true;
        if (!codexStatus.mcpConfigured) {
          missingModules.push('mcp');
          missingFiles.push(`${codexStatus.codexHome}/config.toml`);
        }
      }
      if (enabled.hook) {
        anyHostArtifact = true;
        if (!codexStatus.hooksInstalled) {
          missingModules.push('hook');
          missingFiles.push(`${codexStatus.codexHome}/hooks.json`);
        }
      }
      if (enabled.skill) {
        anyHostArtifact = true;
        for (const skill of codexStatus.skills) {
          if (!skill.installed) {
            if (!missingModules.includes('skill')) missingModules.push('skill');
            const missing = skill.missingFiles && skill.missingFiles.length ? skill.missingFiles : [skill.path];
            missingFiles.push(...missing);
          }
        }
      }
    } else if (harness === 'claude') {
      const present = new Set(claudeStatus.presentFiles);
      const missing = new Set(claudeStatus.missingFiles);
      if (enabled.guidance) {
        anyHostArtifact = true;
        if (!claudeStatus.claudeMdInstalled) {
          missingModules.push('guidance');
          missingFiles.push(claudeStatus.claudeMdPath);
        }
      }
      if (enabled.mcp) {
        anyHostArtifact = true;
        if (missing.has('.mcp.json') || !present.has('.mcp.json')) {
          missingModules.push('mcp');
          missingFiles.push(`${claudeStatus.pluginDir}/.mcp.json`);
        }
      }
      if (enabled.hook) {
        anyHostArtifact = true;
        if (missing.has('hooks/hooks.json') || !present.has('hooks/hooks.json')) {
          missingModules.push('hook');
          missingFiles.push(`${claudeStatus.pluginDir}/hooks/hooks.json`);
        }
      }
      if (enabled.skill) {
        anyHostArtifact = true;
        for (const rel of claudeStatus.missingFiles) {
          if (!rel.startsWith('skills/')) continue;
          if (!missingModules.includes('skill')) missingModules.push('skill');
          missingFiles.push(`${claudeStatus.pluginDir}/${rel}`);
        }
      }
      if (anyHostArtifact && (missing.has('.claude-plugin/plugin.json') || !present.has('.claude-plugin/plugin.json'))) {
        missingFiles.push(`${claudeStatus.pluginDir}/.claude-plugin/plugin.json`);
      }
    } else {
      const present = new Set(agyStatus.presentFiles);
      const missing = new Set(agyStatus.missingFiles);
      if (enabled.guidance) {
        anyHostArtifact = true;
        if (missing.has('rules/AGENTS.md') || !present.has('rules/AGENTS.md')) {
          missingModules.push('guidance');
          missingFiles.push(`${agyStatus.pluginDir}/rules/AGENTS.md`);
        }
      }
      if (enabled.mcp) {
        anyHostArtifact = true;
        if (missing.has('mcp_config.json') || !present.has('mcp_config.json')) {
          missingModules.push('mcp');
          missingFiles.push(`${agyStatus.pluginDir}/mcp_config.json`);
        }
      }
      if (enabled.hook) {
        anyHostArtifact = true;
        if (missing.has('hooks.json') || !present.has('hooks.json')) {
          missingModules.push('hook');
          missingFiles.push(`${agyStatus.pluginDir}/hooks.json`);
        }
      }
      if (enabled.skill) {
        anyHostArtifact = true;
        for (const rel of agyStatus.missingFiles) {
          if (!rel.startsWith('skills/')) continue;
          if (!missingModules.includes('skill')) missingModules.push('skill');
          missingFiles.push(`${agyStatus.pluginDir}/${rel}`);
        }
      }
      if (anyHostArtifact && (missing.has('plugin.json') || !present.has('plugin.json'))) {
        missingFiles.push(`${agyStatus.pluginDir}/plugin.json`);
      }
    }
    const manualSteps = planManual.get(harness) ?? [];
    let detected = false;
    try {
      detected = getAdapter(harness).isDetected(cfg, {
        codexHome: opts.codexHome,
        geminiHome: opts.geminiHome,
        claudeHome: opts.claudeHome,
      });
    } catch {
      detected = false;
    }
    const installed = selected && missingModules.length === 0 && missingFiles.length === 0;
    return {
      harness,
      label: HOST_LABELS[harness],
      selected,
      detected,
      installed,
      enabled_modules: enabled,
      missing_modules: missingModules,
      missing_files: [...new Set(missingFiles)],
      tool_available: selected && missingModules.length === 0 && missingFiles.length === 0,
      manual_steps: manualSteps,
      trust: manualSteps.some((s) => s.action === 'trust-hooks') ? 'pending' : 'not_required',
    };
  });
}

/** Collect environment & harness checks shared by `smarter-memory doctor` and the setup workflow. */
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
    if (fs.existsSync(cfg.home)) {
      fs.accessSync(cfg.home, fs.constants.W_OK);
      checks.push({ name: 'data_home', group: 'runtime', status: 'PASS', detail: `global home ${cfg.home} writable` });
    } else {
      checks.push({
        name: 'data_home',
        group: 'runtime',
        status: 'PASS',
        detail: `global home ${cfg.home} not created yet`,
      });
    }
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
    if (fs.existsSync(cfg.projectDir)) {
      fs.accessSync(cfg.projectDir, fs.constants.W_OK);
      checks.push({ name: 'memory_dir', group: 'runtime', status: 'PASS', detail: `${cfg.projectDir} writable` });
    } else {
      checks.push({
        name: 'memory_dir',
        group: 'runtime',
        status: 'PASS',
        detail: `no ${cfg.projectDir} yet — created on first generation`,
      });
    }
  } catch (e: any) {
    checks.push({ name: 'memory_dir', group: 'runtime', status: 'FAIL', detail: String(e?.message ?? e) });
  }

  let settings: Settings | null = null;
  if (opts.settings !== undefined) {
    settings = opts.settings;
  } else {
    try {
      settings = loadSettings(cfg.home);
    } catch (e: any) {
      checks.push({
        name: 'settings',
        group: 'install',
        status: 'FAIL',
        detail: `invalid user settings at ${path.join(cfg.home, 'config.yaml')}: ${String(e?.message ?? e)}`,
      });
    }
  }

  const targets = resolveTargets(opts.target, cfg, {
    codexHome: opts.codexHome,
    geminiHome: opts.geminiHome,
    claudeHome: opts.claudeHome,
  });
  const selectedSources = settings?.sources ?? [];
  const adapterOpts = { ...opts, settings };
  const includeCodex = targets.includes('codex') || selectedSources.includes('codex');
  const includeAgy =
    targets.includes('antigravity') ||
    Boolean(opts.geminiHome) ||
    selectedSources.includes('antigravity') ||
    antigravityInstallStatus(cfg, opts.geminiHome).installed;
  const includeClaude =
    targets.includes('claude') ||
    Boolean(opts.claudeHome) ||
    selectedSources.includes('claude') ||
    claudeInstallStatus(cfg, opts.claudeHome).installed;

  if (includeCodex) {
    checks.push(...codexAdapter.collectDoctorChecks(cfg, adapterOpts));
  }
  if (includeAgy) {
    checks.push(...antigravityAdapter.collectDoctorChecks(cfg, adapterOpts));
  }
  if (includeClaude) {
    checks.push(...claudeAdapter.collectDoctorChecks(cfg, adapterOpts));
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
