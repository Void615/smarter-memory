import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AppConfig } from '../config';
import type { DoctorCheck } from '../doctor';
import { ClaudeRunner } from '../llm/claude-runner';
import type { LLMRunner } from '../llm/runner';
import { execCliSync, formatHookCommand, normalizePathKey } from '../platform';
import {
  AGENTS_BLOCK_START,
  removeAgentsManagedBlock,
  withAgentsManagedBlock,
} from '../recall-instructions';
import {
  detectExitCode,
  extractFilePaths,
  isAtOrBeforeBoundary,
  looksFailed,
  objectToText,
  parseCallCommand,
  type ReadTranscriptOptions,
  type TranscriptEvents,
} from '../session-reader';
import type { HarnessModules, HookEvent, HookPayload, ResolvedProject, ResolvedSession } from '../types';
import { atomicWriteFileSync, canonicalPath, ensureDir, isPathWithin, nowMs, readJsonSafe, safeJsonParse, sha256 } from '../util';
import { VERSION } from '../version';
import { hasCodexManifest, hookBridgePath, mcpBridgePath, readSkillBundle, skillBundleRelPaths } from './codex';
import {
  BUNDLED_SKILL_NAMES,
  moduleSkipDetail,
  moduleState,
  resolveModuleFlags,
  type ClaudeInstallResult,
  type ClaudeInstallStatus,
  type ClaudeManifestFile,
  type ClaudeManifestRecord,
  type ClaudeUninstallResult,
  type HarnessAdapter,
  type HarnessInstallOptions,
  type HarnessInstallPlan,
  type HarnessSessionRef,
  type HostModule,
  type InstallManifest,
  type ManualStep,
  type ParsedHookInput,
  type PlannedChange,
} from './types';

export const CLAUDE_PLUGIN_NAME = 'smarter-memory';

/**
 * Claude Code skills-directory plugin: a folder under `<claudeHome>/skills/` containing
 * `.claude-plugin/plugin.json` auto-loads in every session without a marketplace or any
 * edit to `settings.json` / `~/.claude.json`; deleting the folder uninstalls it.
 */
export function claudePluginDir(claudeHome: string): string {
  return path.join(path.resolve(claudeHome), 'skills', CLAUDE_PLUGIN_NAME);
}

function resolveClaudeHome(cfg: AppConfig, opts: HarnessInstallOptions): string {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  return path.resolve(opts.claudeHome || manifest?.claude?.claudeHome || cfg.claudeHome);
}

export function claudePluginModuleFor(relPath: string): HostModule | 'core' {
  if (relPath === '.claude-plugin/plugin.json' || relPath === 'README.md') return 'core';
  if (relPath === 'hooks/hooks.json') return 'hook';
  if (relPath === '.mcp.json') return 'mcp';
  if (relPath.startsWith('skills/')) return 'skill';
  return 'core';
}

/** Plugin files for the enabled modules; guidance lives outside the plugin in CLAUDE.md. */
export function claudePluginFiles(modules?: Partial<HarnessModules>): Record<string, string> {
  const mods = resolveModuleFlags(modules);
  const anyPlugin = mods.hook || mods.mcp || mods.skill;
  if (!anyPlugin) return {};
  const nodeBin = process.execPath;
  const hookJs = hookBridgePath();
  const mcpJs = mcpBridgePath();
  const files: Record<string, string> = {
    'README.md': [
      '# Smarter Memory (Claude Code plugin)',
      '',
      'Project-local structured memory for Claude Code: a SessionStart hook enqueues catch-up generation from recent sessions into `<project>/.smemory/memory.db`, the bundled MCP server exposes `memory_pages`, `memory_search`, `memory_add` and `memory_edit` for page-catalog-first recall, and the bundled `smarter-memory` Skill carries onboarding, configuration, memory and troubleshooting references. Manage it with the `smarter-memory` CLI (install / uninstall / doctor); all data stays inside the project directory.',
      '',
    ].join('\n'),
    '.claude-plugin/plugin.json':
      JSON.stringify(
        {
          name: CLAUDE_PLUGIN_NAME,
          version: VERSION,
          description:
            'Project-local structured memory (.smemory/) with SessionStart catch-up generation, page-catalog MCP recall and the bundled smarter-memory Skill',
          author: { name: 'Smarter Memory' },
          license: 'MIT',
        },
        null,
        2,
      ) + '\n',
  };
  if (mods.hook) {
    files['hooks/hooks.json'] =
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: formatHookCommand(nodeBin, hookJs, ['SessionStart', '--harness', 'claude']),
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n';
  }
  if (mods.mcp) {
    files['.mcp.json'] =
      JSON.stringify(
        {
          mcpServers: {
            [CLAUDE_PLUGIN_NAME]: {
              command: nodeBin,
              args: [mcpJs, '--harness', 'claude'],
            },
          },
        },
        null,
        2,
      ) + '\n';
  }
  if (mods.skill) {
    for (const name of BUNDLED_SKILL_NAMES) {
      for (const file of readSkillBundle(name)) files[`skills/${name}/${file.relPath}`] = file.content;
    }
  }
  return files;
}

