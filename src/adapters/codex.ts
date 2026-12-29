import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeCodexProvider, resolveCodexProvider } from '../codex-config';
import type { AppConfig } from '../config';
import type { DoctorCheck } from '../doctor';
import { CodexRunner } from '../llm/codex-runner';
import type { LLMRunner } from '../llm/runner';
import { execCliSync, formatHookCommand, isWindows, normalizePathKey, resolveCodexBin } from '../platform';
import { readSessionMeta } from '../project-resolver';
import {
  AGENTS_BLOCK_START,
  removeAgentsManagedBlock,
  withAgentsManagedBlock,
} from '../recall-instructions';
import { parseCodexTranscript, type TranscriptEvents } from '../session-reader';
import type { HookEvent, HookPayload, ResolvedProject, ResolvedSession } from '../types';
import { atomicWriteFileSync, canonicalPath, ensureDir, isPathWithin, nowMs, readJsonSafe, sha256 } from '../util';
import { VERSION } from '../version';
import {
  BLOCK_END,
  BLOCK_START,
  BUNDLED_SKILL_NAMES,
  PRIMARY_SKILL_NAME,
  SKILL_MARKER,
  type HarnessAdapter,
  type HarnessInstallOptions,
  type HarnessInstallPlan,
  type HarnessSessionRef,
  type HostModule,
  type InstallManifest,
  type ManualStep,
  type PlannedChange,
  type InstallSkillResult,
  type ParsedHookInput,
  type SkillFileManifestRecord,
  type SkillFileUninstallResult,
  type SkillManifestRecord,
  type SkillStatus,
  type UninstallSkillResult,
  resolveModuleFlags,
  moduleState,
  moduleSkipDetail,
} from './types';

export const CODEX_HOOK_EVENTS = ['SessionStart'] as const;

export interface CodexInstallResult {
  codexHome: string;
  hooksPath: string;
  configPath: string;
  manifestPath: string;
  hooksAdded: string[];
  hooksExisted: boolean;
  configBlockAdded: boolean;
  configExisted: boolean;
  dryRun: boolean;
  skillPath: string | null;
  skillInstalled: boolean;
  skillExisted: boolean;
  skills: InstallSkillResult[];
  agentsMdPath: string | null;
  agentsMdUpdated: boolean;
  preview?: {
    hooksJson: unknown;
    configToml: string;
    skillPath?: string | null;
    skillContent?: string | null;
    skills?: Array<{ name: string; path: string; content: string; files?: string[] }>;
    agentsMd?: string | null;
  };
}

export interface CodexUninstallResult {
  codexHome: string;
  hooksRemoved: number;
  hooksFileDeleted: boolean;
  configBlockRemoved: boolean;
  configFileDeleted: boolean;
  skillPath: string | null;
  skillRemoved: boolean;
  skillRestored: boolean;
  skills: UninstallSkillResult[];
  agentsMdPath: string | null;
  agentsMdRemoved: boolean;
  agentsMdFileDeleted: boolean;
  manifestRemoved: boolean;
}

export interface CodexInstallStatus {
  codexHome: string;
  hooksInstalled: boolean;
  mcpConfigured: boolean;
  hookEvents: string[];
  manifestPresent: boolean;
  skillInstalled: boolean;
  skillPath: string;
  skills: SkillStatus[];
  agentsMdInstalled: boolean;
  agentsMdPath: string;
}

export function hookBridgePath(): string {
  return path.resolve(__dirname, '..', 'shell', 'hook.js');
}

export function mcpBridgePath(): string {
  return path.resolve(__dirname, '..', 'shell', 'mcp.js');
}

/** Bundled Codex Agent Skill source directory shipped in the npm package under skills/<name>/. */
export function skillSourceDir(name: string = PRIMARY_SKILL_NAME): string {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'skills', name), // dist/adapters/codex.js
    path.resolve(__dirname, '..', '..', '..', 'skills', name), // dist-test/src/adapters/codex.js
    path.resolve(process.cwd(), 'skills', name),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

/** Bundled Codex Agent Skill source file under skills/<name>/<relPath>. */
export function skillSourcePath(name: string = PRIMARY_SKILL_NAME, relPath: string = 'SKILL.md'): string {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'skills', name, relPath), // dist/adapters/codex.js
    path.resolve(__dirname, '..', '..', '..', 'skills', name, relPath), // dist-test/src/adapters/codex.js
    path.resolve(process.cwd(), 'skills', name, relPath),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

export function readSkillSource(name: string = PRIMARY_SKILL_NAME): string | null {
  const p = skillSourcePath(name);
  try {
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  } catch {
    return null;
  }
}

