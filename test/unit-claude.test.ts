import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeAdapter, claudePluginDir, parseClaudeTranscript } from '../src/adapters/claude';
import { getConfig } from '../src/config';
import { collectDoctorChecks } from '../src/doctor';
import { install, installStatus, readSkillBundle, readSkillSource, uninstall } from '../src/installer';
import { buildClaudeArgs, ClaudeRunner, parseClaudeJson } from '../src/llm/claude-runner';
import { listRecentSessions, resolveProject } from '../src/project-resolver';
import { readTranscript } from '../src/session-reader';
import {
  AGENTS_BLOCK_START,
  RECALL_INSTRUCTIONS,
} from '../src/recall-instructions';
import {
  cleanupSandbox,
  HOOK_JS,
  makeFakeCli,
  makeSandbox,
  runCliJson,
  writeJsonl,
  type Sandbox,
} from './helpers';

function cfgFor(sb: Sandbox) {
  return getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
}

test('claude: plugin install (dry-run, real, idempotent), CLAUDE.md block, status/doctor, and uninstall restore', async () => {
  const sb = makeSandbox('claude-install');
  const cfg = cfgFor(sb);
  const pluginDir = claudePluginDir(sb.claudeHome);
  const claudeMd = path.join(sb.claudeHome, 'CLAUDE.md');
  fs.writeFileSync(claudeMd, '# User rules\n');

  // dry-run writes nothing
  const dry = install(cfg, { target: 'claude', dryRun: true });
  assert.deepEqual(dry.targets, ['claude']);
  assert.equal(dry.claude?.dryRun, true);
  assert.equal(fs.existsSync(pluginDir), false);
  assert.ok(dry.claude?.preview?.files['.claude-plugin/plugin.json']);
  assert.ok(dry.claude?.preview?.files['hooks/hooks.json']);
  assert.ok(dry.claude?.preview?.files['.mcp.json']);
  assert.ok(dry.claude?.preview?.files['skills/smarter-memory/SKILL.md']);
  assert.ok(dry.claude?.preview?.files['skills/smarter-memory/references/onboarding.md']);
  assert.ok(dry.claude?.preview?.files['skills/smarter-memory/references/memory.md']);
  assert.match(dry.claude?.preview?.claudeMd ?? '', /# User rules/);
  assert.ok((dry.claude?.preview?.claudeMd ?? '').includes(RECALL_INSTRUCTIONS));

  // real install
  const res = install(cfg, { target: 'claude' });
  assert.equal(fs.existsSync(pluginDir), true);
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'smarter-memory');
  assert.equal(pluginJson.license, 'MIT');

  const hooksJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8'));
  assert.ok(Array.isArray(hooksJson.hooks.SessionStart));
  const hookCmd = hooksJson.hooks.SessionStart[0].hooks[0];
  assert.equal(hookCmd.type, 'command');
  assert.match(hookCmd.command, /SessionStart --harness claude/);

  const mcpJson = JSON.parse(fs.readFileSync(path.join(pluginDir, '.mcp.json'), 'utf8'));
  const server = mcpJson.mcpServers['smarter-memory'];
  assert.ok(server.command);
  assert.match(server.args[0], /shell[\\/]mcp\.js$/);
  assert.deepEqual(server.args.slice(1), ['--harness', 'claude']);

  assert.equal(
    fs.readFileSync(path.join(pluginDir, 'skills', 'smarter-memory', 'SKILL.md'), 'utf8'),
    readSkillSource('smarter-memory'),
  );
  for (const file of readSkillBundle('smarter-memory')) {
    assert.equal(
      fs.readFileSync(path.join(pluginDir, 'skills', 'smarter-memory', file.relPath), 'utf8'),
      file.content,
      `claude plugin carries ${file.relPath}`,
    );
  }
  assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'smarter-memory-ops')), false);

  const mdText = fs.readFileSync(claudeMd, 'utf8');
  assert.match(mdText, /# User rules/);
  assert.ok(mdText.includes('memory_pages'));
  assert.equal(mdText.split(AGENTS_BLOCK_START).length - 1, 1);

  // idempotent reinstall does not duplicate the managed block
  install(cfg, { target: 'claude' });
  assert.equal(fs.readFileSync(claudeMd, 'utf8').split(AGENTS_BLOCK_START).length - 1, 1);

  const st = installStatus(cfg, sb.codexHome, sb.geminiHome, sb.claudeHome);
  assert.equal(st.claude.installed, true);
  assert.equal(st.claude.claudeMdInstalled, true);
  assert.deepEqual(st.claude.missingFiles, []);

  const checks = await collectDoctorChecks(cfg, {
    target: 'claude',
    probeDaemon: false,
    claudeHome: sb.claudeHome,
  });
  const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
  assert.equal(byName.claude_plugin.status, 'PASS');
  assert.equal(byName.claude_md.status, 'PASS');
  assert.ok(byName.claude_binary);

  // user edits a plugin file; uninstall preserves it and restores CLAUDE.md
  const pluginFile = path.join(pluginDir, '.claude-plugin', 'plugin.json');
  fs.appendFileSync(pluginFile, '\n');
  const edited = fs.readFileSync(pluginFile, 'utf8');
  const un = uninstall(cfg, { target: 'claude' });
  assert.equal(un.claude?.filesPreserved.includes(pluginFile), true);
  assert.equal(fs.readFileSync(pluginFile, 'utf8'), edited);
  assert.equal(fs.existsSync(path.join(pluginDir, 'hooks', 'hooks.json')), false);
  assert.equal(un.claude?.claudeMdRemoved, true);
  assert.equal(fs.readFileSync(claudeMd, 'utf8').trimEnd(), '# User rules');
  assert.equal(un.claude?.manifestRemoved, true);
  assert.equal(fs.existsSync(cfg.manifestPath), false);
  cleanupSandbox(sb);

  // fresh Claude home: uninstall deletes the created CLAUDE.md and plugin dir
  const sb2 = makeSandbox('claude-fresh');
  const cfg2 = cfgFor(sb2);
  install(cfg2, { target: 'claude' });
  const un2 = uninstall(cfg2, { target: 'claude' });
  assert.equal(un2.claude?.claudeMdFileDeleted, true);
  assert.equal(fs.existsSync(path.join(sb2.claudeHome, 'CLAUDE.md')), false);
  assert.equal(un2.claude?.pluginDirRemoved, true);
  assert.equal(fs.existsSync(claudePluginDir(sb2.claudeHome)), false);
  cleanupSandbox(sb2);
});

