import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config';
import type { DoctorCheck } from '../doctor';
import { AgyRunner, INTERNAL_PROMPT_MARKER } from '../llm/agy-runner';
import type { LLMRunner } from '../llm/runner';
import { execCliSync, formatHookCommand, normalizePathKey } from '../platform';
import { RULE_MARKER, renderPluginRuleFile } from '../recall-instructions';
import {
  detectExitCode,
  extractFilePaths,
  isAtOrBeforeBoundary,
  looksFailed,
  type CommandEvent,
  type ReadTranscriptOptions,
  type TranscriptEvents,
} from '../session-reader';
import type { HarnessModules, HookEvent, HookPayload, ResolvedProject, ResolvedSession } from '../types';
import { atomicWriteFileSync, canonicalPath, ensureDir, isPathWithin, nowMs, readJsonSafe, safeJsonParse, sha256 } from '../util';
import { VERSION } from '../version';
import { hasCodexManifest, hookBridgePath, mcpBridgePath, readSkillBundle, skillBundleRelPaths } from './codex';
import {
  BUNDLED_SKILL_NAMES,
  SKILL_MARKER,
  moduleState,
  resolveModuleFlags,
  type AntigravityInstallResult,
  type AntigravityInstallStatus,
  type AntigravityManifestFile,
  type AntigravityManifestRecord,
  type AntigravityUninstallResult,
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

export const AGY_PLUGIN_NAME = 'smarter-memory';
const AGY_STEP_TYPES = new Set(['USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE']);

export function antigravityPluginDir(geminiHome: string): string {
  return path.join(path.resolve(geminiHome), 'config', 'plugins', AGY_PLUGIN_NAME);
}

function resolveGeminiHome(cfg: AppConfig, opts: HarnessInstallOptions): string {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  return path.resolve(opts.geminiHome || manifest?.antigravity?.geminiHome || cfg.geminiHome);
}

export function antigravityPluginModuleFor(relPath: string): HostModule | 'core' {
  if (relPath === 'plugin.json') return 'core';
  if (relPath === 'hooks.json') return 'hook';
  if (relPath === 'mcp_config.json') return 'mcp';
  if (relPath === 'rules/AGENTS.md') return 'guidance';
  if (relPath.startsWith('skills/')) return 'skill';
  return 'core';
}

export function antigravityPluginFiles(modules?: Partial<HarnessModules>): Record<string, string> {
  const mods = resolveModuleFlags(modules);
  const anyActive = mods.hook || mods.mcp || mods.guidance || mods.skill;
  if (!anyActive) return {};
  const nodeBin = process.execPath;
  const hookJs = hookBridgePath();
  const mcpJs = mcpBridgePath();
  const files: Record<string, string> = {
    'plugin.json':
      JSON.stringify(
        {
          name: AGY_PLUGIN_NAME,
          description: 'Project-local structured memory (.smemory/) with SessionStart catch-up generation, page-catalog MCP recall and the bundled smarter-memory Skill',
        },
        null,
        2,
      ) + '\n',
  };
  if (mods.hook) {
    files['hooks.json'] =
      JSON.stringify(
        {
          [AGY_PLUGIN_NAME]: {
            SessionStart: [
              {
                type: 'command',
                command: formatHookCommand(nodeBin, hookJs, ['SessionStart', '--harness', 'antigravity']),
                timeout: 10,
              },
            ],
          },
        },
        null,
        2,
      ) + '\n';
  }
  if (mods.mcp) {
    files['mcp_config.json'] =
      JSON.stringify(
        {
          mcpServers: {
            [AGY_PLUGIN_NAME]: {
              command: nodeBin,
              args: [mcpJs, '--harness', 'antigravity'],
            },
          },
        },
        null,
        2,
      ) + '\n';
  }
  if (mods.guidance) {
    files['rules/AGENTS.md'] = renderPluginRuleFile();
  }
  if (mods.skill) {
    for (const name of BUNDLED_SKILL_NAMES) {
      for (const file of readSkillBundle(name)) files[`skills/${name}/${file.relPath}`] = file.content;
    }
  }
  return files;
}

export function antigravityRequiredFiles(modules?: Partial<HarnessModules>): string[] {
  const mods = resolveModuleFlags(modules);
  if (!mods.hook && !mods.mcp && !mods.guidance && !mods.skill) return [];
  const out = ['plugin.json'];
  if (mods.hook) out.push('hooks.json');
  if (mods.mcp) out.push('mcp_config.json');
  if (mods.guidance) out.push('rules/AGENTS.md');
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

export type AntigravityInstallPlan = HarnessInstallPlan<
  AntigravityInstallResult,
  AntigravityManifestRecord
>;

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

export function planAntigravityInstall(
  cfg: AppConfig,
  opts: HarnessInstallOptions = {},
  prevManifest: InstallManifest | null = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null),
): AntigravityInstallPlan {
  const modules = resolveModuleFlags(opts.modules);
  const geminiHome = resolveGeminiHome(cfg, opts);
  const pluginDir = antigravityPluginDir(geminiHome);
  const files = antigravityPluginFiles(modules);
  const relPaths = Object.keys(files);

  const changes: PlannedChange[] = [];
  const pruneDirs: string[] = [];
  const manualSteps: ManualStep[] = [];

  const prevRec = prevManifest?.antigravity;
  const sameHome = Boolean(prevRec && normalizePathKey(prevRec.geminiHome) === normalizePathKey(geminiHome));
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
        harness: 'antigravity',
        module: antigravityPluginModuleFor(rec.relPath),
      });
      addPruneAncestors(pruneDirs, path.dirname(full), pluginDir);
      deletedAny = true;
    }
    // Modified user files are preserved (and dropped from tracking).
  }
  if (deletedAny) {
    pruneDirs.push(pluginDir);
  }

  const tracked: AntigravityManifestFile[] = [];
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
        harness: 'antigravity',
        module: antigravityPluginModuleFor(relPath),
        content,
      });
    }
    tracked.push({ relPath, hash: sha256(content) });
    filesWritten.push(full);
  }

  const active = modules.hook || modules.mcp || modules.guidance || modules.skill;
  let manifest: AntigravityManifestRecord | null = null;
  if (active) {
    const installedAt =
      sameHome && prevRec && changes.length === 0 && prevRec.installedAt ? prevRec.installedAt : nowMs();
    manifest = { geminiHome, pluginDir, files: tracked, installedAt };
    manualSteps.push({
      harness: 'antigravity',
      action: 'reload',
      instruction: 'Reload/restart Antigravity session to pick up the plugin and MCP tools.',
    });
  }

  const result: AntigravityInstallResult = {
    geminiHome,
    pluginDir,
    filesWritten,
    dryRun: !!opts.dryRun,
  };
  if (opts.dryRun) {
    result.preview = files;
  }
  return { result, changes, manifest, pruneDirs, manualSteps };
}

