import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { antigravityAdapter, antigravityPluginDir } from '../src/adapters/antigravity';
import { getConfig } from '../src/config';
import { rawRequest } from '../src/daemon/client';
import { DaemonServer } from '../src/daemon/server';
import { depositSessions } from '../src/deposit/engine';
import { install, installStatus, uninstall } from '../src/installer';
import { AgyRunner, buildAgyArgs, INTERNAL_PROMPT_MARKER, MockRunner, parseAgyJson } from '../src/llm';
import type { LLMRunner } from '../src/llm/runner';
import { killProcessTree } from '../src/platform';
import { listRecentSessions, projectKeyForRoot, resolveProject } from '../src/project-resolver';
import { readTranscript } from '../src/session-reader';
import { Store } from '../src/store/store';
import { sessionKeyOf } from '../src/session-key';
import {
  cleanupSandbox,
  HOOK_JS,
  makeFakeCli,
  makeSandbox,
  MCP_JS,
  runHook,
  writeSession,
} from './helpers';

test('antigravity: plugin install (dry-run, real, idempotent), edit preservation, and coexistence with Codex', () => {
  const sb = makeSandbox('agy-install');
  const cfg = getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
  const pluginDir = antigravityPluginDir(sb.geminiHome);

  // dry-run must not write anything
  const dry = install(cfg, { target: 'antigravity', dryRun: true });
  assert.deepEqual(dry.targets, ['antigravity']);
  assert.equal(dry.antigravity?.dryRun, true);
  assert.equal(fs.existsSync(pluginDir), false);
  assert.ok(dry.antigravity?.preview?.['plugin.json']);
  assert.ok(dry.antigravity?.preview?.['hooks.json']);
  assert.ok(dry.antigravity?.preview?.['mcp_config.json']);
  assert.ok(dry.antigravity?.preview?.['rules/AGENTS.md']);

  // install both harnesses
  const res = install(cfg, { target: 'all' });
  assert.deepEqual(res.targets, ['codex', 'antigravity', 'claude']);
  assert.equal(fs.existsSync(pluginDir), true);

  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'smarter-memory');

  const hooksJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  assert.ok(Array.isArray(hooksJson['smarter-memory'].SessionStart), 'Antigravity SessionStart must be a flat array');
  assert.equal(hooksJson['smarter-memory'].SessionStart.length, 1);
  assert.equal(hooksJson['smarter-memory'].SessionStart[0].matcher, undefined, 'no matcher wrapper on flat SessionStart event');
  assert.match(hooksJson['smarter-memory'].SessionStart[0].command, /--harness antigravity/);

  const mcpJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.ok(mcpJson.mcpServers['smarter-memory'].command);
  assert.match(mcpJson.mcpServers['smarter-memory'].args[0], /shell[\\/]mcp\.js$/);
  assert.deepEqual(mcpJson.mcpServers['smarter-memory'].args.slice(1), ['--harness', 'antigravity']);

  const rules = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(rules.includes('memory_pages'));
  assert.ok(rules.includes('smarter-memory-managed-rule'));
  for (const rel of [
    'SKILL.md',
    'references/onboarding.md',
    'references/configuration.md',
    'references/memory.md',
    'references/troubleshooting.md',
  ]) {
    assert.equal(
      fs.existsSync(path.join(pluginDir, 'skills', 'smarter-memory', rel)),
      true,
      `antigravity plugin carries ${rel}`,
    );
  }
  assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'smarter-memory-ops')), false);

  const st = installStatus(cfg, sb.codexHome, sb.geminiHome);
  assert.equal(st.antigravity.installed, true);
  assert.equal(st.hooksInstalled, true);

  // user-edit one plugin file; uninstall antigravity only must preserve edited file and keep Codex manifest
  const rulesPath = path.join(pluginDir, 'rules', 'AGENTS.md');
  fs.appendFileSync(rulesPath, '\n# local custom rule\n');
  const editedRules = fs.readFileSync(rulesPath, 'utf8');

  const unAgy = uninstall(cfg, { target: 'antigravity' });
  assert.equal(unAgy.antigravity?.filesPreserved.includes(rulesPath), true);
  assert.equal(fs.readFileSync(rulesPath, 'utf8'), editedRules);
  assert.equal(fs.existsSync(path.join(pluginDir, 'hooks.json')), false);
  assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'smarter-memory', 'references', 'onboarding.md')), false);
  assert.equal(fs.existsSync(cfg.manifestPath), true, 'manifest kept while Codex remains installed');
  assert.equal(installStatus(cfg, sb.codexHome, sb.geminiHome).hooksInstalled, true);

  // uninstall Codex keeps the manifest while Claude remains installed
  const unCodex = uninstall(cfg, { target: 'codex' });
  assert.equal(unCodex.manifestRemoved, false);
  assert.equal(fs.existsSync(cfg.manifestPath), true);
  // uninstall Claude removes the last harness and cleans up manifest
  const unClaude = uninstall(cfg, { target: 'claude' });
  assert.equal(unClaude.claude?.manifestRemoved, true);
  assert.equal(fs.existsSync(cfg.manifestPath), false);
  cleanupSandbox(sb);
});

