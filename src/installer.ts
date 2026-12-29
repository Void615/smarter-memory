import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppConfig } from './config';
import {
  antigravityInstallStatus,
  planAntigravityInstall,
  uninstallAntigravity,
  type AntigravityInstallPlan,
} from './adapters/antigravity';
import {
  claudeInstallStatus,
  planClaudeInstall,
  uninstallClaude,
  type ClaudeInstallPlan,
} from './adapters/claude';
import {
  CODEX_HOOK_EVENTS as HOOK_EVENTS,
  codexInstallStatus,
  entryIsOurs,
  hookBridgePath,
  mcpBridgePath,
  planCodexInstall,
  readSkillBundle,
  readSkillSource,
  removeManagedBlock,
  skillBundleRelPaths,
  skillSourceDir,
  skillSourcePath,
  skillTargetDir,
  skillTargetPath,
  uninstallCodex,
  type CodexInstallPlan,
  type CodexInstallResult,
  type CodexInstallStatus,
  type CodexManifestRecord,
  type CodexUninstallResult,
} from './adapters/codex';
import { resolveTargets } from './adapters/index';
import {
  BLOCK_END,
  BLOCK_START,
  BUNDLED_SKILL_NAMES,
  PRIMARY_SKILL_NAME,
  SKILL_MARKER,
  resolveModuleFlags,
  type AntigravityInstallResult,
  type AntigravityInstallStatus,
  type AntigravityUninstallResult,
  type ClaudeInstallResult,
  type ClaudeInstallStatus,
  type ClaudeUninstallResult,
  type HarnessId,
  type HarnessInstallOptions,
  type InstallManifest,
  type InstallSkillResult,
  type ManualStep,
  type PlannedChange,
  type SkillManifestRecord,
  type SkillStatus,
  type UninstallSkillResult,
} from './adapters/types';
import { planGitIgnore, type GitIgnorePlanEntry } from './git-ignore';
import type { HarnessModules, Settings, SetupDraft } from './types';
import { atomicWriteFileSync, ensureDir, nowMs, readJsonSafe } from './util';
import { VERSION } from './version';

export {
  HOOK_EVENTS,
  BLOCK_START,
  BLOCK_END,
  SKILL_MARKER,
  BUNDLED_SKILL_NAMES,
  PRIMARY_SKILL_NAME,
  hookBridgePath,
  mcpBridgePath,
  skillSourcePath,
  skillSourceDir,
  skillBundleRelPaths,
  readSkillBundle,
  readSkillSource,
  skillTargetDir,
  skillTargetPath,
  entryIsOurs,
  removeManagedBlock,
};

export type {
  InstallManifest,
  SkillManifestRecord,
  InstallSkillResult,
  UninstallSkillResult,
  SkillStatus,
  AntigravityInstallResult,
  AntigravityUninstallResult,
  AntigravityInstallStatus,
  ClaudeInstallResult,
  ClaudeUninstallResult,
  ClaudeInstallStatus,
  HarnessModules,
  ManualStep,
  PlannedChange,
  GitIgnorePlanEntry,
};

export type InstallOptions = HarnessInstallOptions;

export interface InstallResult extends CodexInstallResult {
  targets: HarnessId[];
  antigravity?: AntigravityInstallResult;
  claude?: ClaudeInstallResult;
}

export interface UninstallResult extends CodexUninstallResult {
  targets: HarnessId[];
  antigravity?: AntigravityUninstallResult;
  claude?: ClaudeUninstallResult;
}

export interface CombinedInstallStatus extends CodexInstallStatus {
  antigravity: AntigravityInstallStatus;
  claude: ClaudeInstallStatus;
}

/**
 * Install plan consumed by `applyInstall`. Planning is pure (no writes) and JSON-serializable:
 * `changes` lists every file mutation (including the manifest); `paths` is their path list.
 */