export function uninstallAntigravity(cfg: AppConfig, opts: HarnessInstallOptions = {}): AntigravityUninstallResult {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const geminiHome = resolveGeminiHome(cfg, opts);
  const pluginDir = manifest?.antigravity?.pluginDir || antigravityPluginDir(geminiHome);
  const tracked = manifest?.antigravity?.files ?? [];
  const filesRemoved: string[] = [];
  const filesPreserved: string[] = [];

  for (const rec of tracked) {
    const full = path.join(pluginDir, rec.relPath);
    if (!fs.existsSync(full)) continue;
    try {
      const current = fs.readFileSync(full, 'utf8');
      const unmodified = rec.hash ? sha256(current) === rec.hash : current.includes(SKILL_MARKER) || current.includes(RULE_MARKER);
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
    }
  } catch {
    /* ignore */
  }

  if (fs.existsSync(cfg.manifestPath) && manifest?.antigravity) {
    if (hasCodexManifest(manifest) || manifest.claude) {
      const { antigravity: _drop, ...rest } = manifest;
      void _drop;
      atomicWriteFileSync(cfg.manifestPath, JSON.stringify(rest, null, 2) + '\n');
    } else {
      fs.unlinkSync(cfg.manifestPath);
    }
  }

  return {
    geminiHome,
    pluginDir,
    filesRemoved,
    filesPreserved,
    pluginDirRemoved,
  };
}