test('antigravity: hook input parsing, legacy Stop skip, and strict {} stdout via subprocess', () => {
  const parsed = antigravityAdapter.parseHookInput('SessionStart', {
    conversationId: 'conv-123',
    workspacePaths: ['/tmp/ws-a'],
    transcriptPath: '/tmp/ws-a/transcript.jsonl',
  });
  assert.ok(parsed);
  assert.equal(parsed!.harness, 'antigravity');
  assert.equal(parsed!.event, 'SessionStart');
  assert.equal(parsed!.payload.session_id, 'conv-123');
  assert.equal(parsed!.payload.cwd, '/tmp/ws-a');
  assert.equal(parsed!.payload.transcript_path, '/tmp/ws-a/transcript.jsonl');
  assert.equal(parsed!.skipEnqueue, undefined);
  assert.equal(antigravityAdapter.formatHookOutput('SessionStart'), '{}');
  assert.equal(antigravityAdapter.formatHookOutput('Stop'), '{}');

  const uriParsed = antigravityAdapter.parseHookInput('SessionStart', {
    conversationId: 'conv-uri',
    workspacePaths: [pathToFileURL(path.resolve('/tmp/ws-uri')).toString()],
    transcriptPath: '/tmp/ws-uri/transcript.jsonl',
  });
  assert.equal(uriParsed?.payload.cwd, path.resolve('/tmp/ws-uri'));

  const legacyStop = antigravityAdapter.parseHookInput('Stop', {
    conversationId: 'conv-old-stop',
    workspacePaths: ['/tmp/ws-a'],
  });
  assert.equal(legacyStop?.skipEnqueue, true);
  assert.equal(legacyStop?.skipReason, 'legacy_stop_ignored');

  const canceled = antigravityAdapter.parseHookInput('SessionStart', {
    conversationId: 'conv-cancel',
    workspacePaths: ['/tmp/ws-a'],
    terminationReason: 'USER_CANCELED',
  });
  assert.equal(canceled?.skipEnqueue, true);
  assert.equal(canceled?.skipReason, 'user_canceled');

  const sb = makeSandbox('agy-hook');
  // Internal call must still emit `{}` for strict protojson parsing.
  const internalRes = runHook(
    sb,
    'SessionStart',
    {
      conversationId: 'conv-int',
      workspacePaths: [sb.projectDir],
      hookEventName: 'SessionStart',
    },
    { env: { SMARTER_MEMORY_INTERNAL: '1' } },
  );
  assert.equal(internalRes.status, 0);
  assert.deepEqual(JSON.parse(internalRes.stdout), {});

  // Legacy Stop must emit `{}` without spooling anything.
  const legacyStopRes = runHook(sb, 'Stop', {
    conversationId: 'conv-legacy-stop',
    workspacePaths: [sb.projectDir],
    transcriptPath: path.join(sb.root, 't.jsonl'),
  });
  assert.equal(legacyStopRes.status, 0);
  assert.deepEqual(JSON.parse(legacyStopRes.stdout), {});
  assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory', 'runtime', 'spool')), false);

  // USER_CANCELED must emit `{}` without spooling anything.
  const cancelRes = runHook(sb, 'SessionStart', {
    conversationId: 'conv-cancel',
    workspacePaths: [sb.projectDir],
    terminationReason: 'USER_CANCELED',
  });
  assert.equal(cancelRes.status, 0);
  assert.deepEqual(JSON.parse(cancelRes.stdout), {});
  assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory', 'runtime', 'spool')), false);

  // SessionStart hook whose cwd points inside the Antigravity plugin dir must NOT create `.smemory/` there.
  const pluginDir = antigravityPluginDir(sb.geminiHome);
  fs.mkdirSync(pluginDir, { recursive: true });
  const pluginDirRes = runHook(sb, 'SessionStart', {
    conversationId: 'conv-plugin-dir',
    workspacePaths: [pluginDir],
  });
  assert.equal(pluginDirRes.status, 0);
  assert.deepEqual(JSON.parse(pluginDirRes.stdout), {});
  assert.equal(fs.existsSync(path.join(pluginDir, '.smemory')), false);
  cleanupSandbox(sb);
});