/** Required plugin files for `modules` (used by status/doctor); defaults to all modules. */
export function claudeRequiredFiles(modules?: Partial<HarnessModules>): string[] {
  const mods = resolveModuleFlags(modules);
  if (!mods.hook && !mods.mcp && !mods.skill) return [];
  const out = ['.claude-plugin/plugin.json'];
  if (mods.hook) out.push('hooks/hooks.json');
  if (mods.mcp) out.push('.mcp.json');
  if (mods.skill) {
    for (const name of BUNDLED_SKILL_NAMES) {
      for (const rel of skillBundleRelPaths(name)) out.push(`skills/${name}/${rel}`);
    }
  }
  return out;
}

function removeEmptyDirsUpTo(startDir: string, stopAtDir: string): void {
  const stopKey = normalizePathKey(stopAtDir);
  let cur = path.resolve(startDir);
  while (isPathWithin(cur, stopAtDir) && normalizePathKey(cur) !== stopKey) {
    try {
      if (fs.existsSync(cur) && fs.readdirSync(cur).length === 0) fs.rmdirSync(cur);
      else break;
    } catch {
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

export type ClaudeInstallPlan = HarnessInstallPlan<ClaudeInstallResult, ClaudeManifestRecord>;

function addPruneAncestors(pruneDirs: string[], fromDir: string, stop: string): void {
  const stopKey = normalizePathKey(stop);
  let cur = path.resolve(fromDir);
  for (;;) {
    pruneDirs.push(cur);
    if (normalizePathKey(cur) === stopKey) break;
    const parent = path.dirname(cur);
    if (parent === cur || !isPathWithin(parent, stop)) break;
    cur = parent;
  }
}

export function planClaudeInstall(
  cfg: AppConfig,
  opts: HarnessInstallOptions = {},
  prevManifest: InstallManifest | null = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null),
): ClaudeInstallPlan {
  const modules = resolveModuleFlags(opts.modules);
  const wantGuidance = modules.guidance && !opts.noAgentsMd;
  const claudeHome = resolveClaudeHome(cfg, opts);
  const pluginDir = claudePluginDir(claudeHome);
  const claudeMdPath = path.join(claudeHome, 'CLAUDE.md');
  const files = claudePluginFiles(modules);
  const relPaths = Object.keys(files);

  const changes: PlannedChange[] = [];
  const pruneDirs: string[] = [];
  const manualSteps: ManualStep[] = [];

  const prevRec = prevManifest?.claude;
  const sameHome = Boolean(prevRec && normalizePathKey(prevRec.claudeHome) === normalizePathKey(claudeHome));
  const prevFiles = sameHome && prevRec ? prevRec.files ?? [] : [];
  const desiredRelSet = new Set(relPaths);

  let deletedAny = false;
  for (const rec of prevFiles) {
    if (desiredRelSet.has(rec.relPath)) continue;
    const full = path.join(pluginDir, rec.relPath);
    if (!fs.existsSync(full)) continue;
    let current = '';
    try {
      current = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const unmodified = rec.hash ? sha256(current) === rec.hash : false;
    if (unmodified) {
      changes.push({
        path: full,
        action: 'delete',
        harness: 'claude',
        module: claudePluginModuleFor(rec.relPath),
      });
      addPruneAncestors(pruneDirs, path.dirname(full), pluginDir);
      deletedAny = true;
    }
    // Modified user files are preserved (and dropped from tracking).
  }
  if (deletedAny) {
    pruneDirs.push(pluginDir, path.dirname(pluginDir));
  }

  const tracked: ClaudeManifestFile[] = [];
  const filesWritten: string[] = [];
  for (const relPath of relPaths) {
    const content = files[relPath];
    const full = path.join(pluginDir, relPath);
    const existed = fs.existsSync(full);
    const current = existed ? fs.readFileSync(full, 'utf8') : null;
    if (current !== content) {
      changes.push({
        path: full,
        action: existed ? 'update' : 'create',
        harness: 'claude',
        module: claudePluginModuleFor(relPath),
        content,
      });
    }
    tracked.push({ relPath, hash: sha256(content) });
    filesWritten.push(full);
  }

  const claudeMdExistedNow = fs.existsSync(claudeMdPath);
  const claudeMdCurrent = claudeMdExistedNow ? fs.readFileSync(claudeMdPath, 'utf8') : null;
  const prevClaudeMods = sameHome ? prevManifest?.modules?.claude : undefined;
  const guidanceWasActive = sameHome && (prevClaudeMods ? prevClaudeMods.guidance !== false : true);
  const provClaudeMdExisted =
    guidanceWasActive && prevRec && prevRec.claudeMdExisted !== null && prevRec.claudeMdExisted !== undefined
      ? prevRec.claudeMdExisted
      : claudeMdExistedNow;
  let nextClaudeMd: string | null = null;
  if (wantGuidance) {
    nextClaudeMd = withAgentsManagedBlock(claudeMdCurrent ?? '');
    if (claudeMdCurrent !== nextClaudeMd) {
      changes.push({
        path: claudeMdPath,
        action: claudeMdExistedNow ? 'update' : 'create',
        harness: 'claude',
        module: 'guidance',
        content: nextClaudeMd,
      });
    }
  } else if (claudeMdCurrent !== null) {
    const { text: stripped, removed } = removeAgentsManagedBlock(claudeMdCurrent);
    if (removed) {
      if (provClaudeMdExisted === false && stripped.trim().length === 0) {
        changes.push({ path: claudeMdPath, action: 'delete', harness: 'claude', module: 'guidance' });
      } else {
        const next = stripped.length > 0 ? `${stripped}\n` : '';
        if (next !== claudeMdCurrent) {
          changes.push({
            path: claudeMdPath,
            action: 'update',
            harness: 'claude',
            module: 'guidance',
            content: next,
          });
        }
      }
    }
  }

  const claudeActive = wantGuidance || modules.hook || modules.mcp || modules.skill;
  let manifest: ClaudeManifestRecord | null = null;
  if (claudeActive) {
    const installedAt =
      sameHome && prevRec && changes.length === 0 && prevRec.installedAt ? prevRec.installedAt : nowMs();
    manifest = {
      claudeHome,
      pluginDir,
      files: tracked,
      claudeMdPath: wantGuidance ? claudeMdPath : null,
      claudeMdExisted: wantGuidance ? provClaudeMdExisted : null,
      installedAt,
    };
  }

  if (claudeActive) {
    manualSteps.push({
      harness: 'claude',
      action: 'reload',
      instruction: 'Start a new Claude Code session (or run /reload-plugins) to pick up the plugin and MCP tools.',
    });
  }

  const result: ClaudeInstallResult = {
    claudeHome,
    pluginDir,
    filesWritten,
    claudeMdPath: wantGuidance ? claudeMdPath : null,
    claudeMdUpdated: wantGuidance,
    dryRun: !!opts.dryRun,
  };
  if (opts.dryRun) {
    result.preview = { files, claudeMd: wantGuidance ? nextClaudeMd : null };
  }
  return { result, changes, manifest, pruneDirs, manualSteps };
}

export function uninstallClaude(cfg: AppConfig, opts: HarnessInstallOptions = {}): ClaudeUninstallResult {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const claudeHome = resolveClaudeHome(cfg, opts);
  const pluginDir = manifest?.claude?.pluginDir || claudePluginDir(claudeHome);
  const tracked = manifest?.claude?.files ?? [];
  const claudeMdPath = manifest?.claude?.claudeMdPath || path.join(claudeHome, 'CLAUDE.md');
  const filesRemoved: string[] = [];
  const filesPreserved: string[] = [];

  for (const rec of tracked) {
    const full = path.join(pluginDir, rec.relPath);
    if (!fs.existsSync(full)) continue;
    try {
      const current = fs.readFileSync(full, 'utf8');
      const unmodified = rec.hash ? sha256(current) === rec.hash : false;
      if (unmodified) {
        fs.unlinkSync(full);
        filesRemoved.push(full);
        removeEmptyDirsUpTo(path.dirname(full), pluginDir);
      } else {
        filesPreserved.push(full);
      }
    } catch {
      filesPreserved.push(full);
    }
  }

  let pluginDirRemoved = false;
  try {
    if (fs.existsSync(pluginDir) && fs.readdirSync(pluginDir).length === 0) {
      fs.rmdirSync(pluginDir);
      pluginDirRemoved = true;
      const skillsDir = path.dirname(pluginDir);
      if (fs.existsSync(skillsDir) && fs.readdirSync(skillsDir).length === 0) fs.rmdirSync(skillsDir);
    }
  } catch {
    /* ignore */
  }

  let claudeMdRemoved = false;
  let claudeMdFileDeleted = false;
  if (fs.existsSync(claudeMdPath)) {
    const text = fs.readFileSync(claudeMdPath, 'utf8');
    const { text: stripped, removed } = removeAgentsManagedBlock(text);
    if (removed) {
      claudeMdRemoved = true;
      if (manifest?.claude?.claudeMdExisted === false && stripped.trim().length === 0) {
        fs.unlinkSync(claudeMdPath);
        claudeMdFileDeleted = true;
      } else {
        atomicWriteFileSync(claudeMdPath, stripped.length > 0 ? `${stripped}\n` : '');
      }
    }
  }

  let manifestRemoved = false;
  if (fs.existsSync(cfg.manifestPath) && manifest?.claude) {
    const { claude: _drop, ...rest } = manifest;
    void _drop;
    if (hasCodexManifest(manifest) || manifest.antigravity) {
      atomicWriteFileSync(cfg.manifestPath, JSON.stringify(rest, null, 2) + '\n');
    } else {
      fs.unlinkSync(cfg.manifestPath);
      manifestRemoved = true;
    }
  }

  return {
    claudeHome,
    pluginDir,
    filesRemoved,
    filesPreserved,
    pluginDirRemoved,
    claudeMdPath: fs.existsSync(claudeMdPath) || claudeMdRemoved ? claudeMdPath : null,
    claudeMdRemoved,
    claudeMdFileDeleted,
    manifestRemoved,
  };
}

export function claudeInstallStatus(
  cfg: AppConfig,
  claudeHome?: string,
  modules?: Partial<HarnessModules>,
): ClaudeInstallStatus {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const home = path.resolve(claudeHome || manifest?.claude?.claudeHome || cfg.claudeHome);
  const pluginDir = claudePluginDir(home);
  const required = claudeRequiredFiles(modules);
  const presentFiles: string[] = [];
  const missingFiles: string[] = [];
  for (const rel of required) {
    const full = path.join(pluginDir, rel);
    if (fs.existsSync(full)) presentFiles.push(rel);
    else missingFiles.push(rel);
  }
  const claudeMdPath = path.join(home, 'CLAUDE.md');
  let claudeMdInstalled = false;
  try {
    claudeMdInstalled = fs.existsSync(claudeMdPath) && fs.readFileSync(claudeMdPath, 'utf8').includes(AGENTS_BLOCK_START);
  } catch {
    /* ignore */
  }
  return {
    claudeHome: home,
    pluginDir,
    installed: required.length > 0 && missingFiles.length === 0,
    presentFiles,
    missingFiles,
    claudeMdPath,
    claudeMdInstalled,
  };
}

function normalizeHookEvent(raw: string): HookEvent | null {
  const s = raw.replace(/[_\-.\s]/g, '').toLowerCase();
  if (s === 'sessionstart') return 'SessionStart';
  return null;
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

interface ClaudeSessionMeta {
  session_id: string;
  cwd: string;
}

const CLAUDE_META_MAX_BYTES = 256 * 1024;
const CLAUDE_META_MAX_LINES = 40;

function parseClaudeMetaLine(line: string): ClaudeSessionMeta | null {
  if (!line.trim()) return null;
  const rec = safeJsonParse<any>(line);
  if (!rec || typeof rec !== 'object') return null;
  const sid = typeof rec.sessionId === 'string' ? rec.sessionId : undefined;
  const cwd = typeof rec.cwd === 'string' ? rec.cwd : undefined;
  if (sid && cwd) return { session_id: sid, cwd };
  return null;
}

/** Read `sessionId` + `cwd` from the first lines of a Claude Code transcript (header records vary). */
function readClaudeSessionMeta(file: string): ClaudeSessionMeta | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const chunk = Buffer.alloc(16 * 1024);
    let offset = 0;
    let carry = '';
    let linesChecked = 0;
    while (offset < CLAUDE_META_MAX_BYTES && linesChecked < CLAUDE_META_MAX_LINES) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (n <= 0) break;
      offset += n;
      carry += chunk.subarray(0, n).toString('utf8');
      let nl: number;
      while ((nl = carry.indexOf('\n')) >= 0 && linesChecked < CLAUDE_META_MAX_LINES) {
        const line = carry.slice(0, nl);
        carry = carry.slice(nl + 1);
        linesChecked++;
        const meta = parseClaudeMetaLine(line);
        if (meta) return meta;
      }
    }
    if (linesChecked < CLAUDE_META_MAX_LINES && carry.trim()) return parseClaudeMetaLine(carry);
  } catch {
    /* unreadable */
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/**
 * Parse a Claude Code transcript (`~/.claude/projects/<dir>/<session>.jsonl`):
 * `{type: "user"|"assistant", message: {role, content}}` with Anthropic content blocks.
 * Noise records (attachments, queue ops, system/summary), `isSidechain` subagent records
 * and `isMeta` injected messages are ignored.
 */
export function parseClaudeTranscript(raw: string, opts?: ReadTranscriptOptions): TranscriptEvents {
  const lines = raw.split('\n');
  const events: TranscriptEvents = {
    users: [],
    assistants: [],
    commands: [],
    orphan_outputs: [],
    files: [],
    original_chars: 0,
    lines: lines.length,
  };
  const pendingCmds = new Map<string, number>();
  const corpusParts: string[] = [];
  let lastCommandIdx = -1;

  const pushText = (text: string) => {
    events.original_chars += text.length;
    corpusParts.push(text);
  };

  for (const line of lines) {
    if (!line.trim()) continue;
    const rec = safeJsonParse<any>(line);
    if (!rec || typeof rec !== 'object') continue;
    if (isAtOrBeforeBoundary(rec, opts)) continue;
    if (rec.isSidechain === true) continue;
    if (rec.type !== 'user' && rec.type !== 'assistant') continue;
    const msg = rec.message;
    if (!msg || typeof msg !== 'object') continue;
    const content = msg.content;

    if (rec.type === 'user') {
      if (typeof content === 'string') {
        if (rec.isMeta === true) continue;
        const text = content.trim();
        if (!text) continue;
        pushText(text);
        events.users.push(text);
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_result') {
          const output = objectToText(b.content);
          if (!output) continue;
          pushText(output);
          const id = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
          const idx = id ? pendingCmds.get(id) : undefined;
          if (idx !== undefined && events.commands[idx] && events.commands[idx].output === '') {
            events.commands[idx].output = output;
          } else if (lastCommandIdx >= 0 && events.commands[lastCommandIdx].output === '') {
            events.commands[lastCommandIdx].output = output;
          } else {
            events.orphan_outputs.push(output);
          }
        } else if (b.type === 'text') {
          const text = typeof b.text === 'string' ? b.text.trim() : '';
          if (!text || rec.isMeta === true) continue;
          pushText(text);
          events.users.push(text);
        }
      }
      continue;
    }

    // assistant
    if (typeof content === 'string') {
      const text = content.trim();
      if (text) {
        pushText(text);
        events.assistants.push(text);
      }
      continue;
    }
    if (!Array.isArray(content)) continue;
    const textParts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') {
        const text = b.text.trim();
        if (text) textParts.push(text);
      } else if (b.type === 'tool_use') {
        const name = typeof b.name === 'string' ? b.name : undefined;
        const input = b.input;
        const cmd = parseCallCommand(name, input);
        if (cmd) {
          const idx = events.commands.push({ command: cmd, output: '', exit: null, failed: false }) - 1;
          lastCommandIdx = idx;
          if (typeof b.id === 'string') pendingCmds.set(b.id, idx);
          continue;
        }
        if (input && typeof input === 'object') {
          for (const key of ['file_path', 'path', 'notebook_path']) {
            const p = (input as Record<string, unknown>)[key];
            if (typeof p === 'string' && p.trim()) corpusParts.push(p.trim());
          }
        }
      }
    }
    if (textParts.length) {
      const text = textParts.join('\n');
      pushText(text);
      events.assistants.push(text);
    }
  }

  for (const c of events.commands) {
    c.exit = detectExitCode(c.output);
    c.failed = looksFailed(c.output, c.exit);
  }
  events.files = extractFilePaths(corpusParts.join('\n')).slice(0, 40);
  return events;
}

