import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig } from './config';
import { atomicWriteFileSync, ensureDir, nowMs, readJsonSafe, sha256 } from './util';
import { VERSION } from './version';

export const HOOK_EVENTS = ['Stop'] as const;

export const BLOCK_START = '# >>> smarter-memory (managed) >>>';
export const BLOCK_END = '# <<< smarter-memory (managed) <<<';
export const SKILL_MARKER = 'smarter-memory-managed-skill';

/** Bundled Codex Agent Skills: `smarter-memory` (usage) + `smarter-memory-ops` (CLI / config / maintenance). */
export const BUNDLED_SKILL_NAMES = ['smarter-memory', 'smarter-memory-ops'] as const;
export const PRIMARY_SKILL_NAME = 'smarter-memory';

export interface SkillManifestRecord {
  name: string;
  path: string;
  existed: boolean;
  beforeContent: string | null;
  installedHash: string;
}

export interface InstallSkillResult {
  name: string;
  path: string;
  installed: boolean;
  existed: boolean;
}

export interface UninstallSkillResult {
  name: string;
  path: string;
  removed: boolean;
  restored: boolean;
  preserved: boolean;
}

export interface SkillStatus {
  name: string;
  path: string;
  installed: boolean;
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
}

export interface InstallOptions {
  codexHome?: string;
  dryRun?: boolean;
}

export interface InstallResult {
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
  preview?: {
    hooksJson: unknown;
    configToml: string;
    skillPath?: string | null;
    skillContent?: string | null;
    skills?: Array<{ name: string; path: string; content: string }>;
  };
}

export interface UninstallResult {
  codexHome: string;
  hooksRemoved: number;
  hooksFileDeleted: boolean;
  configBlockRemoved: boolean;
  configFileDeleted: boolean;
  skillPath: string | null;
  skillRemoved: boolean;
  skillRestored: boolean;
  skills: UninstallSkillResult[];
  manifestRemoved: boolean;
}

export function hookBridgePath(): string {
  return path.join(__dirname, 'shell', 'hook.js');
}

export function mcpBridgePath(): string {
  return path.join(__dirname, 'shell', 'mcp.js');
}