test('antigravity: transcript parsing handles USER_REQUEST, double-encoded tool_calls, GENERIC output, and skips internal calls', () => {
  const sb = makeSandbox('agy-transcript');
  const file = path.join(sb.root, 'transcript.jsonl');
  const lines = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nFix failing test in src/app.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignored\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: `${INTERNAL_PROMPT_MARKER}\ninternal prompt that must be skipped`,
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      content: 'Running tests now.',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"npm test"', WaitMsBeforeAsync: '5000' } },
        { name: 'read_file', args: { Path: '"/tmp/repo/src/helper.ts"' } },
      ],
    },
    {
      step_index: 3,
      type: 'GENERIC',
      content: 'Command exited with code 1.\n\nCommand output:\nAssertionError: boom at src/app.ts:10',
    },
    {
      step_index: 4,
      type: 'GENERIC',
      content: 'export function helper() {}',
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const events = readTranscript(file);
  assert.deepEqual(events.users, ['Fix failing test in src/app.ts']);
  assert.deepEqual(events.assistants, ['Running tests now.']);
  assert.equal(events.commands.length, 1);
  assert.equal(events.commands[0].command, 'npm test');
  assert.equal(events.commands[0].exit, 1);
  assert.equal(events.commands[0].failed, true);
  assert.match(events.commands[0].output, /AssertionError/);
  assert.ok(events.files.includes('src/app.ts'));
  assert.ok(events.files.some((f) => f.endsWith('src/helper.ts')));
  cleanupSandbox(sb);
});