export interface InstallPlan {
  targets: HarnessId[];
  modules: Record<HarnessId, HarnessModules>;
  paths: string[];
  changes: PlannedChange[];
  manualSteps: ManualStep[];
  ignore: GitIgnorePlanEntry[];
  pruneDirs: string[];
  /** Internal manifest update applied after user-visible changes (not part of `paths`). */
  manifestChange: PlannedChange | null;
  manifestPath: string;
  roots: string[];
  homes: { codexHome: string; geminiHome: string; claudeHome: string };
  /** Result metadata returned (with dryRun=false) by `applyInstall`. */
  result: InstallResult;
}

interface BuildPlanOptions {
  targets: HarnessId[];
  modules: Record<HarnessId, HarnessModules>;
  roots: string[];
  ignoreGit: boolean;
  dryRun: boolean;
  noAgentsMd?: boolean;
  homes?: { codexHome?: string; geminiHome?: string; claudeHome?: string };
}

function normalizeSettingsModules(settings: Pick<SetupDraft, 'modules'>): Record<HarnessId, HarnessModules> {
  const raw = settings.modules;
  return {
    codex: resolveModuleFlags(raw?.codex),
    antigravity: resolveModuleFlags(raw?.antigravity),
    claude: resolveModuleFlags(raw?.claude),
  };
}

function codexRecordFromManifest(manifest: InstallManifest | null): CodexManifestRecord | null {
  if (!manifest || !manifest.codexHome || !manifest.hooksPath || !manifest.configPath) return null;
  return {
    codexHome: manifest.codexHome,
    hooksPath: manifest.hooksPath,
    configPath: manifest.configPath,
    hookJs: manifest.hookJs ?? '',
    mcpJs: manifest.mcpJs ?? '',
    hooksExisted: !!manifest.hooksExisted,
    hookEventsBefore: Array.isArray(manifest.hookEventsBefore) ? [...manifest.hookEventsBefore] : [],
    configExisted: !!manifest.configExisted,
    configBeforeHash: manifest.configBeforeHash ?? null,
    skills: Array.isArray(manifest.skills)
      ? manifest.skills
      : manifest.skillPath
        ? [
            {
              name: PRIMARY_SKILL_NAME,
              path: manifest.skillPath,
              existed: !!manifest.skillExisted,
              beforeContent: manifest.skillBeforeContent ?? null,
              installedHash: manifest.skillInstalledHash ?? '',
            },
          ]
        : [],
    skillPath: manifest.skillPath ?? null,
    skillExisted: !!manifest.skillExisted,
    skillBeforeContent: manifest.skillBeforeContent ?? null,
    skillInstalledHash: manifest.skillInstalledHash ?? null,
    agentsMdPath: manifest.agentsMdPath ?? null,
    ...(manifest.agentsMdExisted !== undefined ? { agentsMdExisted: manifest.agentsMdExisted } : {}),
  };
}