function listSkillBundleRelativePaths(dir: string, base = dir, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listSkillBundleRelativePaths(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

export interface SkillBundleFile {
  relPath: string;
  content: string;
}

/** All files of a bundled Skill (SKILL.md plus references/**), sorted by relative path. */
export function readSkillBundle(name: string = PRIMARY_SKILL_NAME): SkillBundleFile[] {
  const dir = skillSourceDir(name);
  if (!fs.existsSync(dir)) return [];
  const out: SkillBundleFile[] = [];
  for (const relPath of listSkillBundleRelativePaths(dir)) {
    try {
      out.push({ relPath, content: fs.readFileSync(path.join(dir, relPath), 'utf8') });
    } catch {
      /* skip unreadable file */
    }
  }
  return out;
}

export function skillBundleRelPaths(name: string = PRIMARY_SKILL_NAME): string[] {
  const rels = readSkillBundle(name).map((f) => f.relPath);
  return rels.length > 0 ? rels : ['SKILL.md'];
}

/** User-level Codex skill directory: $HOME/.agents/skills/<name>/ (override with SMARTER_MEMORY_AGENTS_HOME). */
export function skillTargetDir(cfg: AppConfig, opts: HarnessInstallOptions = {}, name: string = PRIMARY_SKILL_NAME): string {
  void opts;
  return path.join(cfg.skillsDir, name);
}

/** User-level Codex skill entry file: $HOME/.agents/skills/<name>/SKILL.md (or another bundle file). */
export function skillTargetPath(
  cfg: AppConfig,
  opts: HarnessInstallOptions = {},
  name: string = PRIMARY_SKILL_NAME,
  relPath: string = 'SKILL.md',
): string {
  return path.join(skillTargetDir(cfg, opts, name), relPath);
}

export function hasCodexManifest(manifest: InstallManifest | null): boolean {
  return Boolean(manifest && manifest.codexHome && manifest.hooksPath && manifest.configPath);
}

/** Manifest skill records, falling back to the legacy single-skill fields written by v0.2.0. */
function manifestSkillRecords(manifest: InstallManifest | null): SkillManifestRecord[] {
  if (!manifest) return [];
  if (Array.isArray(manifest.skills)) return manifest.skills;
  if (manifest.skillPath) {
    return [
      {
        name: PRIMARY_SKILL_NAME,
        path: manifest.skillPath,
        existed: !!manifest.skillExisted,
        beforeContent: manifest.skillBeforeContent ?? null,
        installedHash: manifest.skillInstalledHash ?? '',
      },
    ];
  }
  return [];
}

/** Per-file records for a skill, synthesizing the legacy SKILL.md-only entry when needed. */
function skillFileRecords(rec: SkillManifestRecord): SkillFileManifestRecord[] {
  if (Array.isArray(rec.files) && rec.files.length > 0) return rec.files;
  if (!rec.path) return [];
  return [
    {
      relPath: 'SKILL.md',
      path: rec.path,
      existed: !!rec.existed,
      beforeContent: rec.beforeContent ?? null,
      installedHash: rec.installedHash ?? '',
    },
  ];
}

/** A tracked file is managed only while its content still matches the installed hash (or legacy marker). */
function skillFileIsManaged(rec: SkillFileManifestRecord, current: string): boolean {
  if (rec.installedHash) return sha256(current) === rec.installedHash;
  return current.includes(SKILL_MARKER);
}

/** Ancestor directories from a skill file up to and including the shared skills root. */
function skillDirChain(filePath: string, skillsDir: string): string[] {
  const out: string[] = [];
  const stop = path.resolve(skillsDir);
  const stopKey = normalizePathKey(stop);
  let cur = path.resolve(path.dirname(filePath));
  for (let i = 0; i < 8; i++) {
    if (!isPathWithin(cur, stop)) break;
    out.push(cur);
    if (normalizePathKey(cur) === stopKey) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

function removeEmptySkillDirs(filePath: string, skillsDir: string): void {
  for (const dir of skillDirChain(filePath, skillsDir)) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      else break;
    } catch {
      break;
    }
  }
}

function planRemoveManagedSkillFile(
  rec: SkillFileManifestRecord,
  changes: PlannedChange[],
  pruneDirs: string[],
  skillsDir: string,
): void {
  if (!rec.path || !fs.existsSync(rec.path)) return;
  let current = '';
  try {
    current = fs.readFileSync(rec.path, 'utf8');
  } catch {
    return;
  }
  if (!skillFileIsManaged(rec, current)) return; // preserve user-modified or independently installed files
  if (rec.existed && typeof rec.beforeContent === 'string') {
    if (rec.beforeContent !== current) {
      changes.push({ path: rec.path, action: 'update', harness: 'codex', module: 'skill', content: rec.beforeContent });
    }
  } else {
    changes.push({ path: rec.path, action: 'delete', harness: 'codex', module: 'skill' });
    pruneDirs.push(...skillDirChain(rec.path, skillsDir));
  }
}

function buildHookEntry(nodeBin: string, hookJs: string, event: string): Record<string, unknown> {
  return {
    matcher: '.*',
    hooks: [
      {
        type: 'command',
        command: formatHookCommand(nodeBin, hookJs, [event]),
        timeout: 10,
        statusMessage: 'smarter-memory',
      },
    ],
  };
}

export function entryIsOurs(entry: unknown, hookJs?: string): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const hooks = (entry as any).hooks;
  const norm = (s: string) => {
    const slashed = s.replace(/\\/g, '/');
    return isWindows ? slashed.toLowerCase() : slashed;
  };
  const targetHookJs = hookJs ? norm(hookJs) : undefined;
  if (Array.isArray(hooks)) {
    for (const h of hooks) {
      if (!h || typeof h !== 'object') continue;
      if ((h as any).statusMessage === 'smarter-memory') return true;
      const cmd = (h as any).command;
      if (typeof cmd === 'string') {
        const normCmd = norm(cmd);
        if (targetHookJs && normCmd.includes(targetHookJs)) return true;
        if (normCmd.includes('smarter-memory') && normCmd.includes('shell/hook.js')) return true;
      }
    }
  }
  return false;
}

export function removeManagedBlock(text: string): { text: string; removed: boolean } {
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END);
  if (start < 0 || end < 0 || end < start) return { text, removed: false };
  const before = text.slice(0, start);
  const after = text.slice(end + BLOCK_END.length);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const merged = (before + after).replace(/(?:\r?\n){3,}/g, eol + eol).trimEnd();
  return { text: merged, removed: true };
}

function buildConfigBlock(nodeBin: string, mcpJs: string): string {
  return [
    BLOCK_START,
    '[mcp_servers.smarter-memory]',
    `command = ${JSON.stringify(nodeBin)}`,
    `args = [${JSON.stringify(mcpJs)}]`,
    BLOCK_END,
  ].join('\n');
}