test('antigravity: listRecentSessions reads conversation_summaries.db and merges with Codex sessions', () => {
  const sb = makeSandbox('agy-sessions');
  const repo = sb.projectDir;
  fs.mkdirSync(path.join(repo, '.smemory'), { recursive: true });

  // Codex session (older)
  const codexFile = writeSession(sb, {
    id: 'codex-1',
    cwd: repo,
    user: 'hello',
    assistant: 'world',
    commands: [],
    files: ['src/index.ts'],
  });
  const older = new Date(Date.now() - 120_000);
  fs.utimesSync(codexFile, older, older);

  // Antigravity DB + transcript files
  const agyDir = path.join(sb.geminiHome, 'antigravity');
  fs.mkdirSync(agyDir, { recursive: true });
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL,
      last_modified_time TEXT NOT NULL,
      app_data_dir TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT ""
    );
  `);
  const mkTranscript = (id: string) => {
    const p = path.join(agyDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }) + '\n');
    return p;
  };
  const validTranscript = mkTranscript('agy-valid');
  mkTranscript('agy-child');
  mkTranscript('agy-internal');
  mkTranscript('agy-other');

  const ins = db.prepare(
    'INSERT INTO conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time, app_data_dir, parent_conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const repoUri = JSON.stringify([pathToFileURL(repo).toString()]);
  const otherUri = JSON.stringify([pathToFileURL(path.join(sb.root, 'other')).toString()]);
  const nowIso = new Date().toISOString();
  ins.run('agy-valid', 'Normal session', 'work', repoUri, nowIso, 'antigravity', '');
  ins.run('agy-child', 'Subagent', 'sub', repoUri, nowIso, 'antigravity', 'agy-valid');
  ins.run('agy-internal', INTERNAL_PROMPT_MARKER, 'internal', repoUri, nowIso, 'antigravity', '');
  ins.run('agy-other', 'Other repo', 'other', otherUri, nowIso, 'antigravity', '');
  db.close();

  const cfg = getConfig({ codexHome: sb.codexHome, geminiHome: sb.geminiHome, cwd: repo });
  const proj = resolveProject({ cwd: repo });
  const agyOnly = antigravityAdapter.listRecentSessions(proj, 10, cfg);
  assert.deepEqual(agyOnly.map((s) => s.session_id), ['agy-valid']);
  assert.equal(agyOnly[0].transcript_path, validTranscript);

  const merged = listRecentSessions(proj, 10, cfg);
  assert.deepEqual(merged.map((s) => s.session_id), ['agy-valid', 'codex-1']);
  cleanupSandbox(sb);
});

test('agy-runner: builds safe CLI args, parses structured output / fallback, and spawns stub with internal guards', async () => {
  const args = buildAgyArgs({
    schemaPath: '/tmp/schema.json',
    prompt: 'hello world',
    timeoutMs: 45_000,
    model: 'gemini-test',
  });
  assert.ok(args.includes('--output-format') && args.includes('json'));
  assert.ok(args.includes('--json-schema') && args.includes('/tmp/schema.json'));
  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.equal(args[args.indexOf('-p') + 1], 'hello world');
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-test');
  assert.equal(args[args.indexOf('--print-timeout') + 1], '45s');

  // structured_output preferred
  const p1 = parseAgyJson(JSON.stringify({ status: 'SUCCESS', response: 'ignored', structured_output: { operations: [] }, usage: { input_tokens: 11, output_tokens: 7 } }));
  assert.deepEqual(p1.json, { operations: [] });
  assert.deepEqual(p1.usage, { input_tokens: 11, output_tokens: 7 });

  // fallback to response JSON text
  const p2 = parseAgyJson(JSON.stringify({ status: 'SUCCESS', response: '```json\n{"operations":[{"op":"create"}]}\n```', usage: { input_tokens: 5, output_tokens: 3 } }));
  assert.deepEqual(p2.json, { operations: [{ op: 'create' }] });

  // error status rejected
  assert.throws(() => parseAgyJson(JSON.stringify({ status: 'ERROR', error: 'boom' })), /ERROR/);

  // spawn fake agy stub
  const sb = makeSandbox('agy-runner');
  const seenEnv = path.join(sb.root, 'seen-env.txt');
  const seenArgs = path.join(sb.root, 'seen-args.txt');
  const stub = makeFakeCli(
    sb.root,
    'fake-agy',
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(seenEnv)}, process.env.SMARTER_MEMORY_INTERNAL || '');
fs.writeFileSync(${JSON.stringify(seenArgs)}, process.argv.slice(2).join('\\n'));
console.log(JSON.stringify({ status: 'SUCCESS', structured_output: { operations: [] }, usage: { input_tokens: 12, output_tokens: 4 } }));
`,
  );
  const cfg = getConfig({ agyBin: stub, agyTimeoutMs: 10_000 });
  const runner = new AgyRunner(cfg);
  const out = await runner.run({
    purpose: 'deposit_extract',
    system: 'sys',
    prompt: 'task prompt',
    outputSchema: { type: 'object' },
  });
  assert.equal(out.channel, 'agy');
  assert.deepEqual(out.json, { operations: [] });
  assert.deepEqual(out.usage, { input_tokens: 12, output_tokens: 4 });
  assert.equal(fs.readFileSync(seenEnv, 'utf8'), '1');
  assert.ok(fs.readFileSync(seenArgs, 'utf8').includes(INTERNAL_PROMPT_MARKER));
  cleanupSandbox(sb);
});

class RawMcpProcess {
  private proc: ReturnType<typeof spawn>;
  private buf = '';
  private nextId = 1;
  private waiters = new Map<number, (msg: any) => void>();
  private stderr = '';
  public rootsProvider: (() => string[]) | null = null;