function buildManifest(
  prev: InstallManifest | null,
  targets: Set<HarnessId>,
  codex: CodexManifestRecord | null,
  antigravity: InstallManifest['antigravity'] | null,
  claude: InstallManifest['claude'] | null,
  modules: Record<HarnessId, HarnessModules>,
  codexChanged: boolean,
): InstallManifest | null {
  if (!codex && !antigravity && !claude) return null;

  const installedAt = !prev || (targets.has('codex') && codexChanged) ? nowMs() : prev.installedAt ?? nowMs();
  const moduleMap: Partial<Record<HarnessId, HarnessModules>> = {};
  const prevModules = prev?.modules ?? {};
  for (const harness of ['codex', 'antigravity', 'claude'] as const) {
    const record = harness === 'codex' ? codex : harness === 'antigravity' ? antigravity : claude;
    if (record && targets.has(harness)) {
      moduleMap[harness] = resolveModuleFlags(modules[harness]);
    } else if (record && prevModules[harness]) {
      moduleMap[harness] = prevModules[harness];
    }
  }

  const out: any = { version: VERSION, installedAt };
  if (codex) {
    out.codexHome = codex.codexHome;
    out.hooksPath = codex.hooksPath;
    out.configPath = codex.configPath;
    out.hookJs = codex.hookJs;
    out.mcpJs = codex.mcpJs;
    out.hooksExisted = codex.hooksExisted;
    out.hookEventsBefore = codex.hookEventsBefore;
    out.configExisted = codex.configExisted;
    out.configBeforeHash = codex.configBeforeHash;
    out.skills = codex.skills;
    out.skillPath = codex.skillPath;
    out.skillExisted = codex.skillExisted;
    out.skillBeforeContent = codex.skillBeforeContent;
    out.skillInstalledHash = codex.skillInstalledHash;
    out.agentsMdPath = codex.agentsMdPath;
    if (codex.agentsMdExisted !== undefined) out.agentsMdExisted = codex.agentsMdExisted;
  }
  if (antigravity) out.antigravity = antigravity;
  if (claude) out.claude = claude;
  if (Object.keys(moduleMap).length > 0) {
    out.modules = {
      ...(moduleMap.codex ? { codex: moduleMap.codex } : {}),
      ...(moduleMap.antigravity ? { antigravity: moduleMap.antigravity } : {}),
      ...(moduleMap.claude ? { claude: moduleMap.claude } : {}),
    };
  }
  return out as InstallManifest;
}

function placeholderCodexResult(cfg: AppConfig, home: string, dryRun: boolean): CodexInstallResult {
  return {
    codexHome: home,
    hooksPath: '',
    configPath: '',
    manifestPath: cfg.manifestPath,
    hooksAdded: [],
    hooksExisted: false,
    configBlockAdded: false,
    configExisted: false,
    dryRun,
    skillPath: null,
    skillInstalled: false,
    skillExisted: false,
    skills: [],
    agentsMdPath: null,
    agentsMdUpdated: false,
  };
}