function hooksHasAnyEntries(data: any): boolean {
  if (!data || typeof data !== 'object' || !data.hooks || typeof data.hooks !== 'object') return false;
  for (const key of Object.keys(data.hooks)) {
    const arr = data.hooks[key];
    if (Array.isArray(arr) && arr.length > 0) return true;
  }
  return false;
}

function resolveCodexHome(cfg: AppConfig, opts: HarnessInstallOptions): string {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  return path.resolve(opts.codexHome || (hasCodexManifest(manifest) ? manifest!.codexHome : '') || cfg.codexHome);
}

function normalizeHookEvent(raw: string): 'SessionStart' | null {
  const s = raw.replace(/[_\-.\s]/g, '').toLowerCase();
  return s === 'sessionstart' ? 'SessionStart' : null;
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function listJsonlFiles(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 5) return out;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listJsonlFiles(full, depth + 1, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

export interface CodexManifestRecord {
  codexHome: string;
  hooksPath: string;
  configPath: string;
  hookJs: string;
  mcpJs: string;
  hooksExisted: boolean;
  hookEventsBefore: string[];
  configExisted: boolean;
  configBeforeHash: string | null;
  skills: SkillManifestRecord[];
  skillPath: string | null;
  skillExisted: boolean;
  skillBeforeContent: string | null;
  skillInstalledHash: string | null;
  agentsMdPath: string | null;
  agentsMdExisted?: boolean;
}

export type CodexInstallPlan = HarnessInstallPlan<CodexInstallResult, CodexManifestRecord>;

function wasCodexModuleActive(
  sameHome: boolean,
  prevManifest: InstallManifest | null,
  module: HostModule,
): boolean {
  if (!sameHome || !prevManifest) return false;
  const mods = prevManifest.modules?.codex;
  if (!mods) return true; // legacy manifest installed all file modules
  return mods[module] !== false;
}

export function planCodexInstall(
  cfg: AppConfig,
  opts: HarnessInstallOptions = {},
  prevManifest: InstallManifest | null = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null),
): CodexInstallPlan {
  const modules = resolveModuleFlags(opts.modules);
  const wantHook = modules.hook;
  const wantMcp = modules.mcp;
  const wantGuidance = modules.guidance && !opts.noAgentsMd;
  const wantSkill = modules.skill;

  const codexHome = resolveCodexHome(cfg, opts);
  const hooksPath = path.join(codexHome, 'hooks.json');
  const configPath = path.join(codexHome, 'config.toml');
  const agentsMdPath = path.join(codexHome, 'AGENTS.md');
  const nodeBin = process.execPath;
  const hookJs = hookBridgePath();
  const mcpJs = mcpBridgePath();

  const changes: PlannedChange[] = [];
  const pruneDirs: string[] = [];
  const manualSteps: ManualStep[] = [];

  const hooksExistedNow = fs.existsSync(hooksPath);
  const configExistedNow = fs.existsSync(configPath);
  const agentsMdExistedNow = fs.existsSync(agentsMdPath);

  const sameHome =
    hasCodexManifest(prevManifest) &&
    normalizePathKey(prevManifest!.codexHome) === normalizePathKey(codexHome);
  const prev = sameHome ? prevManifest! : null;
  const hookWasActive = wasCodexModuleActive(sameHome, prevManifest, 'hook');
  const mcpWasActive = wasCodexModuleActive(sameHome, prevManifest, 'mcp');
  const guidanceWasActive = wasCodexModuleActive(sameHome, prevManifest, 'guidance');
  const skillWasActive = wasCodexModuleActive(sameHome, prevManifest, 'skill');

  // --- hooks.json (hook module) -------------------------------------------
  const hooksCurrentRaw = hooksExistedNow ? fs.readFileSync(hooksPath, 'utf8') : null;
  let hooksParsed: any = null;
  let hooksParseError: string | null = null;
  if (hooksExistedNow) {
    try {
      const parsed = JSON.parse(hooksCurrentRaw!);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        hooksParseError = `hooks.json must be a JSON object: ${hooksPath}`;
      } else {
        hooksParsed = parsed;
      }
    } catch {
      hooksParseError = `hooks.json is not valid JSON: ${hooksPath}`;
    }
  }
  if (wantHook && hooksParseError) throw new Error(hooksParseError);

  const currentHookEventsBefore = (): string[] =>
    hooksParsed && hooksParsed.hooks && typeof hooksParsed.hooks === 'object' && !Array.isArray(hooksParsed.hooks)
      ? Object.keys(hooksParsed.hooks)
      : [];
  const provHookEventsBefore =
    hookWasActive && prev ? [...prev.hookEventsBefore] : currentHookEventsBefore();
  const provHooksExisted = hookWasActive && prev ? prev.hooksExisted : hooksExistedNow;

  const hooksAdded: string[] = [];
  let hooksDataOut: any =
    hooksParsed && typeof hooksParsed === 'object' && !Array.isArray(hooksParsed)
      ? JSON.parse(JSON.stringify(hooksParsed))
      : { description: 'Smarter Memory managed hooks', hooks: {} };
  if (wantHook) {
    if (!hooksDataOut.hooks || typeof hooksDataOut.hooks !== 'object' || Array.isArray(hooksDataOut.hooks)) {
      hooksDataOut.hooks = {};
    }
    // Remove legacy Smarter Memory entries (e.g. old Stop hooks) before writing current events.
    for (const existingEv of Object.keys(hooksDataOut.hooks)) {
      if ((CODEX_HOOK_EVENTS as readonly string[]).includes(existingEv)) continue;
      const arr = hooksDataOut.hooks[existingEv];
      if (!Array.isArray(arr)) continue;
      const kept = arr.filter((e: unknown) => !entryIsOurs(e, hookJs));
      if (kept.length !== arr.length) {
        if (kept.length > 0) hooksDataOut.hooks[existingEv] = kept;
        else delete hooksDataOut.hooks[existingEv];
      }
    }
    for (const ev of CODEX_HOOK_EVENTS) {
      const existing: unknown[] = Array.isArray(hooksDataOut.hooks[ev]) ? hooksDataOut.hooks[ev] : [];
      const others = existing.filter((e) => !entryIsOurs(e, hookJs));
      others.push(buildHookEntry(nodeBin, hookJs, ev));
      hooksDataOut.hooks[ev] = others;
      hooksAdded.push(ev);
    }
    const nextRaw = JSON.stringify(hooksDataOut, null, 2) + '\n';
    if (hooksCurrentRaw !== nextRaw) {
      changes.push({
        path: hooksPath,
        action: hooksExistedNow ? 'update' : 'create',
        harness: 'codex',
        module: 'hook',
        content: nextRaw,
      });
    }
  } else if (hooksParsed && hooksParsed.hooks && typeof hooksParsed.hooks === 'object' && !Array.isArray(hooksParsed.hooks)) {
    const data = JSON.parse(JSON.stringify(hooksParsed));
    let removed = 0;
    for (const ev of Object.keys(data.hooks)) {
      const arr = data.hooks[ev];
      if (!Array.isArray(arr)) continue;
      const kept = arr.filter((e: unknown) => !entryIsOurs(e, hookJs));
      removed += arr.length - kept.length;
      data.hooks[ev] = kept;
    }
    if (removed > 0) {
      for (const ev of Object.keys(data.hooks)) {
        if (
          !provHookEventsBefore.includes(ev) &&
          Array.isArray(data.hooks[ev]) &&
          data.hooks[ev].length === 0
        ) {
          delete data.hooks[ev];
        }
      }
      if (provHooksExisted === false && !hooksHasAnyEntries(data)) {
        changes.push({ path: hooksPath, action: 'delete', harness: 'codex', module: 'hook' });
      } else {
        const nextRaw = JSON.stringify(data, null, 2) + '\n';
        if (hooksCurrentRaw !== nextRaw) {
          changes.push({ path: hooksPath, action: 'update', harness: 'codex', module: 'hook', content: nextRaw });
        }
      }
    }
  }

  // --- config.toml (mcp module) -------------------------------------------
  const configCurrentRaw = configExistedNow ? fs.readFileSync(configPath, 'utf8') : null;
  const provConfigExisted = mcpWasActive && prev ? prev.configExisted : configExistedNow;
  const provConfigBeforeHash =
    mcpWasActive && prev ? prev.configBeforeHash : configExistedNow ? sha256(configCurrentRaw!) : null;
  let nextConfigToml: string | null = null;
  if (wantMcp) {
    const stripped = removeManagedBlock(configCurrentRaw ?? '').text.trimEnd();
    const block = buildConfigBlock(nodeBin, mcpJs);
    nextConfigToml = stripped.length > 0 ? `${stripped}\n\n${block}\n` : `${block}\n`;
    if (configCurrentRaw !== nextConfigToml) {
      changes.push({
        path: configPath,
        action: configExistedNow ? 'update' : 'create',
        harness: 'codex',
        module: 'mcp',
        content: nextConfigToml,
      });
    }
  } else if (configCurrentRaw !== null) {
    const { text: stripped, removed } = removeManagedBlock(configCurrentRaw);
    if (removed) {
      if (provConfigExisted === false && stripped.trim().length === 0) {
        changes.push({ path: configPath, action: 'delete', harness: 'codex', module: 'mcp' });
      } else {
        const next = stripped.length > 0 ? `${stripped}\n` : '';
        if (next !== configCurrentRaw) {
          changes.push({ path: configPath, action: 'update', harness: 'codex', module: 'mcp', content: next });
        }
      }
    }
  }

  // --- AGENTS.md (guidance module) ---------------------------------------
  const agentsCurrentRaw = agentsMdExistedNow ? fs.readFileSync(agentsMdPath, 'utf8') : null;
  const provAgentsMdExisted =
    guidanceWasActive && prev && prev.agentsMdExisted !== undefined ? prev.agentsMdExisted : agentsMdExistedNow;
  let nextAgentsMd: string | null = null;
  if (wantGuidance) {
    nextAgentsMd = withAgentsManagedBlock(agentsCurrentRaw ?? '');
    if (agentsCurrentRaw !== nextAgentsMd) {
      changes.push({
        path: agentsMdPath,
        action: agentsMdExistedNow ? 'update' : 'create',
        harness: 'codex',
        module: 'guidance',
        content: nextAgentsMd,
      });
    }
  } else if (agentsCurrentRaw !== null) {
    const { text: stripped, removed } = removeAgentsManagedBlock(agentsCurrentRaw);
    if (removed) {
      if (provAgentsMdExisted === false && stripped.trim().length === 0) {
        changes.push({ path: agentsMdPath, action: 'delete', harness: 'codex', module: 'guidance' });
      } else {
        const next = stripped.length > 0 ? `${stripped}\n` : '';
        if (next !== agentsCurrentRaw) {
          changes.push({ path: agentsMdPath, action: 'update', harness: 'codex', module: 'guidance', content: next });
        }
      }
    }
  }

  // --- bundled skill bundle (skill module) -------------------------------
  const prevSkillRecords = skillWasActive && sameHome ? manifestSkillRecords(prevManifest) : [];
  const desiredSkillNames = new Set<string>(BUNDLED_SKILL_NAMES);
  const skillRecords: SkillManifestRecord[] = [];
  const skillResults: InstallSkillResult[] = [];
  const skillWrites: Array<{ name: string; path: string; content: string; files: string[] }> = [];

  if (wantSkill) {
    for (const name of BUNDLED_SKILL_NAMES) {
      const bundle = readSkillBundle(name);
      if (!bundle.length) continue;
      const skillDir = skillTargetDir(cfg, opts, name);
      const entryRel = bundle.some((f) => f.relPath === 'SKILL.md') ? 'SKILL.md' : bundle[0].relPath;
      const skillPath = path.join(skillDir, entryRel);
      const entryContent = bundle.find((f) => f.relPath === entryRel)!.content;
      const prevRec = prevSkillRecords.find(
        (r) => r.name === name && r.path && normalizePathKey(path.dirname(r.path)) === normalizePathKey(skillDir),
      );
      const prevFiles = prevRec ? skillFileRecords(prevRec) : [];
      const legacyFile = !prevRec || !Array.isArray(prevRec.files) || prevRec.files.length === 0;
      const fileRecords: SkillFileManifestRecord[] = [];
      const installedPaths: string[] = [];
      for (const file of bundle) {
        const target = path.join(skillDir, file.relPath);
        const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
        const prevFile = prevFiles.find(
          (f) => f.relPath === file.relPath || normalizePathKey(f.path) === normalizePathKey(target),
        );
        let existed = false;
        let beforeContent: string | null = null;
        if (prevFile) {
          existed = !!prevFile.existed;
          beforeContent = prevFile.beforeContent ?? null;
          if (existing !== null && !prevFile.existed) {
            const modified = Boolean(prevFile.installedHash) && sha256(existing) !== prevFile.installedHash;
            const unmanagedLegacyEntry = legacyFile && file.relPath === entryRel && !existing.includes(SKILL_MARKER);
            if (modified || unmanagedLegacyEntry) {
              existed = true;
              beforeContent = existing;
            }
          }
        } else if (existing !== null) {
          // Pre-existing/independent file is backed up and restored later.
          existed = true;
          beforeContent = existing;
        }
        if (existing !== file.content) {
          changes.push({
            path: target,
            action: existing === null ? 'create' : 'update',
            harness: 'codex',
            module: 'skill',
            content: file.content,
          });
        }
        fileRecords.push({
          relPath: file.relPath,
          path: target,
          existed,
          beforeContent,
          installedHash: sha256(file.content),
        });
        installedPaths.push(target);
      }
      for (const prevFile of prevFiles) {
        if (bundle.some((f) => f.relPath === prevFile.relPath)) continue;
        planRemoveManagedSkillFile(prevFile, changes, pruneDirs, cfg.skillsDir);
      }
      const entryFile = fileRecords.find((f) => f.relPath === entryRel) ?? fileRecords[0];
      skillRecords.push({
        name,
        path: skillPath,
        existed: entryFile?.existed ?? false,
        beforeContent: entryFile?.beforeContent ?? null,
        installedHash: entryFile?.installedHash ?? sha256(entryContent),
        files: fileRecords,
      });
      skillResults.push({
        name,
        path: skillPath,
        installed: true,
        existed: entryFile?.existed ?? false,
        files: installedPaths,
      });
      skillWrites.push({ name, path: skillPath, content: entryContent, files: installedPaths });
    }
    for (const rec of prevSkillRecords) {
      if (desiredSkillNames.has(rec.name)) continue;
      for (const pf of skillFileRecords(rec)) {
        planRemoveManagedSkillFile(pf, changes, pruneDirs, cfg.skillsDir);
      }
    }
  } else {
    for (const rec of prevSkillRecords) {
      for (const pf of skillFileRecords(rec)) {
        planRemoveManagedSkillFile(pf, changes, pruneDirs, cfg.skillsDir);
      }
    }
  }
  const primarySkill = skillRecords.find((r) => r.name === PRIMARY_SKILL_NAME) ?? skillRecords[0] ?? null;

  const codexActive = wantHook || wantMcp || wantGuidance || wantSkill;
  let manifest: CodexManifestRecord | null = null;
  if (codexActive) {
    manifest = {
      codexHome,
      hooksPath,
      configPath,
      hookJs,
      mcpJs,
      hooksExisted: provHooksExisted,
      hookEventsBefore: provHookEventsBefore,
      configExisted: provConfigExisted,
      configBeforeHash: provConfigBeforeHash,
      skills: skillRecords,
      skillPath: primarySkill?.path ?? null,
      skillExisted: primarySkill?.existed ?? false,
      skillBeforeContent: primarySkill?.beforeContent ?? null,
      skillInstalledHash: primarySkill?.installedHash ?? null,
      agentsMdPath: wantGuidance ? agentsMdPath : null,
      ...(wantGuidance ? { agentsMdExisted: provAgentsMdExisted } : {}),
    };
  }

  if (wantHook) {
    manualSteps.push({
      harness: 'codex',
      action: 'trust-hooks',
      instruction: 'Codex requires trusting new hooks once (run `codex`, then `/hooks`).',
    });
  }

  const result: CodexInstallResult = {
    codexHome,
    hooksPath,
    configPath,
    manifestPath: cfg.manifestPath,
    hooksAdded,
    hooksExisted: hooksExistedNow,
    configBlockAdded: wantMcp,
    configExisted: configExistedNow,
    dryRun: !!opts.dryRun,
    skillPath: primarySkill?.path ?? null,
    skillInstalled: wantSkill && skillResults.length > 0,
    skillExisted: primarySkill?.existed ?? false,
    skills: skillResults,
    agentsMdPath: wantGuidance ? agentsMdPath : null,
    agentsMdUpdated: wantGuidance,
  };
  if (opts.dryRun) {
    result.preview = {
      hooksJson: hooksDataOut,
      configToml: wantMcp ? (nextConfigToml ?? '') : (configCurrentRaw ?? ''),
      skillPath: primarySkill?.path ?? null,
      skillContent:
        skillWrites.find((s) => s.name === PRIMARY_SKILL_NAME)?.content ?? skillWrites[0]?.content ?? null,
      skills: skillWrites,
      agentsMd: wantGuidance ? nextAgentsMd : null,
    };
  }
  return { result, changes, manifest, pruneDirs, manualSteps };
}