  constructor(cwd: string, env: NodeJS.ProcessEnv, args: string[] = []) {
    this.proc = spawn(process.execPath, ['--no-warnings', MCP_JS, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stdout!.on('data', (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.method === 'roots/list' && msg.id !== undefined) {
          const roots = (this.rootsProvider ? this.rootsProvider() : []).map((dir) => ({
            uri: pathToFileURL(dir).toString(),
            name: path.basename(dir),
          }));
          this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots } }) + '\n');
          continue;
        }
        if (msg.id !== undefined && this.waiters.has(msg.id)) {
          const w = this.waiters.get(msg.id)!;
          this.waiters.delete(msg.id);
          w(msg);
        }
      }
    });
    this.proc.stderr!.setEncoding('utf8');
    this.proc.stderr!.on('data', (d: string) => (this.stderr += d));
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`mcp timeout: ${method} (stderr=${this.stderr.slice(0, 300)})`));
      }, timeoutMs);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; payload: any; text: string }> {
    const res = await this.request('tools/call', { name, arguments: args });
    if (res.error) throw new Error(`mcp rpc error: ${JSON.stringify(res.error)}`);
    const text: string = res.result?.content?.[0]?.text ?? '';
    let payload: any = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    return { isError: !!res.result?.isError, payload, text };
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin!.end();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        killProcessTree(this.proc);
        resolve();
      }, 1000);
      this.proc.on('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

test('mcp: resolves project via explicit cwd and MCP roots/list while refusing plugin-dir pollution', async () => {
  const sb = makeSandbox('mcp-cwd');
  const pluginDir = antigravityPluginDir(sb.geminiHome);
  const projA = path.join(sb.root, 'proj-a');
  const projB = path.join(sb.root, 'proj-b');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(path.join(projA, '.smemory'), { recursive: true });
  fs.mkdirSync(path.join(projB, '.smemory'), { recursive: true });

  // Seed one active item in projA so we can verify real reads against projA vs projB.
  const storeA = new Store(path.join(projA, '.smemory', 'memory.db'));
  const keyA = projectKeyForRoot(projA);
  storeA.upsertProject({ project_key: keyA, name: 'proj-a', roots: [projA] });
  storeA.createItem({
    project_key: keyA,
    page: 'convention',
    title: 'Use pnpm in proj-a',
    fields: { rule: 'Always use pnpm', scope: 'proj-a', why: 'lockfile' },
    protection: 0,
    source: 'deposit',
  });
  storeA.close();

  const keyB = projectKeyForRoot(projB);
  const mcpEnv: NodeJS.ProcessEnv = { ...sb.env };
  delete mcpEnv.SMARTER_MEMORY_PROJECT;
  delete mcpEnv.SMARTER_MEMORY_SOCKET;

  // 1) Client without roots support, spawned with cwd = pluginDir (Antigravity plugin behavior).
  const mcpNoRoots = new RawMcpProcess(pluginDir, mcpEnv, ['--harness', 'antigravity']);
  try {
    await mcpNoRoots.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    // Calling memory_pages without cwd must fail clearly and NEVER create pluginDir/.smemory.
    const blocked = await mcpNoRoots.callTool('memory_pages', {});
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /plugin\/home directory/);
    assert.equal(fs.existsSync(path.join(pluginDir, '.smemory')), false);

    // Nonexistent cwd must fail and NOT create a bogus directory.
    const missingDir = path.join(sb.root, 'does-not-exist');
    const badCwd = await mcpNoRoots.callTool('memory_pages', { cwd: missingDir });
    assert.equal(badCwd.isError, true);
    assert.equal(fs.existsSync(missingDir), false);

    // Explicit cwd routes cleanly to projA and projB from the same MCP process.
    const pagesA = await mcpNoRoots.callTool('memory_pages', { cwd: projA });
    assert.equal(pagesA.isError, false);
    assert.equal(pagesA.payload.project_key, keyA);
    assert.equal(pagesA.payload.pages.find((p: any) => p.page === 'convention').count, 1);

    const searchA = await mcpNoRoots.callTool('memory_search', { page: 'convention', query: 'pnpm', cwd: projA });
    assert.equal(searchA.isError, false);
    assert.equal(searchA.payload.result_count, 1);

    const pagesB = await mcpNoRoots.callTool('memory_pages', { cwd: projB });
    assert.equal(pagesB.isError, false);
    assert.equal(pagesB.payload.project_key, keyB);
    assert.equal(pagesB.payload.pages.find((p: any) => p.page === 'convention').count, 0);
  } finally {
    await mcpNoRoots.close();
  }

  // 2) Client advertising MCP roots capability: resolves projA automatically and tracks list_changed -> projB.
  const mcpWithRoots = new RawMcpProcess(pluginDir, mcpEnv, ['--harness', 'antigravity']);
  let currentRoots = [projA];
  mcpWithRoots.rootsProvider = () => currentRoots;
  try {
    await mcpWithRoots.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: 't', version: '1' },
    });
    const rA = await mcpWithRoots.callTool('memory_pages', {});
    assert.equal(rA.isError, false);
    assert.equal(rA.payload.project_key, keyA);
    assert.equal(rA.payload.pages.find((p: any) => p.page === 'convention').count, 1);

    currentRoots = [projB];
    mcpWithRoots.notify('notifications/roots/list_changed', {});
    const rB = await mcpWithRoots.callTool('memory_pages', {});
    assert.equal(rB.isError, false);
    assert.equal(rB.payload.project_key, keyB);
    assert.equal(fs.existsSync(path.join(pluginDir, '.smemory')), false);
  } finally {
    await mcpWithRoots.close();
    for (const dir of [projA, projB]) {
      const cfg = getConfig({ cwd: dir, home: sb.home });
      try {
        await rawRequest(cfg.socketPath, 'shutdown', {}, 800);
      } catch {
        /* ignore */
      }
    }
    cleanupSandbox(sb);
  }
});

