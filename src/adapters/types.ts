import type { AppConfig } from '../config';
import type { DoctorCheck } from '../doctor';
import type { LLMRunner } from '../llm/runner';
import type { ReadTranscriptOptions, TranscriptEvents } from '../session-reader';
import type {
  HarnessModules,
  HookEvent,
  HookPayload,
  ResolvedProject,
  ResolvedSession,
  Settings,
} from '../types';

export type HarnessId = 'codex' | 'antigravity' | 'claude';
export type InstallTarget = HarnessId | 'all' | 'auto';

export const BUNDLED_SKILL_NAMES = ['smarter-memory'] as const;
export const PRIMARY_SKILL_NAME = 'smarter-memory';
export const SKILL_MARKER = 'smarter-memory-managed-skill';
export const BLOCK_START = '# >>> smarter-memory (managed) >>>';
export const BLOCK_END = '# <<< smarter-memory (managed) <<<';

export interface SkillFileManifestRecord {
  /** Path relative to the skill directory (SKILL.md or references/<name>.md). */
  relPath: string;
  path: string;
  existed: boolean;
  beforeContent: string | null;
  installedHash: string;
}

export interface SkillManifestRecord {
  name: string;
  /** SKILL.md path (mirrors the SKILL.md file record for legacy consumers). */
  path: string;
  existed: boolean;
  beforeContent: string | null;
  installedHash: string;
  /** Per-file ownership records for the installed Skill bundle. */
  files?: SkillFileManifestRecord[];
}

export interface InstallSkillResult {
  name: string;
  path: string;
  installed: boolean;
  existed: boolean;
  files?: string[];
}

export interface SkillFileUninstallResult {
  relPath: string;
  path: string;
  removed: boolean;
  restored: boolean;
  preserved: boolean;
}

export interface UninstallSkillResult {
  name: string;
  path: string;
  removed: boolean;
  restored: boolean;
  preserved: boolean;
  files?: SkillFileUninstallResult[];
}

export interface SkillStatus {
  name: string;
  path: string;
  installed: boolean;
  missingFiles?: string[];
}

export interface AntigravityManifestFile {
  relPath: string;
  hash: string;
}

export interface AntigravityManifestRecord {
  geminiHome: string;
  pluginDir: string;
  files: AntigravityManifestFile[];
  installedAt: number;
}

export interface ClaudeManifestFile {
  relPath: string;
  hash: string;
}

export interface ClaudeManifestRecord {
  claudeHome: string;
  pluginDir: string;
  files: ClaudeManifestFile[];
  claudeMdPath: string | null;
  claudeMdExisted: boolean | null;
  installedAt: number;
}

export interface InstallManifest {
  version: string;
  codexHome: string;
  hooksPath: string;
  configPath: string;
  hookJs: string;
  mcpJs: string;
  hooksExisted: boolean;
  hookEventsBefore: string[];
  configExisted: boolean;
  configBeforeHash: string | null;
  installedAt: number;
  /** Per-skill records (v0.2.1+). Legacy single-skill fields below mirror the primary skill. */
  skills?: SkillManifestRecord[];
  skillPath?: string | null;
  skillExisted?: boolean;
  skillBeforeContent?: string | null;
  skillInstalledHash?: string | null;
  /** Shallow global AGENTS.md managed block provenance. */
  agentsMdPath?: string | null;
  agentsMdExisted?: boolean;
  /** Antigravity native plugin installation record. */
  antigravity?: AntigravityManifestRecord;
  /** Claude Code skills-directory plugin installation record. */
  claude?: ClaudeManifestRecord;
  /** Applied module choices per installed harness (used for snapshot provenance on reconfigure). */
  modules?: Partial<Record<HarnessId, HarnessModules>>;
}

/** Host-facing module keys (see Settings.modules); `dreaming` has no host files. */
export type HostModule = keyof HarnessModules;
export const HOST_MODULE_KEYS: readonly HostModule[] = ['guidance', 'mcp', 'hook', 'dreaming', 'skill'];

export interface HarnessInstallOptions {
  codexHome?: string;
  geminiHome?: string;
  claudeHome?: string;
  dryRun?: boolean;
  noAgentsMd?: boolean;
  target?: InstallTarget;
  /** Module authorization for this harness; omitted means all modules enabled (legacy install). */
  modules?: Partial<HarnessModules>;
}

/** A single planned file mutation; `applyInstall` writes exactly these changes. */
export type PlannedChange =
  | {
      path: string;
      action: 'create' | 'update';
      content: string;
      harness?: HarnessId;
      module?: HostModule | 'core' | 'git-ignore' | 'manifest';
    }
  | {
      path: string;
      action: 'delete';
      harness?: HarnessId;
      module?: HostModule | 'core' | 'git-ignore' | 'manifest';
      /** Remove empty parent directories up to but excluding this directory. */
      pruneTo?: string;
    };

