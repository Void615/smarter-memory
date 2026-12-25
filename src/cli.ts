#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig, getConfig } from './config';
import { callDaemon, ensureDaemon, isDaemonAlive } from './daemon/client';
import { install, installStatus, uninstall } from './installer';
import { BootstrapResult, StatusResult } from './protocol';
import { CATEGORIES, CATEGORY_META, ItemRecord, SearchResult } from './types';
import { atomicWriteFileSync, ensureDir, iso } from './util';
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

const HELP = `smarter-memory ${VERSION} — local business memory for Codex

Usage: smarter-memory <command> [options]

Setup
  install [--codex-home DIR] [--dry-run]     Register hooks + MCP server in ~/.codex (reversible)
  uninstall [--codex-home DIR]               Remove our hooks / MCP block, restore prior state
  doctor                                      Environment & installation health check

Memory
  bootstrap [--k N] [--cwd DIR]               Cold start from the N most recent Codex sessions (default 5)
  status [--json]                             Daemon status, per-project counts, metering
  list [--category nav|convention|pitfall|recent] [--all] [--cwd DIR] [--json]
  show <item_id> [--json]                     Item + full revision trail
  search <query> [--limit N] [--cwd DIR] [--json]   Three-stage deep pull (same as MCP memory_search)
  mutate <item_id> --action update|invalidate [--title T] [--content C] [--triggers JSON] --reason R
  sync [--cwd DIR]                            Re-read Markdown (human edits are back-filled and locked)
  clear [--cwd DIR] --yes                     Clear all memory for the current project

Control
  disable | enable                            Temporarily disable / re-enable the plugin
  daemon start|stop|status                    Manage the local daemon
  version | help

Common options: --json  --cwd DIR  --codex-home DIR
Data home: $SMARTER_MEMORY_HOME (default ~/.smarter-memory)
`;

function printStatus(s: StatusResult): void {
  console.log(`Daemon: pid=${s.daemon.pid} uptime=${Math.round(s.daemon.uptime_ms / 1000)}s queued_jobs=${s.daemon.queued_jobs} idle_timeout=${s.daemon.idle_timeout_ms}ms`);
  console.log(`LLM channel: ${s.llm.mode}`);
  console.log(`Totals: active=${s.totals.active} invalidated=${s.totals.invalidated} revisions=${s.totals.revisions}`);
  for (const p of s.projects) {
    console.log(`\nProject ${p.name} (${p.project_key})`);
    if (p.roots.length) console.log(`  roots: ${p.roots.join(', ')}`);
    for (const c of CATEGORIES) {
      const n = p.counts[c] ?? { active: 0, invalidated: 0 };
      console.log(`  ${CATEGORY_META[c].index} ${CATEGORY_META[c].title}: active=${n.active} invalidated=${n.invalidated}`);
    }
    if (p.markdown_files.length) console.log(`  markdown: ${p.markdown_files[0].replace(/\/[^/]+$/, '')}/`);
  }
  const m = s.metrics;
  console.log('\nMetering');
  console.log(`  llm_calls=${m.llm_calls} tokens_in=${m.llm_tokens_in} tokens_out=${m.llm_tokens_out}`);
  console.log(`  hooks=${m.hooks} (hits=${m.hook_hits}) searches=${m.searches} deposits=${m.deposits} skipped=${m.deposit_skipped}`);
  console.log(`  mutations=${m.mutations} markdown_human_edits=${m.markdown_human_edits}`);
}