test('deposit: total failure keeps session retryable and marks daemon job failed; partial failure surfaces page error', async () => {
  const sb = makeSandbox('deposit-err');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome, llmMode: 'mock' });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);

  const sessionPath = writeSession(sb, {
    id: 'sess-fail-1',
    cwd: sb.projectDir,
    user: '约定：所有提交禁止直接 push main，且测试报错 FAILED 时必须先修复',
    assistant: '明白，已确认仓库规则和报错原因。',
    commands: [{ cmd: 'npm test', output: 'AssertionError: boom', exit: 1 }],
    files: ['src/app.ts'],
  });

  // 1) Total failure: every signaled page throws.
  const failingRunner: LLMRunner = {
    name: 'failing',
    async run() {
      throw new Error('401 unauthorized: invalid token');
    },
  };
  const failedSummary = await depositSessions(store, failingRunner, cfg, {
    projectKey: project.project_key,
    sessions: [{ session_id: 'sess-fail-1', transcript_path: sessionPath, cwd: sb.projectDir }],
    kind: 'deposit',
  });
  const signaled = failedSummary.pages.filter((p) => p.signal_active);
  assert.ok(signaled.length >= 2);
  assert.equal(failedSummary.totals.errors, signaled.length);
  assert.equal(failedSummary.note, 'all_pages_failed');
  assert.ok(signaled.every((p) => p.error && p.error.includes('401 unauthorized')));

  // Session hash must NOT be recorded so retrying once LLM recovers works.
  const rawHash = fs.readFileSync(sessionPath);
  const { sha256 } = await import('../src/util');
  assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'sess-fail-1' }), sha256(rawHash)), false);

  // Metrics must distinguish extract:error from extract:skipped and preserve error text.
  const dbCheck = new DatabaseSync(cfg.dbPath, { readOnly: true });
  const depMetric = dbCheck.prepare("SELECT detail FROM metrics WHERE kind = 'deposit' ORDER BY id DESC LIMIT 1").get() as { detail: string };
  dbCheck.close();
  const depDetail = JSON.parse(depMetric.detail);
  assert.equal(depDetail.errors, signaled.length);
  assert.ok(depDetail.pages.every((p: any) => p.nodes.includes('extract:error') && /401 unauthorized/.test(p.error)));

  // 2) Daemon processJob marks total-failure job as status='failed' and logs job_error.
  const daemon = new DaemonServer({ ...cfg, debounceMs: 10 }, store, failingRunner);
  const ok = await daemon.listen();
  assert.equal(ok, true);
  try {
    await rawRequest(cfg.socketPath, 'hook', {
      event: 'SessionStart',
      session_id: 'sess-next-after-fail',
      cwd: sb.projectDir,
    });
    await rawRequest(cfg.socketPath, 'drain', {}, 10_000);
    const recent = await rawRequest<{ jobs: any[] }>(cfg.socketPath, 'recent_jobs', { limit: 5 });
    assert.equal(recent.jobs[0].status, 'failed');
    assert.match(recent.jobs[0].error, /401 unauthorized/);
    assert.ok(recent.jobs[0].result.pages.some((p: any) => p.error && p.error.includes('401 unauthorized')));
    const metrics = await rawRequest<{ job_errors: number }>(cfg.socketPath, 'metrics', {});
    assert.ok(metrics.job_errors >= 1);
    assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'sess-fail-1' }), sha256(rawHash)), false);
  } finally {
    // Close server without process.exit so test runner finishes cleanly.
    (daemon as any).shuttingDown = true;
    if ((daemon as any).idleTimer) clearTimeout((daemon as any).idleTimer);
    (daemon as any).server?.close();
  }

  // 3) Partial failure: one page's reconcile call throws while sibling batched pages succeed -> writes kept, session recorded, error surfaced.
  const { defaultMemoryConfig } = await import('../src/memory-config');
  const baseMemCfg = defaultMemoryConfig();
  const partialCfg = {
    ...baseMemCfg,
    pages: [
      ...baseMemCfg.pages,
      {
        id: 'custom_fail',
        title: '自定义失败页',
        description: '验证部分失败',
        fields: [{ name: 'note' }],
        signals: ['main'],
      },
    ],
  };
  const seeded = store.createItem({
    project_key: project.project_key,
    page: 'custom_fail',
    title: '既有条目',
    fields: { note: '旧值' },
    source: 'test',
  });
  const mock = new MockRunner();
  const partialRunner: LLMRunner = {
    name: 'partial',
    async run(req) {
      if (req.context?.kind === 'l1_batch_extract') {
        const res = await mock.run(req);
        const json = res.json as { operations?: unknown[] };
        json.operations = [
          ...(json.operations ?? []),
          { page: 'custom_fail', op: 'update', item_id: seeded.id, fields: { note: '新值' } },
        ];
        return { ...res, json, raw: JSON.stringify(json) };
      }
      if (req.context?.kind === 'l1_reconcile' && req.context.page.id === 'custom_fail') {
        throw new Error('single page timeout');
      }
      return mock.run(req);
    },
  };
  const partialSummary = await depositSessions(store, partialRunner, cfg, {
    projectKey: project.project_key,
    sessions: [{ session_id: 'sess-fail-1', transcript_path: sessionPath, cwd: sb.projectDir }],
    kind: 'deposit',
    config: partialCfg,
  });
  assert.equal(partialSummary.totals.errors, 1);
  assert.notEqual(partialSummary.note, 'all_pages_failed');
  assert.ok(partialSummary.pages.some((p) => p.error?.includes('single page timeout')));
  assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'sess-fail-1' }), sha256(rawHash)), true);

  store.close();
  cleanupSandbox(sb);
});