export function uninstallCodex(cfg: AppConfig, opts: HarnessInstallOptions = {}): CodexUninstallResult {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const codexHome = resolveCodexHome(cfg, opts);
  const hooksPath = path.join(codexHome, 'hooks.json');
  const configPath = path.join(codexHome, 'config.toml');
  const agentsMdPath = manifest?.agentsMdPath || path.join(codexHome, 'AGENTS.md');
  const hookJs = manifest?.hookJs || hookBridgePath();
  // Only recorded managed skills are touched; unmanaged/independent skills are preserved.
  const skillRecords: Array<Pick<SkillManifestRecord, 'name' | 'path' | 'existed' | 'beforeContent' | 'installedHash'>> =
    manifestSkillRecords(manifest);

  const result: CodexUninstallResult = {
    codexHome,
    hooksRemoved: 0,
    hooksFileDeleted: false,
    configBlockRemoved: false,
    configFileDeleted: false,
    skillPath: skillRecords[0]?.path ?? null,
    skillRemoved: false,
    skillRestored: false,
    skills: [],
    agentsMdPath: fs.existsSync(agentsMdPath) || manifest?.agentsMdPath ? agentsMdPath : null,
    agentsMdRemoved: false,
    agentsMdFileDeleted: false,
    manifestRemoved: false,
  };

  if (fs.existsSync(hooksPath)) {
    let data: any = null;
    try {
      data = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    } catch {
      data = null;
    }
    if (data && typeof data === 'object' && data.hooks && typeof data.hooks === 'object') {
      for (const ev of Object.keys(data.hooks)) {
        const arr = data.hooks[ev];
        if (!Array.isArray(arr)) continue;
        const kept = arr.filter((e) => !entryIsOurs(e, hookJs));
        result.hooksRemoved += arr.length - kept.length;
        data.hooks[ev] = kept;
      }
      if (manifest && hasCodexManifest(manifest)) {
        for (const ev of Object.keys(data.hooks)) {
          if (
            !manifest.hookEventsBefore.includes(ev) &&
            Array.isArray(data.hooks[ev]) &&
            data.hooks[ev].length === 0
          ) {
            delete data.hooks[ev];
          }
        }
      }
      if (manifest && hasCodexManifest(manifest) && manifest.hooksExisted === false && !hooksHasAnyEntries(data)) {
        fs.unlinkSync(hooksPath);
        result.hooksFileDeleted = true;
      } else {
        atomicWriteFileSync(hooksPath, JSON.stringify(data, null, 2) + '\n');
      }
    }
  }

  if (fs.existsSync(configPath)) {
    const text = fs.readFileSync(configPath, 'utf8');
    const { text: stripped, removed } = removeManagedBlock(text);
    if (removed) {
      result.configBlockRemoved = true;
      if (manifest && hasCodexManifest(manifest) && manifest.configExisted === false && stripped.trim().length === 0) {
        fs.unlinkSync(configPath);
        result.configFileDeleted = true;
      } else {
        atomicWriteFileSync(configPath, stripped.length > 0 ? `${stripped}\n` : '');
      }
    }
  }

  if (fs.existsSync(agentsMdPath)) {
    const text = fs.readFileSync(agentsMdPath, 'utf8');
    const { text: stripped, removed } = removeAgentsManagedBlock(text);
    if (removed) {
      result.agentsMdRemoved = true;
      if (manifest && manifest.agentsMdExisted === false && stripped.trim().length === 0) {
        fs.unlinkSync(agentsMdPath);
        result.agentsMdFileDeleted = true;
      } else {
        atomicWriteFileSync(agentsMdPath, stripped.length > 0 ? `${stripped}\n` : '');
      }
    }
  }

  for (const rec of skillRecords) {
    const fileResults: SkillFileUninstallResult[] = [];
    const files = skillFileRecords(rec);
    for (const f of files) {
      const fileEntry: SkillFileUninstallResult = {
        relPath: f.relPath,
        path: f.path,
        removed: false,
        restored: false,
        preserved: false,
      };
      if (f.path && fs.existsSync(f.path)) {
        const current = fs.readFileSync(f.path, 'utf8');
        if (skillFileIsManaged(f, current)) {
          if (f.existed && typeof f.beforeContent === 'string') {
            if (f.beforeContent !== current) atomicWriteFileSync(f.path, f.beforeContent);
            fileEntry.restored = true;
          } else {
            fs.unlinkSync(f.path);
            fileEntry.removed = true;
            removeEmptySkillDirs(f.path, cfg.skillsDir);
          }
        } else {
          fileEntry.preserved = true;
        }
      }
      fileResults.push(fileEntry);
    }
    const primaryFile = fileResults.find((f) => f.relPath === 'SKILL.md') ?? fileResults[0];
    const entry: UninstallSkillResult = {
      name: rec.name,
      path: rec.path,
      removed: primaryFile?.removed ?? false,
      restored: primaryFile?.restored ?? false,
      preserved: fileResults.some((f) => f.preserved),
      files: fileResults,
    };
    result.skills.push(entry);
  }
  const primarySkill = result.skills.find((s) => s.name === PRIMARY_SKILL_NAME) ?? result.skills[0] ?? null;
  result.skillPath = primarySkill?.path ?? null;
  result.skillRemoved = primarySkill?.removed ?? false;
  result.skillRestored = primarySkill?.restored ?? false;

  if (fs.existsSync(cfg.manifestPath)) {
    if (manifest?.antigravity || manifest?.claude) {
      const remaining: Partial<InstallManifest> = {
        version: VERSION,
        installedAt: manifest.installedAt,
      };
      if (manifest.antigravity) remaining.antigravity = manifest.antigravity;
      if (manifest.claude) remaining.claude = manifest.claude;
      atomicWriteFileSync(cfg.manifestPath, JSON.stringify(remaining, null, 2) + '\n');
    } else {
      fs.unlinkSync(cfg.manifestPath);
      result.manifestRemoved = true;
    }
  }
  return result;
}

