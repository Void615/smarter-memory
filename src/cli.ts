#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig, getConfig } from './config';
import { callDaemon, ensureDaemon, isDaemonAlive } from './daemon/client';
import { collectDoctorChecks } from './doctor';
import { install, uninstall } from './installer';
import type { InstallTarget } from './adapters/types';
import { ensureProjectConfig, loadMemoryConfig, memoryConfigPath } from './memory-config';
import { BootstrapResult, StatusResult } from './protocol';
import { runSetupCli, setupHelp } from './setup-cli';
import { runSetupTerminal } from './setup-terminal';
import { DreamResult, ItemRecord, SearchResult } from './types';
import { atomicWriteFileSync, ensureDir, iso } from './util';
import { runTui } from './tui/app';
import { VERSION } from './version';

interface Parsed {
  pos: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): Parsed {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function flagStr(p: Parsed, key: string): string | undefined {
  const v = p.flags[key];
  return typeof v === 'string' ? v : undefined;
}

function flagBool(p: Parsed, key: string): boolean {
  return p.flags[key] === true || p.flags[key] === 'true' || p.flags[key] === '1';
}

function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

const HELP = `smarter-memory ${VERSION} — structured, project-local memory for Codex

Usage: smarter-memory <command> [options]

Setup
  smarter-memory [--cwd DIR]                  First-run step-by-step guide on a TTY; afterwards one-screen project status (non-TTY prints status or guide without blocking)
  setup [--cwd DIR]                           Re-enter the interactive guide on a TTY to modify configuration (keeps enabled sources incremental)
  setup options|inspect|check|plan|trial|apply [--json] [--cwd DIR]
                                              Noninteractive shared onboarding: choices, read-only state, availability, preview, trial, confirmed apply
  install [--target codex|antigravity|claude|all|auto] [--codex-home DIR] [--gemini-home DIR] [--claude-home DIR] [--no-agents-md] [--dry-run]
                                              Install hooks, MCP, shallow recall rules & bundled Skill (reversible)
  uninstall [--target codex|antigravity|claude|all|auto] [--codex-home DIR] [--gemini-home DIR] [--claude-home DIR]
                                              Remove installed blocks/plugin and restore prior state
  doctor [--target codex|antigravity|claude|all|auto] [--gemini-home DIR] [--claude-home DIR] [--json]
                                              Environment & installation health check

Memory
  init [--cwd DIR]                            Write the default 9-page config to <project>/.smemory/config.yaml
  bootstrap [--k N] [--cwd DIR]               Cold start: generate L1 memory from the N most recent Codex sessions
  dream [--dry-run] [--force] [--cwd DIR] [--json]
                                              Synthesize bounded L3 MEMORY.md + L2 wiki/*.md from L1 items + optional PINNED.md
  status [--cwd DIR] [--json]                 Daemon status, per-page counts, metering
  pages [--cwd DIR] [--json]                  Page catalog (what each page is for + fields + active count)
  list [--page ID] [--all] [--cwd DIR] [--json]   List items (optionally one page / include invalidated)
  show <item_id> [--cwd DIR] [--json]         Item + field definitions + full revision trail
  search <page> <query...> [--limit N] [--cwd DIR] [--json]   In-page recall (same as MCP memory_search)
  edit <item_id> [--title T] [--fields JSON] [--reason R] [--cwd DIR] [--json]   Edit an existing item (human edit, protection=2)
  clear [--cwd DIR] --yes                     Clear all memory for the current project

Interactive
  tui [--cwd DIR] [--reset-onboarding]        TUI: onboarding cold start, tree nav (pages/items + inline edit, deposits, status, ops)

Control
  disable | enable                            Temporarily disable / re-enable the plugin
  daemon start|stop|status                    Manage the local daemon (one per project directory)
  version | help

Common options: --json  --cwd DIR  --codex-home DIR  --gemini-home DIR  --claude-home DIR  --target <codex|antigravity|claude|all|auto>
Project data: <project>/.smemory/ (config.yaml, memory.db, runtime/)
Global home: $SMARTER_MEMORY_HOME (default ~/.smarter-memory: manifest, disabled flag, skill backups)
LLM modes: SMARTER_MEMORY_LLM=codex|agy|claude|mock|auto
`;

function printStatus(s: StatusResult): void {
  console.log(`Daemon: pid=${s.daemon.pid} uptime=${Math.round(s.daemon.uptime_ms / 1000)}s queued_jobs=${s.daemon.queued_jobs} idle_timeout=${s.daemon.idle_timeout_ms}ms`);
  console.log(`LLM channel: ${s.llm.mode}`);
  console.log(`Project: ${s.project.name} (${s.project.project_key}) → ${s.project.roots.join(', ')}`);
  console.log(`Config: ${s.config_source}`);
  console.log(`Totals: active=${s.totals.active} invalidated=${s.totals.invalidated} revisions=${s.totals.revisions}`);
  if (s.dream) {
    const mdState = s.dream.memory_md_exists
      ? `${s.dream.memory_md_path}${s.dream.last_run_at ? ` (last_run=${s.dream.last_run_at}, rev=${s.dream.last_revision_id ?? '?'})` : ''}`
      : 'not generated';
    const pinnedState = s.dream.pinned_md_exists ? 'yes' : 'no';
    const wikiState =
      s.dream.wiki_pages.length > 0
        ? `${s.dream.wiki_pages.length} [${s.dream.wiki_pages.map((w) => w.slug).join(', ')}]`
        : '0';
    console.log(`L3 MEMORY.md: ${mdState}  PINNED.md=${pinnedState}  auto=${s.dream.auto_enabled ? 'on' : 'off'}`);
    console.log(`L2 wiki: ${wikiState}`);
  }
  console.log('\nPages:');
  for (const c of s.catalog) {
    console.log(`  ${c.page.padEnd(12)} ${c.title}  active=${c.count}  fields=[${c.fields.join(', ')}]`);
  }
  const m = s.metrics;
  console.log('\nMetering');
  console.log(`  llm_calls=${m.llm_calls} tokens_in=${m.llm_tokens_in} tokens_out=${m.llm_tokens_out}`);
  console.log(`  hooks=${m.hooks} (hits=${m.hook_hits}) searches=${m.searches} deposits=${m.deposits} skipped=${m.deposit_skipped}`);
  console.log(`  mutations=${m.mutations}`);
}

function printBootstrap(r: BootstrapResult): void {
  console.log(`Project: ${r.project.name} (${r.project.project_key})`);
  console.log(`Sessions: selected=${r.sessions_selected} processed=${r.sessions_processed} skipped=${r.sessions_skipped.length}`);
  for (const s of r.sessions_skipped) console.log(`  - skipped ${s.session_id}: ${s.reason}`);
  for (const s of r.stage1) {
    console.log(`  stage1 ${s.session_id}: ${s.original_chars} → ${s.kept_chars} chars (reduction ${(s.reduction_ratio * 100).toFixed(1)}%)`);
  }
  for (const pg of r.pages) {
    if (!pg.signal_active) {
      console.log(`  [${pg.page}] no signal → skipped (0 LLM)`);
      continue;
    }
    const nodes = pg.error
      ? 'extract:error'
      : pg.nodes.map((n) => (n.skipped ? `${n.name}:skip` : `${n.name}(${n.op_count ?? 0} ops)`)).join(' → ');
    console.log(
      `  [${pg.page}] ${nodes} | created=${pg.applied.created} updated=${pg.applied.updated} invalidated=${pg.applied.invalidated} skipped=${pg.applied.skipped} guards=${pg.guards.length} tokens=${pg.tokens_in}/${pg.tokens_out}`,
    );
    if (pg.error) console.log(`      error: ${pg.error}`);
    for (const g of pg.guards) console.log(`      guard: ${g}`);
  }
  const t = r.totals;
  const errPart = t.errors ? ` errors=${t.errors}` : '';
  console.log(`Totals: created=${t.created} updated=${t.updated} invalidated=${t.invalidated} skipped=${t.skipped} guards=${t.guards}${errPart} llm_calls=${t.llm_calls} tokens=${t.tokens_in}/${t.tokens_out}`);
  if (r.note) console.log(`Note: ${r.note}`);
}

function printItems(items: ItemRecord[]): void {
  if (!items.length) {
    console.log('(no items)');
    return;
  }
  for (const it of items) {
    const status = it.status === 'active' ? '' : ' [invalidated]';
    const prot = it.protection > 0 ? ` [protected:${it.protection}]` : '';
    console.log(`${it.id}  [${it.page}]${status}${prot}  ${it.title}`);
    for (const [k, v] of Object.entries(it.fields)) {
      console.log(`    ${k}: ${v.replace(/\n/g, '\n      ')}`);
    }
    console.log(`    updated=${iso(it.updated_at)} v${it.version}`);
  }
}

function printSearch(r: SearchResult): void {
  console.log(`page=${r.page} results=${r.result_count} candidates=${r.candidate_count} latency=${r.latency_ms}ms`);
  if (!r.items.length) {
    console.log('无相关记忆。');
    return;
  }
  for (const it of r.items) {
    console.log(`\n${it.id} [${it.page}] ${it.title} (score=${it.score})`);
    for (const [k, v] of Object.entries(it.fields)) {
      console.log(`  ${k}: ${v.replace(/\n/g, '\n    ')}`);
    }
    console.log(`  updated=${iso(it.updated_at)}`);
  }
}

function cmdInit(cfg: AppConfig, p: Parsed): void {
  const created = ensureProjectConfig(cfg.projectRoot);
  const loaded = loadMemoryConfig(cfg.projectRoot);
  if (!loaded.ok) throw new Error(loaded.error);
  const file = memoryConfigPath(cfg.projectRoot);
  if (flagBool(p, 'json')) {
    printJson({ project_root: cfg.projectRoot, config_path: file, created, source: loaded.source, pages: loaded.config.pages.map((x) => x.id) });
    return;
  }
  console.log(`${created ? 'Created' : 'Kept existing'} ${file}`);
  console.log(`Project root: ${cfg.projectRoot}`);
  console.log(`Pages (${loaded.config.pages.length}):`);
  for (const pg of loaded.config.pages) {
    console.log(`  ${pg.id.padEnd(12)} ${pg.title} — fields: ${pg.fields.map((f) => f.name).join(', ')}`);
  }
}

function parseTarget(raw: string | undefined): InstallTarget | undefined {
  if (!raw) return undefined;
  const t = raw.toLowerCase();
  if (t === 'codex' || t === 'antigravity' || t === 'claude' || t === 'all' || t === 'auto') return t;
  throw new Error(`Invalid --target value: ${raw} (expected codex | antigravity | claude | all | auto)`);
}

function cmdInstall(cfg: AppConfig, p: Parsed): void {
  const res = install(cfg, {
    target: parseTarget(flagStr(p, 'target')),
    codexHome: flagStr(p, 'codex-home'),
    geminiHome: flagStr(p, 'gemini-home'),
    claudeHome: flagStr(p, 'claude-home'),
    noAgentsMd: flagBool(p, 'no-agents-md'),
    dryRun: flagBool(p, 'dry-run'),
  });
  if (flagBool(p, 'json')) {
    printJson(res);
    return;
  }
  const prefix = res.dryRun ? '[dry-run] ' : '';
  if (res.targets.includes('codex')) {
    console.log(`${prefix}Installed Smarter Memory hook into ${res.hooksPath}`);
    console.log(`  events: ${res.hooksAdded.join(', ')}`);
    console.log(`${prefix}MCP server block ${res.configBlockAdded ? 'written to' : 'updated in'} ${res.configPath}`);
    if (res.agentsMdUpdated && res.agentsMdPath) {
      console.log(`${prefix}Shallow recall block written to ${res.agentsMdPath}`);
    }
    if (res.skills.length) {
      for (const s of res.skills) {
        console.log(`${prefix}Codex skill ${res.dryRun ? 'will be written to' : 'written to'} ${s.path}${s.existed ? ' (existing skill backed up in manifest)' : ''}`);
      }
    } else {
      console.log('Codex skill: bundled skill files not found — skipped');
    }
    if (!res.dryRun) {
      console.log('  note: Codex requires you to trust new hooks once (run `codex`, then `/hooks`).');
    }
  }
  if (res.antigravity) {
    console.log(`${prefix}Antigravity plugin ${res.dryRun ? 'will be written to' : 'written to'} ${res.antigravity.pluginDir}`);
    console.log(`  files: ${res.antigravity.filesWritten.length}`);
    if (!res.dryRun) {
      console.log('  note: Reload/restart Antigravity session to pick up the plugin and MCP tools.');
    }
  }
  if (res.claude) {
    console.log(`${prefix}Claude Code plugin ${res.dryRun ? 'will be written to' : 'written to'} ${res.claude.pluginDir}`);
    console.log(`  files: ${res.claude.filesWritten.length}`);
    if (res.claude.claudeMdUpdated && res.claude.claudeMdPath) {
      console.log(`${prefix}Shallow recall block written to ${res.claude.claudeMdPath}`);
    }
    if (!res.dryRun) {
      console.log('  note: Start a new Claude Code session (or run /reload-plugins) to pick up the plugin and MCP tools.');
    }
  }
  if (!res.dryRun) {
    console.log(`  manifest: ${res.manifestPath}`);
  }
}

function cmdUninstall(cfg: AppConfig, p: Parsed): void {
  const res = uninstall(cfg, {
    target: parseTarget(flagStr(p, 'target')),
    codexHome: flagStr(p, 'codex-home'),
    geminiHome: flagStr(p, 'gemini-home'),
    claudeHome: flagStr(p, 'claude-home'),
  });
  if (flagBool(p, 'json')) printJson(res);
  else {
    if (res.targets.includes('codex')) {
      console.log(`Uninstalled Codex integration from ${res.codexHome}`);
      console.log(`  hooks removed: ${res.hooksRemoved}${res.hooksFileDeleted ? ' (hooks.json deleted)' : ''}`);
      console.log(`  mcp block removed: ${res.configBlockRemoved}${res.configFileDeleted ? ' (config.toml deleted)' : ''}`);
      if (res.agentsMdRemoved) {
        console.log(`  AGENTS.md block removed: ${res.agentsMdPath}${res.agentsMdFileDeleted ? ' (AGENTS.md deleted)' : ''}`);
      }
      for (const s of res.skills) {
        if (s.removed) console.log(`  skill removed: ${s.path}`);
        else if (s.restored) console.log(`  skill restored (pre-existing file): ${s.path}`);
        else if (s.preserved) console.log(`  skill preserved (modified or unmanaged): ${s.path}`);
      }
    }
    if (res.antigravity) {
      console.log(`Uninstalled Antigravity plugin from ${res.antigravity.pluginDir}`);
      console.log(`  files removed: ${res.antigravity.filesRemoved.length}${res.antigravity.pluginDirRemoved ? ' (plugin dir deleted)' : ''}`);
      if (res.antigravity.filesPreserved.length) {
        console.log(`  files preserved (modified): ${res.antigravity.filesPreserved.join(', ')}`);
      }
    }
    if (res.claude) {
      console.log(`Uninstalled Claude Code plugin from ${res.claude.pluginDir}`);
      console.log(`  files removed: ${res.claude.filesRemoved.length}${res.claude.pluginDirRemoved ? ' (plugin dir deleted)' : ''}`);
      if (res.claude.filesPreserved.length) {
        console.log(`  files preserved (modified): ${res.claude.filesPreserved.join(', ')}`);
      }
      if (res.claude.claudeMdRemoved) {
        console.log(`  CLAUDE.md block removed: ${res.claude.claudeMdPath}${res.claude.claudeMdFileDeleted ? ' (CLAUDE.md deleted)' : ''}`);
      }
    }
    console.log(`  manifest removed: ${res.manifestRemoved}`);
  }
  void callDaemon(cfg, 'shutdown', {}, { autoStart: false, timeoutMs: 1500 }).catch(() => undefined);
}

async function cmdStatus(cfg: AppConfig, p: Parsed): Promise<void> {
  const s = await callDaemon<StatusResult>(cfg, 'status', {}, { timeoutMs: 15000 });
  if (flagBool(p, 'json')) printJson(s);
  else printStatus(s);
}

async function cmdPages(cfg: AppConfig, p: Parsed): Promise<void> {
  const r = await callDaemon<{ project_key: string; config_source: string; pages: Array<{ page: string; title: string; description: string; fields: string[]; count: number }> }>(
    cfg,
    'pages',
    {},
    { timeoutMs: 15000 },
  );
  if (flagBool(p, 'json')) {
    printJson(r);
    return;
  }
  console.log(`Project ${r.project_key} — config: ${r.config_source}`);
  for (const c of r.pages) {
    console.log(`\n[${c.page}] ${c.title}  (active=${c.count}, fields: ${c.fields.join(', ')})`);
    console.log(`  ${c.description}`);
  }
}

async function cmdBootstrap(cfg: AppConfig, p: Parsed): Promise<void> {
  const k = flagStr(p, 'k') ? Number(flagStr(p, 'k')) : cfg.defaultK;
  const sessionId = flagStr(p, 'session');
  const r = await callDaemon<BootstrapResult>(
    cfg,
    'bootstrap',
    { k, session_id: sessionId, cwd: cfg.projectRoot },
    { timeoutMs: 600_000 },
  );
  if (flagBool(p, 'json')) printJson(r);
  else printBootstrap(r);
}

function printDream(r: DreamResult): void {
  const state = r.skipped
    ? `skipped (${r.skip_reason ?? 'unknown'})`
    : r.dry_run
      ? 'dry-run (not written)'
      : r.written
        ? 'written'
        : 'not written';
  console.log(`Project: ${r.project_name} (${r.project_key})`);
  console.log(`Dream L3 MEMORY.md: ${state}`);
  console.log(`Path: ${r.memory_md_path}`);
  console.log(`Size: ${r.guard.line_count} lines, ${r.guard.char_count} chars (rev=${r.last_revision_id})`);
  console.log(
    `Inputs: active=${r.input_counts.active} (human=${r.input_counts.protected_human}, agent=${r.input_counts.protected_agent}) invalidated=${r.input_counts.invalidated} pinned=${r.input_counts.has_pinned ? 'yes' : 'no'} previous=${r.input_counts.had_previous ? 'yes' : 'no'}`,
  );
  console.log(
    `L2 wiki: active=${r.active_wiki_pages.length}${r.active_wiki_pages.length ? ` [${r.active_wiki_pages.map((w) => w.slug).join(', ')}]` : ''} dir=${r.wiki_dir}`,
  );
  if (r.wiki_ops.length > 0) {
    for (const op of r.wiki_ops) {
      const flag = r.dry_run ? 'preview' : op.applied ? 'applied' : 'skipped';
      console.log(`  wiki ${op.action} ${op.slug} (${flag}, ${op.line_count} lines, ${op.char_count} chars) — ${op.title}`);
    }
  }
  console.log(`Tokens: in=${r.tokens_in} out=${r.tokens_out} duration=${r.duration_ms}ms`);
  if (r.summary) console.log(`Summary: ${r.summary}`);
  if (r.guard.warnings.length > 0) {
    console.log(`Guard warnings (${r.guard.warnings.length}):`);
    for (const w of r.guard.warnings) console.log(`  - ${w}`);
  }
  if (r.dry_run && r.memory_md) {
    console.log('\n--- MEMORY.md preview ---');
    console.log(r.memory_md);
    console.log('--- end preview ---');
  }
  if (r.dry_run) {
    for (const op of r.wiki_ops) {
      if (op.action === 'upsert' && op.content) {
        console.log(`\n--- wiki/${op.slug}.md preview ---`);
        console.log(op.content);
        console.log(`--- end wiki/${op.slug}.md preview ---`);
      }
    }
  }
}

async function cmdDream(cfg: AppConfig, p: Parsed): Promise<void> {
  const r = await callDaemon<DreamResult>(
    cfg,
    'dream',
    {
      cwd: cfg.projectRoot,
      dry_run: flagBool(p, 'dry-run'),
      force: flagBool(p, 'force'),
    },
    { timeoutMs: 300_000 },
  );
  if (flagBool(p, 'json')) printJson(r);
  else printDream(r);
}

async function cmdSearch(cfg: AppConfig, p: Parsed): Promise<void> {
  const page = (p.pos[1] ?? flagStr(p, 'page') ?? '').trim();
  const query = p.pos.slice(2).join(' ').trim() || flagStr(p, 'q') || '';
  if (!page || !query) {
    console.error('Usage: smarter-memory search <page> <query...> [--limit N] [--cwd DIR]');
    process.exitCode = 2;
    return;
  }
  const limit = flagStr(p, 'limit') ? Number(flagStr(p, 'limit')) : undefined;
  const r = await callDaemon<SearchResult>(cfg, 'memory_search', { page, query, limit, cwd: cfg.projectRoot }, { timeoutMs: 120_000 });
  if (flagBool(p, 'json')) printJson(r);
  else printSearch(r);
}

async function cmdList(cfg: AppConfig, p: Parsed): Promise<void> {
  const r = await callDaemon<{ project: { name: string; project_key: string }; count: number; items: ItemRecord[] }>(
    cfg,
    'list_items',
    { cwd: cfg.projectRoot, page: flagStr(p, 'page'), all: flagBool(p, 'all') },
    { timeoutMs: 15000 },
  );
  if (flagBool(p, 'json')) {
    printJson(r);
    return;
  }
  console.log(`Project ${r.project.name} (${r.project.project_key}) — ${r.count} item(s)`);
  printItems(r.items);
}

async function cmdShow(cfg: AppConfig, p: Parsed): Promise<void> {
  const id = p.pos[1];
  if (!id) {
    console.error('Usage: smarter-memory show <item_id>');
    process.exitCode = 2;
    return;
  }
  const r = await callDaemon<{ item: ItemRecord; page: { id: string; fields: Array<{ name: string; description?: string }> } | null; revisions: any[] }>(
    cfg,
    'show_item',
    { item_id: id },
    { timeoutMs: 10000 },
  );
  if (flagBool(p, 'json')) {
    printJson(r);
    return;
  }
  printItems([r.item]);
  if (r.page) console.log(`\nPage fields: ${r.page.fields.map((f) => `${f.name}${f.description ? `(${f.description})` : ''}`).join(', ')}`);
  console.log(`\nRevisions (${r.revisions.length}):`);
  for (const rev of r.revisions) {
    console.log(`  #${rev.id} ${rev.action} source=${rev.source}${rev.session_id ? ` session=${rev.session_id}` : ''} @ ${iso(rev.created_at)}${rev.reason ? ` — ${rev.reason}` : ''}`);
  }
}

async function cmdEdit(cfg: AppConfig, p: Parsed): Promise<void> {
  const id = p.pos[1];
  const title = flagStr(p, 'title');
  const fieldsRaw = flagStr(p, 'fields');
  if (!id || (!title && !fieldsRaw)) {
    console.error('Usage: smarter-memory edit <item_id> [--title T] [--fields JSON] [--reason R]');
    process.exitCode = 2;
    return;
  }
  let fields: unknown;
  if (fieldsRaw) {
    try {
      fields = JSON.parse(fieldsRaw);
    } catch {
      console.error('--fields must be valid JSON object, e.g. \'{"rule":"..."}\'');
      process.exitCode = 2;
      return;
    }
  }
  const r = await callDaemon(
    cfg,
    'memory_edit',
    { id, title, fields, reason: flagStr(p, 'reason') ?? 'manual edit', actor: 'human', cwd: cfg.projectRoot },
    { timeoutMs: 20000 },
  );
  if (flagBool(p, 'json')) printJson(r);
  else console.log('Updated:', JSON.stringify(r, null, 2));
}

async function cmdClear(cfg: AppConfig, p: Parsed): Promise<void> {
  if (!flagBool(p, 'yes')) {
    console.error('This clears all memory for the current project. Re-run with --yes to confirm.');
    process.exitCode = 2;
    return;
  }
  const r = await callDaemon(cfg, 'clear_project', { cwd: cfg.projectRoot }, { timeoutMs: 15000 });
  if (flagBool(p, 'json')) printJson(r);
  else console.log(`Cleared project memory:`, JSON.stringify(r));
}

function cmdDisable(cfg: AppConfig, p: Parsed): void {
  ensureDir(cfg.home);
  atomicWriteFileSync(cfg.disableFlagPath, `${iso(Date.now())}\n`);
  void callDaemon(cfg, 'shutdown', {}, { autoStart: false, timeoutMs: 1000 }).catch(() => undefined);
  if (flagBool(p, 'json')) printJson({ disabled: true });
  else console.log('Smarter Memory disabled. Hooks stay installed but exit silently; run `smarter-memory enable` to re-enable.');
}

function cmdEnable(cfg: AppConfig, p: Parsed): void {
  try {
    fs.unlinkSync(cfg.disableFlagPath);
  } catch {
    /* already enabled */
  }
  if (flagBool(p, 'json')) printJson({ disabled: false });
  else console.log('Smarter Memory enabled.');
}

async function cmdDoctor(cfg: AppConfig, p: Parsed): Promise<void> {
  const checks = await collectDoctorChecks(cfg, {
    codexHome: flagStr(p, 'codex-home'),
    geminiHome: flagStr(p, 'gemini-home'),
    claudeHome: flagStr(p, 'claude-home'),
    target: parseTarget(flagStr(p, 'target')),
  });
  if (flagBool(p, 'json')) {
    printJson({ checks });
  } else {
    for (const c of checks) console.log(`[${c.status}] ${c.name.padEnd(14)} ${c.detail}`);
  }
  if (checks.some((c) => c.status === 'FAIL')) process.exitCode = 1;
}

async function cmdDaemon(cfg: AppConfig, p: Parsed): Promise<void> {
  const sub = p.pos[1] || 'status';
  if (sub === 'start') {
    const ok = await ensureDaemon(cfg, 5000);
    console.log(ok ? 'daemon started' : 'daemon failed to start');
    if (!ok) process.exitCode = 1;
  } else if (sub === 'stop') {
    await callDaemon(cfg, 'shutdown', {}, { autoStart: false, timeoutMs: 1500 }).catch(() => undefined);
    console.log('daemon stop requested');
  } else {
    const alive = await isDaemonAlive(cfg, 400);
    if (!alive) {
      console.log('daemon not running');
      return;
    }
    const ping = await callDaemon<{ pid: number; uptime_ms: number }>(cfg, 'ping', {}, { timeoutMs: 1000 });
    console.log(`daemon running pid=${ping.pid} uptime=${Math.round(ping.uptime_ms / 1000)}s socket=${cfg.socketPath} project=${cfg.projectRoot}`);
  }
}

async function main(): Promise<void> {
  const parsed = parseArgv(process.argv.slice(2));
  const bareInvocation = parsed.pos.length === 0 && !flagBool(parsed, 'version');
  const cmd = parsed.pos[0] || (flagBool(parsed, 'version') ? 'version' : 'help');
  const p: Parsed = parsed;
  const cwd = path.resolve(flagStr(p, 'cwd') || process.cwd());
  const cfg = getConfig({ cwd });

  // Subcommand help must return before any command body can write files or spawn work.
  if (p.flags.help === true || p.flags.h === true) {
    if (cmd === 'setup') console.log(setupHelp(p.pos[1]));
    else console.log(HELP);
    return;
  }

  if (bareInvocation) {
    process.exitCode = await runSetupTerminal({
      cfg,
      entry: 'bare',
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      json: flagBool(p, 'json'),
      write: (s) => process.stdout.write(s),
      writeErr: (s) => process.stderr.write(s),
    });
    return;
  }

  switch (cmd) {
    case 'setup': {
      const hasSub = p.pos.length > 1;
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
      if (!hasSub && interactive && !flagBool(p, 'json')) {
        process.exitCode = await runSetupTerminal({
          cfg,
          entry: 'setup',
          isTTY: true,
          write: (s) => process.stdout.write(s),
          writeErr: (s) => process.stderr.write(s),
        });
        return;
      }
      process.exitCode = await runSetupCli(cfg, p.pos.slice(1), { json: flagBool(p, 'json') });
      return;
    }
    case 'init':
      cmdInit(cfg, p);
      return;
    case 'install':
      cmdInstall(cfg, p);
      return;
    case 'uninstall':
      cmdUninstall(cfg, p);
      return;
    case 'status':
      await cmdStatus(cfg, p);
      return;
    case 'pages':
      await cmdPages(cfg, p);
      return;
    case 'bootstrap':
      await cmdBootstrap(cfg, p);
      return;
    case 'dream':
      await cmdDream(cfg, p);
      return;
    case 'search':
      await cmdSearch(cfg, p);
      return;
    case 'list':
      await cmdList(cfg, p);
      return;
    case 'show':
      await cmdShow(cfg, p);
      return;
    case 'edit':
      await cmdEdit(cfg, p);
      return;
    case 'clear':
      await cmdClear(cfg, p);
      return;
    case 'disable':
      cmdDisable(cfg, p);
      return;
    case 'enable':
      cmdEnable(cfg, p);
      return;
    case 'doctor':
      await cmdDoctor(cfg, p);
      return;
    case 'daemon':
      await cmdDaemon(cfg, p);
      return;
    case 'tui':
      process.exitCode = await runTui({
        cfg,
        cwd,
        version: VERSION,
        color: flagBool(p, 'no-color') ? false : undefined,
        resetOnboarding: flagBool(p, 'reset-onboarding'),
      });
      return;
    case 'version':
    case '--version':
    case '-v':
      console.log(VERSION);
      return;
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 2;
  }
}

main().catch((err: any) => {
  console.error(`error: ${String(err?.message ?? err)}`);
  process.exitCode = 1;
});