test('claude: coexistence with Codex and Antigravity retains shared manifest until the last harness is uninstalled', () => {
  const sb = makeSandbox('claude-coexist');
  const cfg = cfgFor(sb);
  const all = install(cfg, { target: 'all' });
  assert.deepEqual(all.targets, ['codex', 'antigravity', 'claude']);
  assert.equal(fs.existsSync(claudePluginDir(sb.claudeHome)), true);

  const unClaude = uninstall(cfg, { target: 'claude' });
  assert.equal(unClaude.claude?.manifestRemoved, false);
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.claude, undefined);
  assert.ok(manifest.hooksPath, 'codex manifest fields kept');
  assert.ok(manifest.antigravity, 'antigravity manifest kept');
  cleanupSandbox(sb);
});

test('claude: CLI --target claude --dry-run reports the plugin plan', () => {
  const sb = makeSandbox('claude-cli');
  const res = runCliJson(sb, ['install', '--target', 'claude', '--dry-run']);
  assert.deepEqual(res.targets, ['claude']);
  assert.equal(res.claude.dryRun, true);
  assert.ok(res.claude.preview.files['.claude-plugin/plugin.json']);
  cleanupSandbox(sb);
});

test('claude: hook input parsing, silent zero-injection output, and plugin-dir guard', () => {
  const parsed = claudeAdapter.parseHookInput('SessionStart', {
    session_id: 'sess-1',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/tmp/ws',
    hook_event_name: 'SessionStart',
    source: 'startup',
  });
  assert.ok(parsed);
  assert.equal(parsed!.harness, 'claude');
  assert.equal(parsed!.event, 'SessionStart');
  assert.equal(parsed!.payload.session_id, 'sess-1');
  assert.equal(parsed!.payload.cwd, '/tmp/ws');
  assert.equal(parsed!.payload.transcript_path, '/tmp/t.jsonl');
  assert.equal(parsed!.skipEnqueue, undefined);

  const fromPayload = claudeAdapter.parseHookInput('', {
    session_id: 'sess-2',
    cwd: '/tmp/ws',
    hook_event_name: 'SessionStart',
  });
  assert.equal(fromPayload?.event, 'SessionStart');
  assert.equal(claudeAdapter.formatHookOutput('SessionStart'), '', 'SessionStart stdout must be silent (injected into context)');

  const sb = makeSandbox('claude-hook');
  const internal = spawnSync(process.execPath, ['--no-warnings', HOOK_JS, 'SessionStart', '--harness', 'claude'], {
    input: JSON.stringify({ session_id: 's', cwd: sb.projectDir, hook_event_name: 'SessionStart' }),
    env: { ...process.env, ...sb.env, SMARTER_MEMORY_INTERNAL: '1' },
    cwd: sb.projectDir,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(internal.status, 0);
  assert.equal(internal.stdout, '', 'claude hook must emit no stdout');

  // cwd inside the Claude plugin dir must never create `.smemory/` there
  const pluginDir = claudePluginDir(sb.claudeHome);
  fs.mkdirSync(pluginDir, { recursive: true });
  const guarded = spawnSync(process.execPath, ['--no-warnings', HOOK_JS, 'SessionStart', '--harness', 'claude'], {
    input: JSON.stringify({ session_id: 's2', cwd: pluginDir, hook_event_name: 'SessionStart' }),
    env: { ...process.env, ...sb.env },
    cwd: pluginDir,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(guarded.status, 0);
  assert.equal(guarded.stdout, '');
  assert.equal(fs.existsSync(path.join(pluginDir, '.smemory')), false);
  cleanupSandbox(sb);
});

test('claude: transcript parsing handles Anthropic message blocks, tool_result pairing, and skips noise/sidechain/meta', () => {
  const base = { sessionId: 'sess-1', cwd: '/repo' };
  const records: unknown[] = [
    { type: 'queue-operation', operation: 'enqueue', sessionId: 'sess-1', content: 'queued prompt must be ignored' },
    { type: 'attachment', sessionId: 'sess-1', cwd: '/repo', attachment: { type: 'nope' } },
    {
      type: 'user',
      ...base,
      uuid: 'u1',
      message: { role: 'user', content: 'Fix the failing test in src/app.ts' },
    },
    {
      type: 'assistant',
      ...base,
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private reasoning should be skipped' },
          { type: 'text', text: 'Let me run the tests.' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'run tests' } },
        ],
      },
    },
    {
      type: 'user',
      ...base,
      uuid: 'u2',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: 'Exit code 1\nAssertionError: boom at src/app.ts:10',
          },
        ],
      },
    },
    {
      type: 'assistant',
      ...base,
      uuid: 'a2',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/repo/src/helper.ts' } },
          { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: '/repo/src/app.ts' } },
        ],
      },
    },
    {
      type: 'user',
      ...base,
      uuid: 'u3',
      isSidechain: true,
      message: { role: 'user', content: 'sidechain prompt that must be skipped' },
    },
    {
      type: 'user',
      ...base,
      uuid: 'u4',
      isMeta: true,
      message: { role: 'user', content: '<system meta>' },
    },
    {
      type: 'assistant',
      ...base,
      uuid: 'a3',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed the assertion.' }] },
    },
  ];

  const raw = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const events = parseClaudeTranscript(raw);
  assert.deepEqual(events.users, ['Fix the failing test in src/app.ts']);
  assert.deepEqual(events.assistants, ['Let me run the tests.', 'Fixed the assertion.']);
  assert.equal(events.commands.length, 1);
  assert.equal(events.commands[0].command, 'npm test');
  assert.match(events.commands[0].output, /AssertionError/);
  assert.equal(events.commands[0].exit, 1);
  assert.equal(events.commands[0].failed, true);
  assert.ok(events.files.includes('src/app.ts'));
  assert.ok(events.files.some((f) => f.endsWith('src/helper.ts')));
  assert.ok(!events.assistants.some((a) => a.includes('private reasoning')));

  // readTranscript auto-detects Claude transcripts and routes to the claude parser
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-claude-tr-'));
  const file = path.join(dir, 'sess.jsonl');
  fs.writeFileSync(file, raw);
  const routed = readTranscript(file);
  assert.deepEqual(routed.users, events.users);
  assert.equal(routed.commands[0].command, 'npm test');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('claude: listRecentSessions scans ~/.claude/projects by cwd, skips subagents, and merges with other harnesses', () => {
  const sb = makeSandbox('claude-sessions');
  const repo = sb.projectDir;
  fs.mkdirSync(path.join(repo, '.smemory'), { recursive: true });
  const projectsDir = path.join(sb.claudeHome, 'projects');

  const mk = (dirName: string, fileName: string, sessionId: string, cwd: string) => {
    const file = path.join(projectsDir, dirName, fileName);
    writeJsonl(file, [
      { type: 'queue-operation', operation: 'enqueue', sessionId, content: 'noise' },
      { type: 'user', sessionId, cwd, uuid: `${sessionId}-u1`, message: { role: 'user', content: 'hi' } },
    ]);
    return file;
  };

  const newer = mk('-repo', 'sess-1.jsonl', 'sess-1', repo);
  const older = mk('-repo', 'sess-0.jsonl', 'sess-0', repo);
  const sub = mk('-repo', path.join('subagents', 'sub-1.jsonl'), 'sess-sub', repo);
  const other = mk('-other', 'sess-2.jsonl', 'sess-2', path.join(sb.root, 'other'));

  const now = Date.now() / 1000;
  fs.utimesSync(newer, now, now);
  fs.utimesSync(older, now - 120, now - 120);
  fs.utimesSync(sub, now, now);
  fs.utimesSync(other, now, now);

  const cfg = getConfig({
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    cwd: repo,
  });
  const proj = resolveProject({ cwd: repo });
  const only = claudeAdapter.listRecentSessions(proj, 10, cfg);
  assert.deepEqual(only.map((s) => s.session_id), ['sess-1', 'sess-0']);
  assert.equal(only[0].transcript_path, newer);
  assert.equal(only[1].transcript_path, older);
  assert.equal(claudeAdapter.listRecentSessions(proj, 1, cfg).length, 1);

  const merged = listRecentSessions(proj, 10, cfg);
  assert.deepEqual(merged.map((s) => s.session_id), ['sess-1', 'sess-0']);
  cleanupSandbox(sb);
});