export function codexInstallStatus(cfg: AppConfig, codexHome?: string): CodexInstallStatus {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const home = path.resolve(codexHome || (hasCodexManifest(manifest) ? manifest!.codexHome : '') || cfg.codexHome);
  const hooksPath = path.join(home, 'hooks.json');
  const configPath = path.join(home, 'config.toml');
  const agentsMdPath = path.join(home, 'AGENTS.md');
  const hookJs = manifest?.hookJs || hookBridgePath();
  const events: string[] = [];
  let hooksInstalled = false;
  if (fs.existsSync(hooksPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      for (const ev of Object.keys(data?.hooks ?? {})) {
        const arr = data.hooks[ev];
        if (Array.isArray(arr) && arr.some((e: unknown) => entryIsOurs(e, hookJs))) events.push(ev);
      }
      hooksInstalled = events.length > 0;
    } catch {
      /* ignore */
    }
  }
  let mcpConfigured = false;
  if (fs.existsSync(configPath)) {
    const text = fs.readFileSync(configPath, 'utf8');
    mcpConfigured = text.includes('mcp_servers.smarter-memory');
  }
  let agentsMdInstalled = false;
  if (fs.existsSync(agentsMdPath)) {
    try {
      agentsMdInstalled = fs.readFileSync(agentsMdPath, 'utf8').includes(AGENTS_BLOCK_START);
    } catch {
      /* ignore */
    }
  }
  const records = manifestSkillRecords(manifest);
  const skills: SkillStatus[] = BUNDLED_SKILL_NAMES.map((name) => {
    const rec = records.find((r) => r.name === name);
    const skillDir = rec?.path
      ? path.dirname(path.resolve(rec.path))
      : skillTargetDir(cfg, { codexHome: home }, name);
    const skillPath = path.join(skillDir, 'SKILL.md');
    const missingFiles: string[] = [];
    let entryHasMarker = false;
    for (const relPath of skillBundleRelPaths(name)) {
      const full = path.join(skillDir, relPath);
      if (!fs.existsSync(full)) {
        missingFiles.push(full);
        continue;
      }
      if (relPath === 'SKILL.md') {
        try {
          entryHasMarker = fs.readFileSync(full, 'utf8').includes(SKILL_MARKER);
        } catch {
          entryHasMarker = false;
        }
      }
    }
    return {
      name,
      path: skillPath,
      installed: missingFiles.length === 0 && entryHasMarker,
      ...(missingFiles.length ? { missingFiles } : {}),
    };
  });
  const skillInstalled = skills.every((s) => s.installed);
  const skillPath = (skills.find((s) => s.name === PRIMARY_SKILL_NAME) ?? skills[0]).path;
  return {
    codexHome: home,
    hooksInstalled,
    mcpConfigured,
    hookEvents: events,
    manifestPresent: !!manifest,
    skillInstalled,
    skillPath,
    skills,
    agentsMdInstalled,
    agentsMdPath,
  };
}