export function antigravityInstallStatus(
  cfg: AppConfig,
  geminiHome?: string,
  modules?: Partial<HarnessModules>,
): AntigravityInstallStatus {
  const manifest = readJsonSafe<InstallManifest | null>(cfg.manifestPath, null);
  const home = path.resolve(geminiHome || manifest?.antigravity?.geminiHome || cfg.geminiHome);
  const pluginDir = antigravityPluginDir(home);
  const required = antigravityRequiredFiles(modules);
  const presentFiles: string[] = [];
  const missingFiles: string[] = [];
  for (const rel of required) {
    const full = path.join(pluginDir, rel);
    if (fs.existsSync(full)) presentFiles.push(rel);
    else missingFiles.push(rel);
  }
  return {
    geminiHome: home,
    pluginDir,
    installed: required.length > 0 && missingFiles.length === 0,
    presentFiles,
    missingFiles,
  };
}

function normalizeHookEvent(raw: string): HookEvent | null {
  const s = raw.replace(/[_\-.\s]/g, '').toLowerCase();
  if (s === 'sessionstart') return 'SessionStart';
  if (s === 'stop') return 'Stop';
  return null;
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function uriToPath(uri: string): string | null {
  if (!uri || typeof uri !== 'string') return null;
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return decodeURIComponent(uri.replace(/^file:\/\//, ''));
    }
  }
  return uri;
}

/** Local filesystem path for a workspace URI entry; non-local URIs (ssh/remote) have no local landing root. */
function localWorkspacePath(uri: string): string | null {
  if (!uri || typeof uri !== 'string') return null;
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(uri) ? uri : null;
}

function unwrapJsonString(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    const parsed = safeJsonParse(trimmed);
    if (parsed !== undefined) return parsed;
  }
  return val;
}

function extractUserText(raw: string): string {
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw);
  if (reqMatch) return reqMatch[1].trim();
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();
}