export interface ManualStep {
  harness: HarnessId;
  action: 'trust-hooks' | 'reload';
  instruction: string;
}

export interface HarnessInstallPlan<TResult, TManifestRecord> {
  result: TResult;
  changes: PlannedChange[];
  /** Updated manifest record for this harness; null removes the record (nothing managed). */
  manifest: TManifestRecord | null;
  /** Empty directories to remove after deletes when they are empty. */
  pruneDirs: string[];
  manualSteps: ManualStep[];
}

/** Resolve partial module flags with all modules enabled by default. */
export function resolveModuleFlags(modules?: Partial<HarnessModules>): HarnessModules {
  return {
    guidance: modules?.guidance !== false,
    mcp: modules?.mcp !== false,
    hook: modules?.hook !== false,
    dreaming: modules?.dreaming !== false,
    skill: modules?.skill !== false,
  };
}

export type ModuleState = 'enabled' | 'disabled' | 'unselected';

/** Whether a host module is authorized under user settings; no settings keeps legacy all-enabled behavior. */
export function moduleState(
  settings: Settings | null | undefined,
  harness: HarnessId,
  module: keyof HarnessModules,
): ModuleState {
  if (!settings) return 'enabled';
  if (!settings.sources.includes(harness)) return 'unselected';
  const mods = settings.modules ? settings.modules[harness] : undefined;
  if (mods && mods[module] === false) return 'disabled';
  return 'enabled';
}

export function moduleSkipDetail(harnessLabel: string, module: keyof HarnessModules, state: ModuleState): string {
  if (state === 'unselected') {
    return `${harnessLabel} is not selected in user settings (${module} intentionally not installed)`;
  }
  return `${module} disabled in user settings (intentional)`;
}

export interface AntigravityInstallResult {
  geminiHome: string;
  pluginDir: string;
  filesWritten: string[];
  dryRun: boolean;
  preview?: Record<string, string>;
}

export interface AntigravityUninstallResult {
  geminiHome: string;
  pluginDir: string;
  filesRemoved: string[];
  filesPreserved: string[];
  pluginDirRemoved: boolean;
}

export interface AntigravityInstallStatus {
  geminiHome: string;
  pluginDir: string;
  installed: boolean;
  presentFiles: string[];
  missingFiles: string[];
}

export interface ClaudeInstallResult {
  claudeHome: string;
  pluginDir: string;
  filesWritten: string[];
  claudeMdPath: string | null;
  claudeMdUpdated: boolean;
  dryRun: boolean;
  preview?: {
    files: Record<string, string>;
    claudeMd: string | null;
  };
}

export interface ClaudeUninstallResult {
  claudeHome: string;
  pluginDir: string;
  filesRemoved: string[];
  filesPreserved: string[];
  pluginDirRemoved: boolean;
  claudeMdPath: string | null;
  claudeMdRemoved: boolean;
  claudeMdFileDeleted: boolean;
  manifestRemoved: boolean;
}

export interface ClaudeInstallStatus {
  claudeHome: string;
  pluginDir: string;
  installed: boolean;
  presentFiles: string[];
  missingFiles: string[];
  claudeMdPath: string;
  claudeMdInstalled: boolean;
}

/** Session metadata read from a harness's local index or transcript header (header only, never the full transcript). */
export interface HarnessSessionRef {
  /** Native project identifier when the host exposes one; otherwise the canonical workspace path. */
  projectId: string;
  /** Canonical local workspace path used to resolve where project memory lands. */
  workspace: string;
  sessionId: string;
  /** Transcript path. */
  path: string;
  /** Last activity time in epoch ms from file metadata or the harness index. */
  lastActiveMs: number;
}

export interface ParsedHookInput {
  harness: HarnessId;
  event: HookEvent;
  payload: HookPayload;
  skipEnqueue?: boolean;
  skipReason?: string;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly displayName: string;
  isDetected(cfg: AppConfig, opts?: { codexHome?: string; geminiHome?: string; claudeHome?: string }): boolean;
  parseHookInput(eventArg: string, rawInput: Record<string, unknown>): ParsedHookInput | null;
  formatHookOutput(event: HookEvent): string;
  listRecentSessions(project: ResolvedProject, limit: number, cfg: AppConfig): ResolvedSession[];
  /** Read-only project/session discovery from local index or transcript headers; never creates files or starts daemons. */
  listSessionRefs(cfg: AppConfig): HarnessSessionRef[];
  canParseTranscript(firstRecord: unknown): boolean;
  parseTranscript(raw: string, opts?: ReadTranscriptOptions): TranscriptEvents;
  collectDoctorChecks(cfg: AppConfig, opts?: { codexHome?: string; geminiHome?: string; claudeHome?: string; settings?: Settings | null }): DoctorCheck[];
  createRunner(cfg: AppConfig): LLMRunner;
}