function printBootstrap(r: BootstrapResult): void {
  console.log(`Project: ${r.project.name} (${r.project.project_key})`);
  console.log(`Sessions: selected=${r.sessions_selected} processed=${r.sessions_processed} skipped=${r.sessions_skipped.length}`);
  for (const s of r.sessions_skipped) console.log(`  - skipped ${s.session_id}: ${s.reason}`);
  for (const s of r.stage1) {
    console.log(`  stage1 ${s.session_id}: ${s.original_chars} → ${s.kept_chars} chars (reduction ${(s.reduction_ratio * 100).toFixed(1)}%)`);
  }
  for (const c of r.categories) {
    if (!c.signal_active) {
      console.log(`  [${c.category}] no signal → skipped (0 LLM)`);
      continue;
    }
    const nodes = c.nodes.map((n) => (n.skipped ? `${n.name}:skip` : `${n.name}(${n.op_count ?? 0} ops)`)).join(' → ');
    console.log(
      `  [${c.category}] ${nodes} | created=${c.applied.created} updated=${c.applied.updated} invalidated=${c.applied.invalidated} skipped=${c.applied.skipped} guards=${c.guards.length} tokens=${c.tokens_in}/${c.tokens_out}`,
    );
    for (const g of c.guards) console.log(`      guard: ${g}`);
  }
  const t = r.totals;
  console.log(`Totals: created=${t.created} updated=${t.updated} invalidated=${t.invalidated} skipped=${t.skipped} guards=${t.guards} llm_calls=${t.llm_calls} tokens=${t.tokens_in}/${t.tokens_out}`);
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
    console.log(`${it.id}  ${CATEGORY_META[it.category].shortLabel}${status}${prot}  ${it.title}`);
    console.log(`    ${it.content.replace(/\n/g, '\n    ')}`);
    console.log(`    updated=${iso(it.updated_at)} v${it.version}`);
  }
}

function printSearch(r: SearchResult): void {
  console.log(`strategy=${r.strategy} results=${r.result_count} candidates=${r.candidate_count} routed=${r.routed_categories.join(',')}`);
  if (!r.items.length) {
    console.log('无相关记忆。');
    return;
  }
  for (const it of r.items) {
    const rel = it.relevance !== undefined ? ` relevance=${it.relevance}` : '';
    console.log(`\n${it.id} [${CATEGORY_META[it.category].shortLabel}] ${it.title}${rel}`);
    console.log(`  ${it.content}`);
    const src = it.sources[0];
    if (src) console.log(`  source: ${src.source}${src.session_id ? ` session=${src.session_id}` : ''} @ ${iso(src.created_at)}`);
  }
  console.log(`\ntokens=${r.tokens.input}/${r.tokens.output} latency=${r.latency_ms}ms`);
}

function cmdInstall(cfg: AppConfig, p: Parsed): void {
  const res = install(cfg, { codexHome: flagStr(p, 'codex-home'), dryRun: flagBool(p, 'dry-run') });
  if (flagBool(p, 'json')) {
    printJson(res);
    return;
  }
  console.log(`${res.dryRun ? '[dry-run] ' : ''}Installed Smarter Memory hooks into ${res.hooksPath}`);
  console.log(`  events: ${res.hooksAdded.join(', ')}`);
  console.log(`${res.dryRun ? '[dry-run] ' : ''}MCP server block ${res.configBlockAdded ? 'written to' : 'updated in'} ${res.configPath}`);
  if (!res.dryRun) {
    console.log(`  manifest: ${res.manifestPath}`);
    console.log('  note: Codex requires you to trust new hooks once (run `codex`, then `/hooks`).');
  }
}

function cmdUninstall(cfg: AppConfig, p: Parsed): void {
  const codexHome = flagStr(p, 'codex-home');
  const res = uninstall(cfg, { codexHome });
  if (flagBool(p, 'json')) printJson(res);
  else {
    console.log(`Uninstalled from ${res.codexHome}`);
    console.log(`  hooks removed: ${res.hooksRemoved}${res.hooksFileDeleted ? ' (hooks.json deleted)' : ''}`);
    console.log(`  mcp block removed: ${res.configBlockRemoved}${res.configFileDeleted ? ' (config.toml deleted)' : ''}`);
    console.log(`  manifest removed: ${res.manifestRemoved}`);
  }
  void callDaemon(cfg, 'shutdown', {}, { autoStart: false, timeoutMs: 1500 }).catch(() => undefined);
}

async function cmdStatus(cfg: AppConfig, p: Parsed): Promise<void> {
  const s = await callDaemon<StatusResult>(cfg, 'status', {}, { timeoutMs: 15000 });
  if (flagBool(p, 'json')) printJson(s);
  else printStatus(s);
}

