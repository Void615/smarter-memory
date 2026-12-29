import * as path from 'node:path';
import type { AppConfig } from './config';
import {
  antigravityInstallStatus,
  installAntigravity,
  uninstallAntigravity,
} from './adapters/antigravity';
import {
  claudeInstallStatus,
  installClaude,
  uninstallClaude,
} from './adapters/claude';
import {
  CODEX_HOOK_EVENTS as HOOK_EVENTS,
  codexInstallStatus,
  entryIsOurs,
  hookBridgePath,
  installCodex,
  mcpBridgePath,
  readSkillSource,
  removeManagedBlock,
  skillSourcePath,
  skillTargetPath,
  uninstallCodex,
  type CodexInstallResult,
  type CodexInstallStatus,
  type CodexUninstallResult,
} from './adapters/codex';
import { resolveTargets } from './adapters/index';
import {
  BLOCK_END,
  BLOCK_START,
  BUNDLED_SKILL_NAMES,
  PRIMARY_SKILL_NAME,
  SKILL_MARKER,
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
  type SkillManifestRecord,
  type SkillStatus,
  type UninstallSkillResult,
} from './adapters/types';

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
  readSkillSource,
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

export function install(cfg: AppConfig, opts: InstallOptions = {}): InstallResult {
  const targets = resolveTargets(opts.target, cfg, opts);
  const wantCodex = targets.includes('codex');
  const wantAgy = targets.includes('antigravity');
  const wantClaude = targets.includes('claude');

  const codexRes: CodexInstallResult = wantCodex
    ? installCodex(cfg, opts)
    : {
        codexHome: path.resolve(opts.codexHome || cfg.codexHome),
        hooksPath: '',
        configPath: '',
        manifestPath: cfg.manifestPath,
        hooksAdded: [],
        hooksExisted: false,
        configBlockAdded: false,
        configExisted: false,
        dryRun: !!opts.dryRun,
        skillPath: null,
        skillInstalled: false,
        skillExisted: false,
        skills: [],
        agentsMdPath: null,
        agentsMdUpdated: false,
      };

  const agyRes = wantAgy ? installAntigravity(cfg, opts) : undefined;
  const claudeRes = wantClaude ? installClaude(cfg, opts) : undefined;
  return {
    ...codexRes,
    targets,
    ...(agyRes ? { antigravity: agyRes } : {}),
    ...(claudeRes ? { claude: claudeRes } : {}),
  };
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