export const antigravityAdapter: HarnessAdapter = {
  id: 'antigravity',
  displayName: 'Antigravity',

  isDetected(cfg, opts) {
    const home = path.resolve(opts?.geminiHome || cfg.geminiHome);
    if (fs.existsSync(home)) return true;
    try {
      return execCliSync(cfg.agyBin, ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
    } catch {
      return false;
    }
  },

  parseHookInput(eventArg, rawInput): ParsedHookInput | null {
    const event = normalizeHookEvent(
      eventArg || String(rawInput.hookEventName ?? rawInput.hook_event_name ?? rawInput.event ?? ''),
    );
    if (!event) return null;
    const workspacePaths = Array.isArray(rawInput.workspacePaths) ? rawInput.workspacePaths : [];
    const firstWorkspaceRaw = workspacePaths.find((p): p is string => typeof p === 'string' && p.length > 0);
    const firstWorkspace = firstWorkspaceRaw ? uriToPath(firstWorkspaceRaw) ?? firstWorkspaceRaw : undefined;
    const payload: HookPayload = {
      event,
      session_id: asNonEmptyString(rawInput.conversationId ?? rawInput.session_id ?? rawInput.sessionId),
      cwd: asNonEmptyString(rawInput.cwd) || firstWorkspace || process.cwd(),
      transcript_path: asNonEmptyString(rawInput.transcriptPath ?? rawInput.transcript_path),
      received_at: nowMs(),
    };
    if (event === 'Stop') {
      // Legacy Stop hook before reload/reinstall: stay silent & return {} without enqueuing.
      return { harness: 'antigravity', event, payload, skipEnqueue: true, skipReason: 'legacy_stop_ignored' };
    }
    const terminationReason = asNonEmptyString(rawInput.terminationReason);
    if (terminationReason === 'USER_CANCELED') {
      return { harness: 'antigravity', event, payload, skipEnqueue: true, skipReason: 'user_canceled' };
    }
    return { harness: 'antigravity', event, payload };
  },

  formatHookOutput(event: HookEvent): string {
    return event === 'SessionStart' || event === 'Stop' ? '{}' : '';
  },

  listSessionRefs(cfg: AppConfig): HarnessSessionRef[] {
    const dbCandidates = [
      path.join(cfg.geminiHome, 'antigravity', 'conversation_summaries.db'),
      path.join(cfg.geminiHome, 'antigravity-cli', 'conversation_summaries.db'),
    ];
    const refs: HarnessSessionRef[] = [];
    for (const dbPath of dbCandidates) {
      if (!fs.existsSync(dbPath)) continue;
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db
          .prepare(
            `SELECT conversation_id, title, preview, workspace_uris, last_modified_time, app_data_dir, parent_conversation_id
             FROM conversation_summaries
             ORDER BY last_modified_time DESC`,
          )
          .all() as Array<{
          conversation_id: string;
          title?: string;
          preview?: string;
          workspace_uris?: string;
          last_modified_time?: string;
          app_data_dir?: string;
          parent_conversation_id?: string;
        }>;
        for (const row of rows) {
          if (!row?.conversation_id) continue;
          if (row.parent_conversation_id && String(row.parent_conversation_id).trim()) continue;
          const title = String(row.title ?? '');
          const preview = String(row.preview ?? '');
          if (title.includes(INTERNAL_PROMPT_MARKER) || preview.includes(INTERNAL_PROMPT_MARKER)) continue;
          const uris = safeJsonParse<unknown>(String(row.workspace_uris ?? '[]'));
          if (!Array.isArray(uris)) continue;
          const appDir = row.app_data_dir && row.app_data_dir.trim() ? row.app_data_dir.trim() : 'antigravity';
          const transcriptPath = path.join(
            cfg.geminiHome,
            appDir,
            'brain',
            row.conversation_id,
            '.system_generated',
            'logs',
            'transcript.jsonl',
          );
          if (!fs.existsSync(transcriptPath)) continue;
          let lastActiveMs = Date.parse(String(row.last_modified_time ?? ''));
          if (!Number.isFinite(lastActiveMs)) {
            try {
              lastActiveMs = fs.statSync(transcriptPath).mtimeMs;
            } catch {
              continue;
            }
          }
          const seen = new Set<string>();
          for (const rawUri of uris) {
            if (typeof rawUri !== 'string') continue;
            const wsPath = localWorkspacePath(rawUri);
            if (!wsPath) continue;
            const workspace = canonicalPath(wsPath);
            if (seen.has(workspace)) continue;
            seen.add(workspace);
            refs.push({
              projectId: workspace,
              workspace,
              sessionId: row.conversation_id,
              path: transcriptPath,
              lastActiveMs,
            });
          }
        }
      } catch {
        /* missing table / locked db -> skip cleanly */
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    }
    return refs;
  },

  listRecentSessions(project: ResolvedProject, limit: number, cfg: AppConfig): ResolvedSession[] {
    const root = project.roots[0];
    if (!root || limit <= 0) return [];
    const dbCandidates = [
      path.join(cfg.geminiHome, 'antigravity', 'conversation_summaries.db'),
      path.join(cfg.geminiHome, 'antigravity-cli', 'conversation_summaries.db'),
    ];
    const seen = new Map<string, ResolvedSession>();

    for (const dbPath of dbCandidates) {
      if (!fs.existsSync(dbPath)) continue;
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db
          .prepare(
            `SELECT conversation_id, title, preview, workspace_uris, last_modified_time, app_data_dir, parent_conversation_id
             FROM conversation_summaries
             WHERE COALESCE(parent_conversation_id, '') = ''
             ORDER BY last_modified_time DESC
             LIMIT 300`,
          )
          .all() as Array<{
          conversation_id: string;
          title?: string;
          preview?: string;
          workspace_uris?: string;
          last_modified_time?: string;
          app_data_dir?: string;
        }>;
        for (const row of rows) {
          if (!row?.conversation_id) continue;
          const title = String(row.title ?? '');
          const preview = String(row.preview ?? '');
          if (title.includes(INTERNAL_PROMPT_MARKER) || preview.includes(INTERNAL_PROMPT_MARKER)) continue;
          const uris = safeJsonParse<unknown>(String(row.workspace_uris ?? '[]'));
          if (!Array.isArray(uris)) continue;
          let matchedCwd: string | undefined;
          for (const rawUri of uris) {
            if (typeof rawUri !== 'string') continue;
            const wsPath = uriToPath(rawUri);
            if (wsPath && isPathWithin(wsPath, root)) {
              matchedCwd = wsPath;
              break;
            }
          }
          if (!matchedCwd) continue;
          const appDir = row.app_data_dir && row.app_data_dir.trim() ? row.app_data_dir.trim() : 'antigravity';
          const transcriptPath = path.join(
            cfg.geminiHome,
            appDir,
            'brain',
            row.conversation_id,
            '.system_generated',
            'logs',
            'transcript.jsonl',
          );
          if (!fs.existsSync(transcriptPath)) continue;
          let recency = Date.parse(String(row.last_modified_time ?? ''));
          if (!Number.isFinite(recency)) {
            try {
              recency = fs.statSync(transcriptPath).mtimeMs;
            } catch {
              recency = 0;
            }
          }
          const prev = seen.get(row.conversation_id);
          if (!prev || (recency > (prev.recency ?? 0))) {
            seen.set(row.conversation_id, {
              session_id: row.conversation_id,
              transcript_path: transcriptPath,
              cwd: matchedCwd,
              recency,
            });
          }
        }
      } catch {
        /* missing table / locked db -> skip cleanly */
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    }

    return [...seen.values()]
      .sort((a, b) => (b.recency ?? 0) - (a.recency ?? 0))
      .slice(0, Math.max(0, limit));
  },

  canParseTranscript(firstRecord: unknown): boolean {
    if (!firstRecord || typeof firstRecord !== 'object') return false;
    const rec = firstRecord as Record<string, unknown>;
    return typeof rec.step_index === 'number' && typeof rec.type === 'string' && AGY_STEP_TYPES.has(rec.type);
  },

  parseTranscript(raw: string, opts?: ReadTranscriptOptions): TranscriptEvents {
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
    const pendingCalls: Array<{ cmdIdx: number }> = [];
    const corpusParts: string[] = [];

    for (const line of lines) {
      if (!line.trim()) continue;
      const rec = safeJsonParse<any>(line);
      if (!rec || typeof rec !== 'object') continue;
      if (isAtOrBeforeBoundary(rec, opts)) continue;
      const type = String(rec.type ?? '');

      if (type === 'USER_INPUT') {
        const rawText = typeof rec.content === 'string' ? rec.content : '';
        if (!rawText) continue;
        const text = extractUserText(rawText);
        if (!text || text.includes(INTERNAL_PROMPT_MARKER)) continue;
        events.original_chars += text.length;
        events.users.push(text);
        corpusParts.push(text);
        continue;
      }

      if (type === 'PLANNER_RESPONSE') {
        if (typeof rec.content === 'string' && rec.content.trim()) {
          events.original_chars += rec.content.length;
          events.assistants.push(rec.content.trim());
          corpusParts.push(rec.content);
        }
        if (Array.isArray(rec.tool_calls)) {
          for (const rawCall of rec.tool_calls) {
            const call = typeof rawCall === 'string' ? safeJsonParse<any>(rawCall) : rawCall;
            if (!call || typeof call !== 'object') continue;
            const name = typeof call.name === 'string' ? call.name : '';
            const rawArgs = typeof call.args === 'string' ? safeJsonParse<any>(call.args) : call.args;
            const args: Record<string, unknown> = {};
            if (rawArgs && typeof rawArgs === 'object') {
              for (const [k, v] of Object.entries(rawArgs)) args[k] = unwrapJsonString(v);
            }
            const cmdRaw = args.CommandLine ?? args.command;
            if (name === 'run_command' || (typeof cmdRaw === 'string' && cmdRaw.trim().length > 0)) {
              const cmd = typeof cmdRaw === 'string' ? cmdRaw.trim() : '';
              if (cmd) {
                const idx = events.commands.push({ command: cmd, output: '', exit: null, failed: false } as CommandEvent) - 1;
                pendingCalls.push({ cmdIdx: idx });
                continue;
              }
            }
            pendingCalls.push({ cmdIdx: -1 });
            for (const key of ['Path', 'AbsolutePath', 'path', 'file_path']) {
              const p = args[key];
              if (typeof p === 'string' && p.trim()) corpusParts.push(p.trim());
            }
          }
        }
        continue;
      }

      if (type === 'GENERIC') {
        const entry = pendingCalls.shift();
        const parts: string[] = [];
        if (typeof rec.content === 'string' && rec.content) parts.push(rec.content);
        if (typeof rec.error === 'string' && rec.error) parts.push(rec.error);
        const output = parts.join('\n');
        if (!output) continue;
        events.original_chars += output.length;
        corpusParts.push(output);
        if (entry && entry.cmdIdx >= 0 && events.commands[entry.cmdIdx]) {
          events.commands[entry.cmdIdx].output = output;
        } else {
          events.orphan_outputs.push(output);
        }
      }
    }

    for (const c of events.commands) {
      c.exit = detectExitCode(c.output);
      c.failed = looksFailed(c.output, c.exit);
    }
    events.files = extractFilePaths(corpusParts.join('\n')).slice(0, 40);
    return events;
  },

  collectDoctorChecks(cfg, opts): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    const ver = execCliSync(cfg.agyBin, ['--version'], { encoding: 'utf8', timeout: 8000 });
    const verLine = `${ver.stdout ?? ''}\n${ver.stderr ?? ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    checks.push({
      name: 'agy_binary',
      group: 'codex',
      status: ver.status === 0 ? 'PASS' : 'WARN',
      detail:
        ver.status === 0
          ? `agy ${verLine || 'found'}`
          : `agy not runnable (${cfg.agyBin}) — install Antigravity CLI or set SMARTER_MEMORY_LLM=codex|mock`,
    });

    const settings = opts?.settings;
    const hookState = moduleState(settings, 'antigravity', 'hook');
    const mcpState = moduleState(settings, 'antigravity', 'mcp');
    const guidanceState = moduleState(settings, 'antigravity', 'guidance');
    const skillState = moduleState(settings, 'antigravity', 'skill');
    const anyActive =
      hookState === 'enabled' ||
      mcpState === 'enabled' ||
      guidanceState === 'enabled' ||
      skillState === 'enabled';
    if (!anyActive && settings) {
      const selected = settings.sources.includes('antigravity');
      checks.push({
        name: 'antigravity_plugin',
        group: 'install',
        status: 'SKIP',
        detail: selected
          ? 'plugin modules disabled in user settings (intentional)'
          : 'Antigravity is not selected in user settings (plugin intentionally not installed)',
      });
    } else {
      const activeFlags = {
        guidance: guidanceState === 'enabled',
        mcp: mcpState === 'enabled',
        hook: hookState === 'enabled',
        dreaming: true,
        skill: skillState === 'enabled',
      };
      const st = antigravityInstallStatus(cfg, opts?.geminiHome, activeFlags);
      const closed = (['hook', 'mcp', 'guidance', 'skill'] as const).filter(
        (m) => moduleState(settings, 'antigravity', m) !== 'enabled',
      );
      const suffix = closed.length ? ` (closed: ${closed.join(', ')})` : '';
      checks.push({
        name: 'antigravity_plugin',
        group: 'install',
        status: st.installed ? 'PASS' : 'WARN',
        detail: st.installed
          ? `plugin installed at ${st.pluginDir} (${st.presentFiles.length} files)${suffix}`
          : `missing in ${st.pluginDir}: ${st.missingFiles.join(', ')} (run \`smarter-memory install --target antigravity\`)`,
      });
    }
    return checks;
  },

  createRunner(cfg): LLMRunner {
    return new AgyRunner(cfg);
  },
};