/** Bundled Codex Agent Skill source file shipped in the npm package under skills/<name>/SKILL.md. */
export function skillSourcePath(name: string = PRIMARY_SKILL_NAME): string {
  const candidates = [
    path.resolve(__dirname, '..', 'skills', name, 'SKILL.md'), // dist/installer.js
    path.resolve(__dirname, '..', '..', 'skills', name, 'SKILL.md'), // dist-test/src/installer.js
    path.resolve(process.cwd(), 'skills', name, 'SKILL.md'),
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

/** User-level Codex skill location: $HOME/.agents/skills/<name>/SKILL.md (override with SMARTER_MEMORY_AGENTS_HOME). */
export function skillTargetPath(cfg: AppConfig, opts: InstallOptions = {}, name: string = PRIMARY_SKILL_NAME): string {
  void opts;
  return path.join(cfg.skillsDir, name, 'SKILL.md');
}

/** Manifest skill records, falling back to the legacy single-skill fields written by v0.2.0. */
function manifestSkillRecords(manifest: InstallManifest | null): SkillManifestRecord[] {
  if (!manifest) return [];
  if (Array.isArray(manifest.skills) && manifest.skills.length) return manifest.skills;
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

function removeSkillDirIfEmpty(skillPath: string): void {
  try {
    const dir = path.dirname(skillPath);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    const parent = path.dirname(dir);
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  } catch {
    /* ignore non-empty / permission errors */
  }
}

function buildHookEntry(nodeBin: string, hookJs: string, event: string): Record<string, unknown> {
  return {
    matcher: '.*',
    hooks: [
      {
        type: 'command',
        command: `"${nodeBin}" "${hookJs}" ${event}`,
        timeout: 10,
        statusMessage: 'smarter-memory',
      },
    ],
  };
}

export function entryIsOurs(entry: unknown, hookJs?: string): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const hooks = (entry as any).hooks;
  if (Array.isArray(hooks)) {
    for (const h of hooks) {
      if (!h || typeof h !== 'object') continue;
      if ((h as any).statusMessage === 'smarter-memory') return true;
      const cmd = (h as any).command;
      if (typeof cmd === 'string') {
        if (hookJs && cmd.includes(hookJs)) return true;
        if (cmd.includes('smarter-memory') && cmd.includes('shell/hook.js')) return true;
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
  const merged = (before + after).replace(/\n{3,}/g, '\n\n').trimEnd();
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

function resolveCodexHome(cfg: AppConfig, opts: InstallOptions): string {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  return path.resolve(opts.codexHome || manifest?.codexHome || cfg.codexHome);
}

/**
 * Idempotent, incremental, reversible install:
 *  - inserts our Stop hook handler into ~/.codex/hooks.json while preserving every user hook
 *  - appends a managed [mcp_servers.smarter-memory] block to ~/.codex/config.toml
 *  - records a manifest so uninstall can restore the exact prior state
 */
export function install(cfg: AppConfig, opts: InstallOptions = {}): InstallResult {
  const codexHome = resolveCodexHome(cfg, opts);
  const hooksPath = path.join(codexHome, 'hooks.json');
  const configPath = path.join(codexHome, 'config.toml');
  const nodeBin = process.execPath;
  const hookJs = hookBridgePath();
  const mcpJs = mcpBridgePath();

  const hooksExisted = fs.existsSync(hooksPath);
  let hooksData: any = { description: 'Smarter Memory managed hooks', hooks: {} };
  if (hooksExisted) {
    const raw = fs.readFileSync(hooksPath, 'utf8');
    try {
      hooksData = JSON.parse(raw);
    } catch {
      throw new Error(`hooks.json is not valid JSON: ${hooksPath}`);
    }
    if (!hooksData || typeof hooksData !== 'object' || Array.isArray(hooksData)) {
      throw new Error(`hooks.json must be a JSON object: ${hooksPath}`);
    }
  }
  if (!hooksData.hooks || typeof hooksData.hooks !== 'object' || Array.isArray(hooksData.hooks)) {
    hooksData.hooks = {};
  }
  const hookEventsBefore = Object.keys(hooksData.hooks);

  const hooksAdded: string[] = [];
  for (const ev of HOOK_EVENTS) {
    const existing: unknown[] = Array.isArray(hooksData.hooks[ev]) ? hooksData.hooks[ev] : [];
    const others = existing.filter((e) => !entryIsOurs(e, hookJs));
    others.push(buildHookEntry(nodeBin, hookJs, ev));
    hooksData.hooks[ev] = others;
    hooksAdded.push(ev);
  }

  const configExisted = fs.existsSync(configPath);
  const configText = configExisted ? fs.readFileSync(configPath, 'utf8') : '';

  // Re-install must keep the *original* pre-install provenance recorded by the first install,
  // otherwise a second `install` would record our own hook keys / config block as "pre-existing"
  // and `uninstall` could no longer restore the exact prior state.
  const prevManifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const sameHome = !!prevManifest && path.resolve(prevManifest.codexHome) === codexHome;
  const provHooksExisted = sameHome ? prevManifest!.hooksExisted : hooksExisted;
  const provHookEventsBefore = sameHome ? prevManifest!.hookEventsBefore : hookEventsBefore;
  const provConfigExisted = sameHome ? prevManifest!.configExisted : configExisted;
  const provConfigBeforeHash = sameHome
    ? prevManifest!.configBeforeHash
    : configExisted
      ? sha256(configText)
      : null;

  const { text: stripped, removed: hadBlock } = removeManagedBlock(configText);
  const block = buildConfigBlock(nodeBin, mcpJs);
  const nextConfig = stripped.length > 0 ? `${stripped}\n\n${block}\n` : `${block}\n`;

  const prevSkillRecords = sameHome ? manifestSkillRecords(prevManifest) : [];
  const skillRecords: SkillManifestRecord[] = [];
  const skillResults: InstallSkillResult[] = [];
  const skillWrites: Array<{ name: string; path: string; content: string }> = [];
  for (const name of BUNDLED_SKILL_NAMES) {
    const skillContent = readSkillSource(name);
    if (!skillContent) continue;
    const skillPath = skillTargetPath(cfg, opts, name);
    const existing = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, 'utf8') : null;
    const prev = prevSkillRecords.find((r) => r.name === name && r.path === skillPath);
    let skillExisted = false;
    let skillBeforeContent: string | null = null;
    if (prev) {
      skillExisted = !!prev.existed;
      skillBeforeContent = prev.beforeContent ?? null;
      if (existing !== null && !existing.includes(SKILL_MARKER) && !prev.existed) {
        // Old manifest had no record for this skill: treat a pre-existing non-managed file as the user's.
        skillExisted = true;
        skillBeforeContent = existing;
      }
    } else if (existing !== null) {
      if (existing.includes(SKILL_MARKER)) {
        // Previously installed managed skill without a manifest record: do not back it up as user content.
        skillExisted = false;
        skillBeforeContent = null;
      } else {
        skillExisted = true;
        skillBeforeContent = existing;
      }
    }
    skillRecords.push({
      name,
      path: skillPath,
      existed: skillExisted,
      beforeContent: skillBeforeContent,
      installedHash: sha256(skillContent),
    });
    skillResults.push({ name, path: skillPath, installed: true, existed: skillExisted });
    skillWrites.push({ name, path: skillPath, content: skillContent });
  }
  const primarySkill = skillRecords.find((r) => r.name === PRIMARY_SKILL_NAME) ?? skillRecords[0] ?? null;

  const result: InstallResult = {
    codexHome,
    hooksPath,
    configPath,
    manifestPath: cfg.manifestPath,
    hooksAdded,
    hooksExisted,
    configBlockAdded: true,
    configExisted,
    dryRun: !!opts.dryRun,
    skillPath: primarySkill?.path ?? null,
    skillInstalled: skillResults.length > 0,
    skillExisted: primarySkill?.existed ?? false,
    skills: skillResults,
  };
  if (opts.dryRun) {
    result.preview = {
      hooksJson: hooksData,
      configToml: nextConfig,
      skillPath: primarySkill?.path ?? null,
      skillContent: skillWrites.find((s) => s.name === PRIMARY_SKILL_NAME)?.content ?? skillWrites[0]?.content ?? null,
      skills: skillWrites,
    };
    return result;
  }

  ensureDir(codexHome);
  ensureDir(cfg.home);
  atomicWriteFileSync(hooksPath, JSON.stringify(hooksData, null, 2) + '\n');
  atomicWriteFileSync(configPath, nextConfig);
  for (const s of skillWrites) {
    ensureDir(path.dirname(s.path));
    atomicWriteFileSync(s.path, s.content);
  }

  const manifest: InstallManifest = {
    version: VERSION,
    codexHome,
    hooksPath,
    configPath,
    hookJs,
    mcpJs,
    hooksExisted: provHooksExisted,
    hookEventsBefore: provHookEventsBefore,
    configExisted: provConfigExisted,
    configBeforeHash: provConfigBeforeHash,
    installedAt: nowMs(),
    skills: skillRecords,
    skillPath: primarySkill?.path ?? null,
    skillExisted: primarySkill?.existed ?? false,
    skillBeforeContent: primarySkill?.beforeContent ?? null,
    skillInstalledHash: primarySkill?.installedHash ?? null,
  };
  atomicWriteFileSync(cfg.manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  void hadBlock;
  return result;
}

/** Exact rollback: removes only our hooks / config block, preserving user content. */
export function uninstall(cfg: AppConfig, opts: InstallOptions = {}): UninstallResult {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const codexHome = resolveCodexHome(cfg, opts);
  const hooksPath = path.join(codexHome, 'hooks.json');
  const configPath = path.join(codexHome, 'config.toml');
  const hookJs = manifest?.hookJs || hookBridgePath();
  const skillRecords: Array<Pick<SkillManifestRecord, 'name' | 'path' | 'existed' | 'beforeContent' | 'installedHash'>> =
    manifestSkillRecords(manifest).length
      ? manifestSkillRecords(manifest)
      : BUNDLED_SKILL_NAMES.map((name) => ({
          name,
          path: skillTargetPath(cfg, opts, name),
          existed: false,
          beforeContent: null,
          installedHash: '',
        }));

  const result: UninstallResult = {
    codexHome,
    hooksRemoved: 0,
    hooksFileDeleted: false,
    configBlockRemoved: false,
    configFileDeleted: false,
    skillPath: skillRecords[0]?.path ?? null,
    skillRemoved: false,
    skillRestored: false,
    skills: [],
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
      // Drop event keys we created (events that did not exist before install).
      if (manifest) {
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
      if (manifest && manifest.hooksExisted === false && !hooksHasAnyEntries(data)) {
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
      if (manifest && manifest.configExisted === false && stripped.trim().length === 0) {
        fs.unlinkSync(configPath);
        result.configFileDeleted = true;
      } else {
        atomicWriteFileSync(configPath, stripped.length > 0 ? `${stripped}\n` : '');
      }
    }
  }

  // Reversible skill rollback (per bundled skill): remove our unmodified managed skill or restore a
  // pre-existing user file. If the user edited an installed skill, leave that file untouched.
  for (const rec of skillRecords) {
    const entry: UninstallSkillResult = {
      name: rec.name,
      path: rec.path,
      removed: false,
      restored: false,
      preserved: false,
    };
    if (rec.path && fs.existsSync(rec.path)) {
      const current = fs.readFileSync(rec.path, 'utf8');
      const managed = current.includes(SKILL_MARKER);
      const installedHash = rec.installedHash || null;
      const unmodified = installedHash ? sha256(current) === installedHash : !installedHash;
      if (managed && unmodified) {
        if (rec.existed && typeof rec.beforeContent === 'string') {
          atomicWriteFileSync(rec.path, rec.beforeContent);
          entry.restored = true;
        } else {
          fs.unlinkSync(rec.path);
          entry.removed = true;
          removeSkillDirIfEmpty(rec.path);
        }
      } else {
        entry.preserved = true;
      }
    }
    result.skills.push(entry);
  }
  const primarySkill = result.skills.find((s) => s.name === PRIMARY_SKILL_NAME) ?? result.skills[0] ?? null;
  result.skillPath = primarySkill?.path ?? null;
  result.skillRemoved = primarySkill?.removed ?? false;
  result.skillRestored = primarySkill?.restored ?? false;

  if (fs.existsSync(cfg.manifestPath)) {
    fs.unlinkSync(cfg.manifestPath);
    result.manifestRemoved = true;
  }
  return result;
}

export function installStatus(cfg: AppConfig, codexHome?: string): {
  codexHome: string;
  hooksInstalled: boolean;
  mcpConfigured: boolean;
  hookEvents: string[];
  manifestPresent: boolean;
  skillInstalled: boolean;
  skillPath: string;
  skills: SkillStatus[];
} {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const home = path.resolve(codexHome || manifest?.codexHome || cfg.codexHome);
  const hooksPath = path.join(home, 'hooks.json');
  const configPath = path.join(home, 'config.toml');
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
  const records = manifestSkillRecords(manifest);
  const skillPaths: Array<{ name: string; path: string }> = BUNDLED_SKILL_NAMES.map((name) => ({
    name,
    path: path.resolve(records.find((r) => r.name === name)?.path || skillTargetPath(cfg, { codexHome: home }, name)),
  }));
  const skills: SkillStatus[] = skillPaths.map(({ name, path: skillPath }) => {
    let installed = false;
    try {
      installed = fs.existsSync(skillPath) && fs.readFileSync(skillPath, 'utf8').includes(SKILL_MARKER);
    } catch {
      /* ignore */
    }
    return { name, path: skillPath, installed };
  });
  const skillInstalled = skills.every((s) => s.installed);
  const skillPath = (skills.find((s) => s.name === PRIMARY_SKILL_NAME) ?? skills[0]).path;
  return { codexHome: home, hooksInstalled, mcpConfigured, hookEvents: events, manifestPresent: !!manifest, skillInstalled, skillPath, skills };
}
