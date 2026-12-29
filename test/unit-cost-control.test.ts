import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { combineFactPacks, depositSessions, isLowSignalSession } from '../src/deposit/engine';
import { buildFactPack } from '../src/deposit/stage1';
import { install } from '../src/installer';
import { buildAgyArgs, parseAgyJson, resolveAgyEffort } from '../src/llm/agy-runner';
import { buildCodexArgs, parseCodexJsonl, resolveCodexEffort } from '../src/llm/codex-runner';
import { MockRunner } from '../src/llm/mock-runner';
import { defaultMemoryConfig } from '../src/memory-config';
import { resolveProject } from '../src/project-resolver';
import { Store } from '../src/store/store';
import { sessionKeyOf } from '../src/session-key';
import { cleanupSandbox, makeSandbox, writeSession } from './helpers';

test('cost-control: effort resolution & usage cache/thinking parsing for agy and codex runners', () => {
  assert.equal(resolveAgyEffort('deposit_extract', {}), 'low');
  assert.equal(resolveAgyEffort('deposit_reconcile', {}), 'low');
  assert.equal(resolveAgyEffort('dream_l3', {}), 'medium');
  assert.equal(resolveAgyEffort('deposit_extract', { SMARTER_MEMORY_AGY_EFFORT: 'none' }), 'none');
  assert.equal(resolveAgyEffort('deposit_extract', { SMARTER_MEMORY_AGY_EFFORT: 'default' }), undefined);

  const agyArgs = buildAgyArgs({ schemaPath: '/tmp/s.json', prompt: 'hi', timeoutMs: 30_000, effort: 'low' });
  const ei = agyArgs.indexOf('--effort');
  assert.ok(ei >= 0 && agyArgs[ei + 1] === 'low');

  const agyParsed = parseAgyJson(
    JSON.stringify({
      status: 'SUCCESS',
      structured_output: { operations: [] },
      usage: { input_tokens: 23202, output_tokens: 90, cache_read_tokens: 18643, thinking_tokens: 69 },
    }),
  );
  assert.deepEqual(agyParsed.usage, {
    input_tokens: 23202,
    output_tokens: 90,
    cache_read_tokens: 18643,
    thinking_tokens: 69,
  });

  assert.equal(resolveCodexEffort('deposit_extract', {}), 'low');
  assert.equal(resolveCodexEffort('dream_l3', {}), 'medium');
  assert.equal(resolveCodexEffort('deposit_extract', { SMARTER_MEMORY_CODEX_EFFORT: 'off' }), undefined);

  const codexArgs = buildCodexArgs({
    schemaPath: '/tmp/s.json',
    caps: { noReadMemories: true, skipGitRepoCheck: true },
    effort: 'low',
  });
  const ci = codexArgs.indexOf('model_reasoning_effort="low"');
  assert.ok(ci > 0 && codexArgs[ci - 1] === '-c');

  const codexParsed = parseCodexJsonl(
    [
      '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"operations\\":[]}"}}',
      '{"type":"turn.completed","usage":{"input_tokens":500,"output_tokens":20,"cached_input_tokens":400}}',
    ].join('\n'),
  );
  assert.deepEqual(codexParsed.usage, { input_tokens: 500, output_tokens: 20, cache_read_tokens: 400 });
});

