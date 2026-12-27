import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { antigravityAdapter, antigravityPluginDir } from '../src/adapters/antigravity';
import { getConfig } from '../src/config';
import { install, installStatus, uninstall } from '../src/installer';
import { AgyRunner, buildAgyArgs, INTERNAL_PROMPT_MARKER, parseAgyJson } from '../src/llm/agy-runner';
import { listRecentSessions, resolveProject } from '../src/project-resolver';
import { readTranscript } from '../src/session-reader';
import { cleanupSandbox, makeFakeCli, makeSandbox, runHook, writeSession } from './helpers';

test('antigravity: plugin install (dry-run, real, idempotent), edit preservation, and coexistence with Codex', () => {
  const sb = makeSandbox('agy-install');
  const cfg = getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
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
  assert.deepEqual(res.targets, ['codex', 'antigravity']);
  assert.equal(fs.existsSync(pluginDir), true);

  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'smarter-memory');

  const hooksJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
  assert.ok(Array.isArray(hooksJson['smarter-memory'].Stop), 'Antigravity Stop must be a flat array');
  assert.equal(hooksJson['smarter-memory'].Stop.length, 1);
  assert.equal(hooksJson['smarter-memory'].Stop[0].matcher, undefined, 'no matcher wrapper on flat Stop event');
  assert.match(hooksJson['smarter-memory'].Stop[0].command, /--harness antigravity/);

  const mcpJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
  assert.ok(mcpJson.mcpServers['smarter-memory'].command);
  assert.match(mcpJson.mcpServers['smarter-memory'].args[0], /shell[\\/]mcp\.js$/);

  const rules = fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.ok(rules.includes('memory_pages'));
  assert.ok(rules.includes('smarter-memory-managed-rule'));
  assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'smarter-memory', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'smarter-memory-ops', 'SKILL.md')), true);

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
  assert.equal(fs.existsSync(cfg.manifestPath), true, 'manifest kept while Codex remains installed');
  assert.equal(installStatus(cfg, sb.codexHome, sb.geminiHome).hooksInstalled, true);

  // uninstall Codex cleans up manifest
  const unCodex = uninstall(cfg, { target: 'codex' });
  assert.equal(unCodex.manifestRemoved, true);
  assert.equal(fs.existsSync(cfg.manifestPath), false);
  cleanupSandbox(sb);
});

test('antigravity: hook input parsing, USER_CANCELED skip, and strict {} stdout via subprocess', () => {
  const parsed = antigravityAdapter.parseHookInput('Stop', {
    conversationId: 'conv-123',
    workspacePaths: ['/tmp/ws-a'],
    transcriptPath: '/tmp/ws-a/transcript.jsonl',
    terminationReason: 'NO_TOOL_CALL',
  });
  assert.ok(parsed);
  assert.equal(parsed!.harness, 'antigravity');
  assert.equal(parsed!.payload.session_id, 'conv-123');
  assert.equal(parsed!.payload.cwd, '/tmp/ws-a');
  assert.equal(parsed!.payload.transcript_path, '/tmp/ws-a/transcript.jsonl');
  assert.equal(parsed!.skipEnqueue, undefined);
  assert.equal(antigravityAdapter.formatHookOutput('Stop'), '{}');

  const canceled = antigravityAdapter.parseHookInput('Stop', {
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
    'Stop',
    {
      conversationId: 'conv-int',
      workspacePaths: [sb.projectDir],
      transcriptPath: path.join(sb.root, 't.jsonl'),
      hookEventName: 'Stop',
    },
    { env: { SMARTER_MEMORY_INTERNAL: '1' } },
  );
  assert.equal(internalRes.status, 0);
  assert.deepEqual(JSON.parse(internalRes.stdout), {});

  // USER_CANCELED must emit `{}` without spooling anything.
  const cancelRes = runHook(sb, 'Stop', {
    conversationId: 'conv-cancel',
    workspacePaths: [sb.projectDir],
    transcriptPath: path.join(sb.root, 't.jsonl'),
    terminationReason: 'USER_CANCELED',
  });
  assert.equal(cancelRes.status, 0);
  assert.deepEqual(JSON.parse(cancelRes.stdout), {});
  assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory', 'runtime', 'spool')), false);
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