function buildInstallPlan(cfg: AppConfig, opts: BuildPlanOptions): InstallPlan {
  const targets = [...new Set(opts.targets)];
  const targetSet = new Set(targets);
  const prevManifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const changes: PlannedChange[] = [];
  const pruneDirs: string[] = [];
  const manualSteps: ManualStep[] = [];

  let codexPlan: CodexInstallPlan | undefined;
  let agyPlan: AntigravityInstallPlan | undefined;
  let claudePlan: ClaudeInstallPlan | undefined;

  if (targetSet.has('codex')) {
    codexPlan = planCodexInstall(
      cfg,
      {
        codexHome: opts.homes?.codexHome,
        modules: opts.modules.codex,
        dryRun: opts.dryRun,
        noAgentsMd: opts.noAgentsMd,
      },
      prevManifest,
    );
    changes.push(...codexPlan.changes);
    pruneDirs.push(...codexPlan.pruneDirs);
    manualSteps.push(...codexPlan.manualSteps);
  }
  if (targetSet.has('antigravity')) {
    agyPlan = planAntigravityInstall(
      cfg,
      {
        geminiHome: opts.homes?.geminiHome,
        modules: opts.modules.antigravity,
        dryRun: opts.dryRun,
      },
      prevManifest,
    );
    changes.push(...agyPlan.changes);
    pruneDirs.push(...agyPlan.pruneDirs);
    manualSteps.push(...agyPlan.manualSteps);
  }
  if (targetSet.has('claude')) {
    claudePlan = planClaudeInstall(
      cfg,
      {
        claudeHome: opts.homes?.claudeHome,
        modules: opts.modules.claude,
        dryRun: opts.dryRun,
        noAgentsMd: opts.noAgentsMd,
      },
      prevManifest,
    );
    changes.push(...claudePlan.changes);
    pruneDirs.push(...claudePlan.pruneDirs);
    manualSteps.push(...claudePlan.manualSteps);
  }

  const ignore = planGitIgnore(opts.roots, opts.ignoreGit);
  for (const entry of ignore) {
    if ((entry.action === 'create' || entry.action === 'update') && entry.content !== undefined) {
      changes.push({
        path: entry.path,
        action: entry.action,
        module: 'git-ignore',
        content: entry.content,
      });
    }
  }

  const codexRecord = targetSet.has('codex')
    ? codexPlan!.manifest
    : codexRecordFromManifest(prevManifest);
  const agyRecord = targetSet.has('antigravity')
    ? agyPlan!.manifest
    : prevManifest?.antigravity ?? null;
  const claudeRecord = targetSet.has('claude')
    ? claudePlan!.manifest
    : prevManifest?.claude ?? null;
  const merged = buildManifest(
    prevManifest,
    targetSet,
    codexRecord,
    agyRecord,
    claudeRecord,
    opts.modules,
    codexPlan ? codexPlan.changes.length > 0 : false,
  );
  let manifestChange: PlannedChange | null = null;
  if (merged === null) {
    if (fs.existsSync(cfg.manifestPath)) {
      manifestChange = { path: cfg.manifestPath, action: 'delete', module: 'manifest' };
    }
  } else {
    const content = JSON.stringify(merged, null, 2) + '\n';
    const existed = fs.existsSync(cfg.manifestPath);
    const current = existed ? fs.readFileSync(cfg.manifestPath, 'utf8') : null;
    if (current !== content) {
      manifestChange = {
        path: cfg.manifestPath,
        action: existed ? 'update' : 'create',
        module: 'manifest',
        content,
      };
    }
  }

  const codexHome =
    codexPlan?.result.codexHome ??
    (opts.homes?.codexHome ? path.resolve(opts.homes.codexHome) : prevManifest?.codexHome || cfg.codexHome);
  const geminiHome =
    agyPlan?.result.geminiHome ??
    (opts.homes?.geminiHome
      ? path.resolve(opts.homes.geminiHome)
      : prevManifest?.antigravity?.geminiHome || cfg.geminiHome);
  const claudeHome =
    claudePlan?.result.claudeHome ??
    (opts.homes?.claudeHome
      ? path.resolve(opts.homes.claudeHome)
      : prevManifest?.claude?.claudeHome || cfg.claudeHome);

  const codexResult = codexPlan?.result ?? placeholderCodexResult(cfg, codexHome, opts.dryRun);
  const result: InstallResult = {
    ...codexResult,
    targets,
    ...(agyPlan ? { antigravity: agyPlan.result } : {}),
    ...(claudePlan ? { claude: claudePlan.result } : {}),
  };

  return {
    targets,
    modules: {
      codex: resolveModuleFlags(opts.modules.codex),
      antigravity: resolveModuleFlags(opts.modules.antigravity),
      claude: resolveModuleFlags(opts.modules.claude),
    },
    paths: changes.map((c) => c.path),
    changes,
    manualSteps,
    ignore,
    pruneDirs,
    manifestChange,
    manifestPath: cfg.manifestPath,
    roots: [...opts.roots],
    homes: { codexHome, geminiHome, claudeHome },
    result,
  };
}

function removeEmptyDir(dir: string): void {
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
    }
  } catch {
    /* ignore non-empty / permission errors */
  }
}