async function cmdBootstrap(cfg: AppConfig, p: Parsed): Promise<void> {
  const k = flagStr(p, 'k') ? Number(flagStr(p, 'k')) : cfg.defaultK;
  const cwd = path.resolve(flagStr(p, 'cwd') || process.cwd());
  const sessionId = flagStr(p, 'session');
  const r = await callDaemon<BootstrapResult>(
    cfg,
    'bootstrap',
    { k, cwd, session_id: sessionId },
    { timeoutMs: 600_000 },
  );
  if (flagBool(p, 'json')) printJson(r);
  else printBootstrap(r);
}

async function cmdSearch(cfg: AppConfig, p: Parsed): Promise<void> {
  const query = p.pos.slice(1).join(' ').trim() || flagStr(p, 'q') || '';
  if (!query) {
    console.error('Usage: smarter-memory search <query> [--limit N] [--cwd DIR]');
    process.exitCode = 2;
    return;
  }
  const cwd = path.resolve(flagStr(p, 'cwd') || process.cwd());
  const limit = flagStr(p, 'limit') ? Number(flagStr(p, 'limit')) : undefined;
  const r = await callDaemon<SearchResult>(cfg, 'memory_search', { query, limit, cwd }, { timeoutMs: 120_000 });
  if (flagBool(p, 'json')) printJson(r);
  else printSearch(r);
}