export const claudeAdapter: HarnessAdapter = {
  id: 'claude',
  displayName: 'Claude Code',

  isDetected(cfg, opts) {
    const home = path.resolve(opts?.claudeHome || cfg.claudeHome);
    if (fs.existsSync(home)) return true;
    try {
      return execCliSync(cfg.claudeBin, ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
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
    return { harness: 'claude', event, payload };
  },

  formatHookOutput(_event: HookEvent): string {
    // Claude Code injects SessionStart stdout into the model context; stay silent for zero injection.
    return '';
  },

  listSessionRefs(cfg: AppConfig): HarnessSessionRef[] {
    const projectsDir = path.join(cfg.claudeHome, 'projects');
    let dirs: fs.Dirent[] = [];
    try {
      dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const refs: HarnessSessionRef[] = [];
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dir = path.join(projectsDir, d.name);
      let files: fs.Dirent[] = [];
      try {
        files = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const file = path.join(dir, f.name);
        const meta = readClaudeSessionMeta(file);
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
    }
    return refs;
  },

  listRecentSessions(project: ResolvedProject, limit: number, cfg: AppConfig): ResolvedSession[] {
    const root = project.roots[0];
    if (!root || limit <= 0) return [];
    const projectsDir = path.join(cfg.claudeHome, 'projects');
    let dirs: fs.Dirent[] = [];
    try {
      dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const byId = new Map<string, ResolvedSession>();
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dir = path.join(projectsDir, d.name);
      let files: fs.Dirent[] = [];
      try {
        files = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        // Only main-session transcripts directly under the project dir; skip `subagents/` etc.
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const file = path.join(dir, f.name);
        const meta = readClaudeSessionMeta(file);
        if (!meta || !isPathWithin(meta.cwd, root)) continue;
        let mtime = 0;
        try {
          mtime = fs.statSync(file).mtimeMs;
        } catch {
          continue;
        }
        const prev = byId.get(meta.session_id);
        if (!prev || (mtime > (prev.recency ?? 0))) {
          byId.set(meta.session_id, {
            session_id: meta.session_id,
            transcript_path: file,
            cwd: meta.cwd,
            recency: mtime,
          });
        }
      }
    }
    return [...byId.values()]
      .sort((a, b) => (b.recency ?? 0) - (a.recency ?? 0))
      .slice(0, Math.max(0, limit));
  },

  canParseTranscript(firstRecord: unknown): boolean {
    if (!firstRecord || typeof firstRecord !== 'object') return false;
    const rec = firstRecord as Record<string, unknown>;
    if (typeof rec.sessionId === 'string') return true;
    return (
      (rec.type === 'user' || rec.type === 'assistant') &&
      !!rec.message &&
      typeof rec.message === 'object' &&
      typeof rec.uuid === 'string'
    );
  },

  parseTranscript(raw: string, opts): TranscriptEvents {
    return parseClaudeTranscript(raw, opts);
  },

  collectDoctorChecks(cfg, opts): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    const ver = execCliSync(cfg.claudeBin, ['--version'], { encoding: 'utf8', timeout: 8000 });
    const verLine = `${ver.stdout ?? ''}\n${ver.stderr ?? ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('WARNING'))
      .pop();
    checks.push({
      name: 'claude_binary',
      group: 'claude',
      status: ver.status === 0 ? 'PASS' : 'WARN',
      detail:
        ver.status === 0
          ? `claude ${verLine || 'found'}`
          : `claude not runnable (${cfg.claudeBin}) — install Claude Code CLI or set SMARTER_MEMORY_LLM=codex|agy|mock`,
    });
    const settings = opts?.settings;
    const hookState = moduleState(settings, 'claude', 'hook');
    const mcpState = moduleState(settings, 'claude', 'mcp');
    const skillState = moduleState(settings, 'claude', 'skill');
    const guidanceState = moduleState(settings, 'claude', 'guidance');
    const anyPluginActive = hookState === 'enabled' || mcpState === 'enabled' || skillState === 'enabled';
    if (!anyPluginActive && settings) {
      const selected = settings.sources.includes('claude');
      checks.push({
        name: 'claude_plugin',
        group: 'install',
        status: 'SKIP',
        detail: selected
          ? 'plugin modules disabled in user settings (intentional)'
          : 'Claude Code is not selected in user settings (plugin intentionally not installed)',
      });
    } else {
      const activeFlags = {
        guidance: false,
        mcp: mcpState === 'enabled',
        hook: hookState === 'enabled',
        dreaming: true,
        skill: skillState === 'enabled',
      };
      const st = claudeInstallStatus(cfg, opts?.claudeHome, activeFlags);
      const closed = (['hook', 'mcp', 'skill'] as const).filter(
        (m) => moduleState(settings, 'claude', m) !== 'enabled',
      );
      const suffix = closed.length ? ` (closed: ${closed.join(', ')})` : '';
      checks.push({
        name: 'claude_plugin',
        group: 'install',
        status: st.installed ? 'PASS' : 'WARN',
        detail: st.installed
          ? `plugin installed at ${st.pluginDir} (${st.presentFiles.length} files)${suffix}`
          : `missing in ${st.pluginDir}: ${st.missingFiles.join(', ')} (run \`smarter-memory install --target claude\`)`,
      });
    }
    if (guidanceState !== 'enabled') {
      checks.push({
        name: 'claude_md',
        group: 'install',
        status: 'SKIP',
        detail: moduleSkipDetail('Claude Code', 'guidance', guidanceState),
      });
    } else {
      const st = claudeInstallStatus(cfg, opts?.claudeHome);
      checks.push({
        name: 'claude_md',
        group: 'install',
        status: st.claudeMdInstalled ? 'PASS' : 'WARN',
        detail: st.claudeMdInstalled
          ? `shallow recall block installed in ${st.claudeMdPath}`
          : `not installed in ${st.claudeMdPath} (run \`smarter-memory install --target claude\`)`,
      });
    }
    return checks;
  },

  createRunner(cfg): LLMRunner {
    return new ClaudeRunner(cfg);
  },
};