test('cost-control: 0-LLM low-signal gate skips trivial sessions and keeps substantive ones', async () => {
  const sb = makeSandbox('low-signal-gate');
  try {
    const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, llmMode: 'mock' });
    const store = new Store(cfg.dbPath);
    const project = resolveProject({ cwd: sb.projectDir });
    store.upsertProject(project);
    const memCfg = defaultMemoryConfig();

    const trivialPath = writeSession(sb, {
      id: 'sess-trivial',
      cwd: sb.projectDir,
      user: '你好，帮我看下 git status',
      assistant: '工作区干净，在 main 分支。',
      commands: [{ cmd: 'git status -sb', output: '## main', exit: 0 }],
      files: [],
    });

    const summary = await depositSessions(store, new MockRunner(), cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'sess-trivial', transcript_path: trivialPath, cwd: sb.projectDir }],
      kind: 'deposit',
      config: memCfg,
    });
    assert.equal(summary.sessions_processed, 0);
    assert.equal(summary.totals.llm_calls, 0);
    assert.deepEqual(summary.sessions_skipped, [{ session_id: 'sess-trivial', reason: 'low_signal' }]);
    assert.ok(
      store.getSession(sessionKeyOf({ session_id: 'sess-trivial' })),
      'low-signal session hash recorded so future catchups skip immediately',
    );

    // A single-turn session WITH a convention still passes the gate and deposits.
    const rulePath = writeSession(sb, {
      id: 'sess-rule',
      cwd: sb.projectDir,
      user: '约定：禁止在生产代码里写 console.log。',
      assistant: '好的，已记下这条约定。',
      commands: [],
      files: [],
    });
    const ruleSummary = await depositSessions(store, new MockRunner(), cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'sess-rule', transcript_path: rulePath, cwd: sb.projectDir }],
      kind: 'deposit',
      config: memCfg,
    });
    assert.equal(ruleSummary.sessions_processed, 1);
    assert.ok(ruleSummary.totals.created >= 1);

    // Direct unit check on isLowSignalSession
    const trivialEvents = {
      users: ['hi'],
      assistants: ['hello'],
      commands: [{ command: 'ls', output: 'README.md', exit: 0, failed: false }],
      files: [],
      orphan_outputs: [],
      original_chars: 20,
      lines: 2,
    };
    const pack = buildFactPack(trivialEvents, 's1', sb.projectDir, memCfg.pages);
    assert.equal(isLowSignalSession(trivialEvents, pack, memCfg.pages), true);

    store.close();
  } finally {
    cleanupSandbox(sb);
  }
});

test('cost-control: combineFactPacks caps multi-session backlog to maxChars', () => {
  const makePack = (id: string, body: string) => ({
    session_id: id,
    text: `# SESSION ${id}\n${body}`,
    stats: {
      original_chars: body.length,
      kept_chars: body.length,
      reduction_ratio: 0,
      command_count: 0,
      file_count: 0,
      key_line_count: 0,
      dropped_output_chars: 0,
    },
  });
  const packs = [
    makePack('s1', 'A'.repeat(6000)),
    makePack('s2', 'B'.repeat(6000)),
    makePack('s3', 'C'.repeat(6000)),
  ];
  const combined = combineFactPacks(packs, 6000);
  assert.ok(combined.length <= 6000, `combined length ${combined.length} should be <= 6000`);
  assert.ok(combined.includes('# SESSION s1') && combined.includes('# SESSION s2') && combined.includes('# SESSION s3'));
});

test('installer: upgrading from legacy Stop hook migrates cleanly to SessionStart', () => {
  const sb = makeSandbox('migrate-stop');
  try {
    const hooksPath = path.join(sb.codexHome, 'hooks.json');
    fs.writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                matcher: '.*',
                hooks: [{ type: 'command', command: 'node /old/smarter-memory/dist/shell/hook.js Stop', statusMessage: 'smarter-memory' }],
              },
            ],
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me' }] }],
          },
        },
        null,
        2,
      ),
    );
    const cfg = getConfig({
      home: sb.home,
      codexHome: sb.codexHome,
      manifestPath: path.join(sb.home, 'install-manifest.json'),
      skillsDir: path.join(sb.root, 'agents', 'skills'),
    });
    const res = install(cfg, { target: 'codex' });
    assert.deepEqual(res.hooksAdded, ['SessionStart']);
    const after = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.equal(after.hooks.Stop, undefined, 'legacy Stop hook should be cleaned up');
    assert.equal(after.hooks.SessionStart.length, 1);
    assert.equal(after.hooks.PreToolUse.length, 1, 'user hook preserved');
  } finally {
    cleanupSandbox(sb);
  }
});