test('antigravity: SessionStart hook does not switch the daemon model channel based on host', async () => {
  const sb = makeSandbox('agy-default-llm');
  const stubAgy = makeFakeCli(
    sb.root,
    'fake-agy-default',
    `console.log(JSON.stringify({ status: 'SUCCESS', structured_output: { operations: [] }, usage: { input_tokens: 1, output_tokens: 1 } }));`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env, ...sb.env, SMARTER_MEMORY_AGY_BIN: stubAgy };
  delete env.SMARTER_MEMORY_LLM;

  const { spawnSync } = await import('node:child_process');
  const res = spawnSync(process.execPath, ['--no-warnings', HOOK_JS, 'SessionStart', '--harness', 'antigravity'], {
    input: JSON.stringify({
      conversationId: 'conv-default-llm',
      workspacePaths: [sb.projectDir],
      hookEventName: 'SessionStart',
    }),
    encoding: 'utf8',
    env,
    timeout: 10_000,
  });
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout), {});

  // Wait for lazily spawned daemon and inspect its llm.mode.
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home });
  let status: any = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      status = await rawRequest(cfg.socketPath, 'status', {}, 500);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    assert.ok(status, 'daemon should have been lazily started by Antigravity SessionStart hook');
    assert.equal(status.llm.mode, 'codex');
    assert.equal(status.llm.configured_provider.source, 'legacy');
  } finally {
    try {
      await rawRequest(cfg.socketPath, 'shutdown', {}, 800);
    } catch {
      /* ignore */
    }
    cleanupSandbox(sb);
  }
});