export const codexAdapter: HarnessAdapter = {
  id: 'codex',
  displayName: 'Codex',

  isDetected(cfg, opts) {
    const home = path.resolve(opts?.codexHome || cfg.codexHome);
    if (fs.existsSync(home)) return true;
    try {
      return execCliSync(resolveCodexBin(cfg.codexBin), ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
    } catch {
      return false;
    }
  },

  parseHookInput(eventArg, rawInput): ParsedHookInput | null {
    const event = normalizeHookEvent(
      eventArg || String(rawInput.hook_event_name ?? rawInput.hookEventName ?? rawInput.event ?? ''),
    );
    if (!event) return null;
    const payload: HookPayload = {
      event,
      session_id: asNonEmptyString(rawInput.session_id ?? rawInput.sessionId),
      cwd: asNonEmptyString(rawInput.cwd) || process.cwd(),
      transcript_path: asNonEmptyString(rawInput.transcript_path ?? rawInput.transcriptPath),
      received_at: nowMs(),
    };
    return { harness: 'codex', event, payload };
  },

  formatHookOutput(_event: HookEvent): string {
    return '';
  },

  listSessionRefs(cfg: AppConfig): HarnessSessionRef[] {
    const sessionsDir = path.join(cfg.codexHome, 'sessions');
    const refs: HarnessSessionRef[] = [];
    for (const file of listJsonlFiles(sessionsDir)) {
      const meta = readSessionMeta(file);
      if (!meta || !meta.session_id || !meta.cwd || !path.isAbsolute(meta.cwd)) continue;
      let lastActiveMs = 0;
      try {
        lastActiveMs = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      const workspace = canonicalPath(meta.cwd);
      refs.push({ projectId: workspace, workspace, sessionId: meta.session_id, path: file, lastActiveMs });
    }
    return refs;
  },

  listRecentSessions(project: ResolvedProject, limit: number, cfg: AppConfig): ResolvedSession[] {
    const sessionsDir = path.join(cfg.codexHome, 'sessions');
    const files = listJsonlFiles(sessionsDir);
    const root = project.roots[0];
    const found: Array<{ file: string; mtime: number; meta: { session_id: string; cwd?: string } }> = [];
    for (const file of files) {
      const meta = readSessionMeta(file);
      if (!meta) continue;
      if (!meta.cwd || !root || !isPathWithin(meta.cwd, root)) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        /* ignore */
      }
      found.push({ file, mtime, meta });
    }
    found.sort((a, b) => b.mtime - a.mtime);
    return found.slice(0, Math.max(0, limit)).map((f) => ({
      session_id: f.meta.session_id,
      transcript_path: f.file,
      cwd: f.meta.cwd,
      recency: f.mtime,
    }));
  },

  canParseTranscript(_firstRecord: unknown): boolean {
    return true;
  },

  parseTranscript(raw: string, opts): TranscriptEvents {
    return parseCodexTranscript(raw, opts);
  },

  collectDoctorChecks(cfg, opts): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    const codexBin = resolveCodexBin(cfg.codexBin);
    const ver = execCliSync(codexBin, ['--version'], { encoding: 'utf8', timeout: 8000 });
    const verLine = `${ver.stdout ?? ''}\n${ver.stderr ?? ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('WARNING'))
      .pop();
    checks.push({
      name: 'codex_binary',
      group: 'codex',
      status: ver.status === 0 ? 'PASS' : 'WARN',
      detail:
        ver.status === 0
          ? `${verLine || 'codex found'}${codexBin !== cfg.codexBin ? ` (${codexBin})` : ''}`
          : `codex not runnable (${cfg.codexBin}) — set SMARTER_MEMORY_LLM=agy|mock if not using Codex`,
    });
    const codexHome = path.resolve(opts?.codexHome || cfg.codexHome);
    const provider = resolveCodexProvider(codexHome, process.env);
    if (ver.status === 0) {
      const login = execCliSync(codexBin, ['login', 'status'], { encoding: 'utf8', timeout: 8000 });
      const out = `${login.stdout ?? ''}${login.stderr ?? ''}`;
      const loggedIn = /logged in/i.test(out) && !/not logged in/i.test(out);
      const customProviderReady = !loggedIn && provider.ready && provider.providerId !== 'openai';
      checks.push({
        name: 'codex_login',
        group: 'codex',
        status: loggedIn || customProviderReady ? 'PASS' : 'WARN',
        detail: loggedIn
          ? 'codex is logged in (real codex exec channel available)'
          : customProviderReady
            ? `OpenAI login not required (using configured provider ${provider.providerId})`
            : 'codex not logged in — LLM channel will fail until login or SMARTER_MEMORY_LLM=mock',
      });
    }

    checks.push({
      name: 'codex_provider',
      group: 'codex',
      status: provider.ready || cfg.llmMode === 'mock' ? 'PASS' : 'WARN',
      detail: `${describeCodexProvider(provider)} · config=${provider.configExists ? provider.configPath : 'not found (Codex default)'}`,
    });

    const st = codexInstallStatus(cfg, opts?.codexHome);
    const settings = opts?.settings;
    const hookState = moduleState(settings, 'codex', 'hook');
    checks.push(
      hookState !== 'enabled'
        ? { name: 'hooks', group: 'install', status: 'SKIP', detail: moduleSkipDetail('Codex', 'hook', hookState) }
        : {
            name: 'hooks',
            group: 'install',
            status: st.hooksInstalled ? 'PASS' : 'WARN',
            detail: st.hooksInstalled
              ? `${st.hookEvents.length} events (${st.hookEvents.join(', ')}) in ${st.codexHome}/hooks.json`
              : `not installed in ${st.codexHome}/hooks.json (run \`smarter-memory install\`)`,
          },
    );
    const mcpState = moduleState(settings, 'codex', 'mcp');
    checks.push(
      mcpState !== 'enabled'
        ? { name: 'mcp', group: 'install', status: 'SKIP', detail: moduleSkipDetail('Codex', 'mcp', mcpState) }
        : {
            name: 'mcp',
            group: 'install',
            status: st.mcpConfigured ? 'PASS' : 'WARN',
            detail: st.mcpConfigured
              ? `mcp_servers.smarter-memory configured in ${st.codexHome}/config.toml`
              : 'MCP block not configured',
          },
    );
    const guidanceState = moduleState(settings, 'codex', 'guidance');
    checks.push(
      guidanceState !== 'enabled'
        ? { name: 'agents_md', group: 'install', status: 'SKIP', detail: moduleSkipDetail('Codex', 'guidance', guidanceState) }
        : {
            name: 'agents_md',
            group: 'install',
            status: st.agentsMdInstalled ? 'PASS' : 'WARN',
            detail: st.agentsMdInstalled
              ? `shallow recall block installed in ${st.agentsMdPath}`
              : `not installed in ${st.agentsMdPath} (run \`smarter-memory install\`)`,
          },
    );
    const skillState = moduleState(settings, 'codex', 'skill');
    if (skillState !== 'enabled') {
      checks.push({ name: 'skill', group: 'install', status: 'SKIP', detail: moduleSkipDetail('Codex', 'skill', skillState) });
    } else {
      const missingSkills = st.skills.filter((s) => !s.installed);
      const missingSkillPaths = missingSkills.flatMap((s) =>
        s.missingFiles && s.missingFiles.length ? s.missingFiles : [s.path],
      );
      checks.push({
        name: 'skill',
        group: 'install',
        status: missingSkills.length ? 'WARN' : 'PASS',
        detail: missingSkills.length
          ? `not installed or incomplete: ${missingSkillPaths.join(', ')} (run \`smarter-memory install\`)`
          : `Codex skill installed at ${st.skills.map((s) => s.path).join(', ')}`,
      });
    }
    return checks;
  },

  createRunner(cfg): LLMRunner {
    return new CodexRunner(cfg);
  },
};