test('claude-runner: argv flags, JSON envelope parsing, spawn isolation, and timeout', async () => {
  const args = buildClaudeArgs({ schemaJson: '{"type":"object"}', model: 'sonnet' });
  assert.ok(args.includes('-p'));
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.equal(args[args.indexOf('--json-schema') + 1], '{"type":"object"}');
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.ok(!args.includes('--bare'), '--bare disables OAuth/keychain auth');

  const p1 = parseClaudeJson(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ignored',
      structured_output: { operations: [] },
      usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3 },
    }),
  );
  assert.deepEqual(p1.json, { operations: [] });
  assert.deepEqual(p1.usage, { input_tokens: 11, output_tokens: 7, cache_read_tokens: 3 });

  const p2 = parseClaudeJson(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '```json\n{"operations":[{"op":"create"}]}\n```',
      usage: { input_tokens: 5, output_tokens: 3 },
    }),
  );
  assert.deepEqual(p2.json, { operations: [{ op: 'create' }] });

  assert.throws(() => parseClaudeJson(JSON.stringify({ is_error: true, result: 'boom' })), /claude failed/);
  assert.throws(() => parseClaudeJson('not json'), /Could not parse/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-claude-bin-'));
  const seenFile = path.join(dir, 'seen.json');
  const stdinFile = path.join(dir, 'stdin.txt');
  const stub = makeFakeCli(
    dir,
    'fake-claude',
    `const fs = require('node:fs');
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({
  args,
  internal: process.env.SMARTER_MEMORY_INTERNAL || '',
  nested: process.env.CLAUDECODE || '',
  sessionId: process.env.CLAUDE_CODE_SESSION_ID || '',
}));
fs.writeFileSync(${JSON.stringify(stdinFile)}, stdin);
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  structured_output: { operations: [] },
  usage: { input_tokens: 21, output_tokens: 7 },
}));
`,
  );

  const prevNested = process.env.CLAUDECODE;
  const prevSession = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDECODE = '1';
  process.env.CLAUDE_CODE_SESSION_ID = 'parent-session';
  try {
    const cfg = getConfig({
      claudeBin: stub,
      claudeTimeoutMs: 10_000,
      llmMode: 'claude',
      claudeHome: path.join(dir, 'claude-home'),
    });
    const runner = new ClaudeRunner(cfg);
    const out = await runner.run({
      purpose: 'deposit_extract',
      system: 'SYS',
      prompt: 'PROMPT BODY',
      outputSchema: { type: 'object', properties: { operations: { type: 'array' } } },
    });
    assert.deepEqual(out.json, { operations: [] });
    assert.deepEqual(out.usage, { input_tokens: 21, output_tokens: 7 });
    assert.equal(out.channel, 'claude');
    assert.equal(out.model, 'claude');

    const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
    assert.ok(seen.args.includes('-p'));
    assert.ok(seen.args.includes('--no-session-persistence'));
    assert.equal(seen.args[seen.args.indexOf('--output-format') + 1], 'json');
    assert.equal(seen.internal, '1');
    assert.equal(seen.nested, '', 'nested Claude Code session markers must be stripped');
    assert.equal(seen.sessionId, '');
    assert.match(fs.readFileSync(stdinFile, 'utf8'), /\[SYSTEM INSTRUCTIONS\]\nSYS\n\n\[TASK\]\nPROMPT BODY/);

    const slowStub = makeFakeCli(dir, 'slow-claude', 'setTimeout(() => {}, 5000);\n');
    const slowRunner = new ClaudeRunner(getConfig({ claudeBin: slowStub, claudeTimeoutMs: 300 }));
    await assert.rejects(
      slowRunner.run({ system: 's', prompt: 'p', outputSchema: { type: 'object' }, purpose: 'deposit_extract' }),
      /timed out/,
    );
  } finally {
    if (prevNested === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = prevNested;
    if (prevSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = prevSession;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