function pruneEmptyUpTo(startDir: string, stopAtDir: string): void {
  const stopKey = path.resolve(stopAtDir);
  let cur = path.resolve(startDir);
  for (;;) {
    if (cur === stopKey) break;
    const parent = path.dirname(cur);
    const rel = path.relative(stopKey, cur);
    if (rel.startsWith('..') || path.isAbsolute(rel)) break;
    removeEmptyDir(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/** Apply exactly the planned changes (plus empty-dir pruning) and return the install result. */
export function applyInstall(plan: InstallPlan): InstallResult {
  const allChanges: PlannedChange[] = plan.manifestChange
    ? [...plan.changes, plan.manifestChange]
    : [...plan.changes];
  for (const change of allChanges) {
    if (change.action === 'delete') {
      if (fs.existsSync(change.path)) fs.unlinkSync(change.path);
      if (change.pruneTo) pruneEmptyUpTo(path.dirname(change.path), change.pruneTo);
    } else {
      ensureDir(path.dirname(change.path));
      atomicWriteFileSync(change.path, change.content);
    }
  }
  const dirs = [...new Set(plan.pruneDirs ?? [])].sort(
    (a, b) => path.resolve(b).split(path.sep).length - path.resolve(a).split(path.sep).length,
  );
  for (const dir of dirs) removeEmptyDir(dir);
  return { ...plan.result, dryRun: false };
}

/**
 * Plan per-host module installation and Git ignore changes from user settings without writing.
 * Only harnesses selected in `settings.sources` are targeted; closed modules generate no host
 * writes and previously managed artifacts are removed/preserved per module ownership.
 */
export function planInstall(
  cfg: AppConfig,
  settings: Settings | SetupDraft,
  roots: string[],
): InstallPlan {
  const modules = normalizeSettingsModules(settings);
  const validHarnesses: HarnessId[] = ['codex', 'antigravity', 'claude'];
  const targets = [...new Set((settings.sources ?? []).filter((s): s is HarnessId => validHarnesses.includes(s)))];
  return buildInstallPlan(cfg, {
    targets,
    modules,
    roots: roots ?? [],
    ignoreGit: settings.ignoreGit !== false,
    dryRun: false,
    noAgentsMd: false,
  });
}

export function install(cfg: AppConfig, opts: InstallOptions = {}): InstallResult {
  const targets = resolveTargets(opts.target, cfg, opts);
  const all = resolveModuleFlags();
  const modules: Record<HarnessId, HarnessModules> = {
    codex: resolveModuleFlags({ ...all, guidance: opts.noAgentsMd ? false : all.guidance }),
    antigravity: all,
    claude: resolveModuleFlags({ ...all, guidance: opts.noAgentsMd ? false : all.guidance }),
  };
  const plan = buildInstallPlan(cfg, {
    targets,
    modules,
    roots: [],
    ignoreGit: false,
    dryRun: !!opts.dryRun,
    noAgentsMd: !!opts.noAgentsMd,
    homes: { codexHome: opts.codexHome, geminiHome: opts.geminiHome, claudeHome: opts.claudeHome },
  });
  if (opts.dryRun) return plan.result;
  return applyInstall(plan);
}

export function uninstall(cfg: AppConfig, opts: InstallOptions = {}): UninstallResult {
  const targets = resolveTargets(opts.target, cfg, opts);
  const wantCodex = targets.includes('codex');
  const wantAgy = targets.includes('antigravity');
  const wantClaude = targets.includes('claude');

  const codexRes: CodexUninstallResult = wantCodex
    ? uninstallCodex(cfg, opts)
    : {
        codexHome: path.resolve(opts.codexHome || cfg.codexHome),
        hooksRemoved: 0,
        hooksFileDeleted: false,
        configBlockRemoved: false,
        configFileDeleted: false,
        skillPath: null,
        skillRemoved: false,
        skillRestored: false,
        skills: [],
        agentsMdPath: null,
        agentsMdRemoved: false,
        agentsMdFileDeleted: false,
        manifestRemoved: false,
      };

  const agyRes = wantAgy ? uninstallAntigravity(cfg, opts) : undefined;
  const claudeRes = wantClaude ? uninstallClaude(cfg, opts) : undefined;
  return {
    ...codexRes,
    targets,
    ...(agyRes ? { antigravity: agyRes } : {}),
    ...(claudeRes ? { claude: claudeRes } : {}),
  };
}

export function installStatus(
  cfg: AppConfig,
  codexHome?: string,
  geminiHome?: string,
  claudeHome?: string,
): CombinedInstallStatus {
  const codex = codexInstallStatus(cfg, codexHome);
  const antigravity = antigravityInstallStatus(cfg, geminiHome);
  const claude = claudeInstallStatus(cfg, claudeHome);
  return {
    ...codex,
    antigravity,
    claude,
  };
}