async function cmdList(cfg: AppConfig, p: Parsed): Promise<void> {
  const cwd = path.resolve(flagStr(p, 'cwd') || process.cwd());
  const r = await callDaemon<{ project: { name: string; project_key: string }; count: number; items: ItemRecord[] }>(
    cfg,
    'list_items',
    { cwd, category: flagStr(p, 'category'), all: flagBool(p, 'all') },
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
  const r = await callDaemon<{ item: ItemRecord; revisions: any[] }>(cfg, 'show_item', { item_id: id }, { timeoutMs: 10000 });
  if (flagBool(p, 'json')) {
    printJson(r);
    return;
  }
  printItems([r.item]);
  console.log(`\nRevisions (${r.revisions.length}):`);
  for (const rev of r.revisions) {
    console.log(`  #${rev.id} ${rev.action} source=${rev.source}${rev.session_id ? ` session=${rev.session_id}` : ''} @ ${iso(rev.created_at)}${rev.reason ? ` — ${rev.reason}` : ''}`);
  }
}

async function cmdMutate(cfg: AppConfig, p: Parsed): Promise<void> {
  const id = p.pos[1];
  const action = flagStr(p, 'action');
  const reason = flagStr(p, 'reason');
  if (!id || !action || !reason) {
    console.error('Usage: smarter-memory mutate <item_id> --action update|invalidate --reason R [--title T] [--content C] [--triggers JSON]');
    process.exitCode = 2;
    return;
  }
  let triggers: unknown;
  if (flagStr(p, 'triggers')) {
    try {
      triggers = JSON.parse(flagStr(p, 'triggers')!);
    } catch {
      console.error('--triggers must be valid JSON');
      process.exitCode = 2;
      return;
    }
  }
  const r = await callDaemon(
    cfg,
    'memory_mutate',
    {
      item_id: id,
      action,
      reason,
      title: flagStr(p, 'title'),
      content: flagStr(p, 'content'),
      triggers,
      actor: 'human',
      cwd: path.resolve(flagStr(p, 'cwd') || process.cwd()),
    },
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
  const cwd = path.resolve(flagStr(p, 'cwd') || process.cwd());
  const r = await callDaemon(cfg, 'clear_project', { cwd }, { timeoutMs: 15000 });
  if (flagBool(p, 'json')) printJson(r);
  else console.log(`Cleared project memory:`, JSON.stringify(r));
}

async function cmdSync(cfg: AppConfig, p: Parsed): Promise<void> {
  const cwd = path.resolve(flagStr(p, 'cwd') || process.cwd());
  const r = await callDaemon(cfg, 'sync_markdown', { cwd }, { timeoutMs: 15000 });
  if (flagBool(p, 'json')) printJson(r);
  else console.log('Markdown synced:', JSON.stringify((r as any).sync));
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
  const checks: Array<{ name: string; status: 'PASS' | 'WARN' | 'FAIL'; detail: string }> = [];
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number(process.versions.node.split('.')[1] ?? 0);
  checks.push({
    name: 'node_version',
    status: major > 22 || (major === 22 && minor >= 5) ? 'PASS' : 'FAIL',
    detail: `node ${process.versions.node} (need >= 22.5)`,
  });
  try {
    const db = new DatabaseSync(':memory:');
    db.close();
    checks.push({ name: 'node_sqlite', status: 'PASS', detail: 'node:sqlite available' });
  } catch (e: any) {
    checks.push({ name: 'node_sqlite', status: 'FAIL', detail: String(e?.message ?? e) });
  }
  const ver = spawnSync(cfg.codexBin, ['--version'], { encoding: 'utf8', timeout: 8000 });
  const verLine = `${ver.stdout ?? ''}\n${ver.stderr ?? ''}`
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('WARNING'))
    .pop();
  checks.push({
    name: 'codex_binary',
    status: ver.status === 0 ? 'PASS' : 'WARN',
    detail: ver.status === 0 ? verLine || 'codex found' : `codex not runnable (${cfg.codexBin}) — set SMARTER_MEMORY_LLM=mock for offline use`,
  });
  if (ver.status === 0) {
    const login = spawnSync(cfg.codexBin, ['login', 'status'], { encoding: 'utf8', timeout: 8000 });
    const out = `${login.stdout ?? ''}${login.stderr ?? ''}`;
    const loggedIn = /logged in/i.test(out) && !/not logged in/i.test(out);
    checks.push({
      name: 'codex_login',
      status: loggedIn ? 'PASS' : 'WARN',
      detail: loggedIn ? 'codex is logged in (real codex exec channel available)' : 'codex not logged in — LLM channel will fail until login or SMARTER_MEMORY_LLM=mock',
    });
  }
  try {
    ensureDir(cfg.home);
    fs.accessSync(cfg.home, fs.constants.W_OK);
    checks.push({ name: 'data_home', status: 'PASS', detail: `${cfg.home} writable` });
  } catch (e: any) {
    checks.push({ name: 'data_home', status: 'FAIL', detail: String(e?.message ?? e) });
  }
  const st = installStatus(cfg, flagStr(p, 'codex-home'));
  checks.push({
    name: 'hooks',
    status: st.hooksInstalled ? 'PASS' : 'WARN',
    detail: st.hooksInstalled ? `${st.hookEvents.length} events in ${st.codexHome}/hooks.json` : `not installed in ${st.codexHome}/hooks.json (run \`smarter-memory install\`)`,
  });
  checks.push({
    name: 'mcp',
    status: st.mcpConfigured ? 'PASS' : 'WARN',
    detail: st.mcpConfigured ? `mcp_servers.smarter-memory configured in ${st.codexHome}/config.toml` : 'MCP block not configured',
  });
  const alive = await isDaemonAlive(cfg, 300);
  checks.push({ name: 'daemon', status: alive ? 'PASS' : 'WARN', detail: alive ? `running (socket ${cfg.socketPath})` : 'not running (starts lazily on demand)' });
  checks.push({
    name: 'llm_mode',
    status: 'PASS',
    detail: cfg.llmMode === 'mock' ? 'mock runner (deterministic offline)' : `codex exec (${cfg.codexBin})`,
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
    console.log(`daemon running pid=${ping.pid} uptime=${Math.round(ping.uptime_ms / 1000)}s socket=${cfg.socketPath}`);
  }
}

async function main(): Promise<void> {
  const parsed = parseArgv(process.argv.slice(2));
  const cmd = parsed.pos[0] || 'help';
  const p: Parsed = parsed;
  const cfg = getConfig();

  switch (cmd) {
    case 'install':
      cmdInstall(cfg, p);
      return;
    case 'uninstall':
      cmdUninstall(cfg, p);
      return;
    case 'status':
      await cmdStatus(cfg, p);
      return;
    case 'bootstrap':
      await cmdBootstrap(cfg, p);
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
    case 'mutate':
      await cmdMutate(cfg, p);
      return;
    case 'clear':
      await cmdClear(cfg, p);
      return;
    case 'sync':
      await cmdSync(cfg, p);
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