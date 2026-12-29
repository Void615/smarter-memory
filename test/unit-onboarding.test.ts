import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cleanupSandbox,
  daemonCall,
  makeSandbox,
  runCli,
  runCliJson,
  stopDaemon,
  waitForDaemon,
  writeSession,
} from './helpers';

test('onboarding: one-time guide marker, plan, complete, reset without clearing memory; tui requires TTY', async () => {
  const sb = makeSandbox('onboarding');
  try {
    const session = writeSession(sb, {
      id: 'guide-1',
      cwd: sb.projectDir,
      user: '约定：所有导出必须流式写入',
      assistant: '约定：仓储层禁止直接调用外部 API，必须经 ClientGateway 封装。\n决定：导出改为分块写入。\n涉及文件：src/export.ts',
      commands: [{ cmd: 'npm test', output: 'Tests: 3 passed' }],
      files: ['src/export.ts'],
    });
    assert.ok(session.endsWith('.jsonl'));

    const initial = runCliJson(sb, ['status']);
    assert.equal(initial.onboarding?.completed, false);
    assert.ok(initial.llm?.provider, 'status exposes local codex provider info');

    assert.equal(await waitForDaemon(sb), true);
    const plan = await daemonCall(sb, 'onboarding_plan', { cwd: sb.projectDir, k: 3 });
    assert.equal(plan.project.name, path.basename(sb.projectDir));
    assert.equal(plan.sessions.length, 1);
    assert.equal(plan.sessions[0].session_id, 'guide-1');
    assert.equal(plan.sessions[0].already_deposited, false);
    assert.equal(plan.existing_active, 0);

    const completed = await daemonCall(sb, 'onboarding_complete', { cwd: sb.projectDir, summary: { skipped: false, k: 3, deposited: 0, total_active: 0 } });
    assert.equal(completed.completed, true);
    assert.equal(completed.project_key, plan.project.project_key);
    assert.equal(completed.current_project.total_active, 0);

    // Cold-start memory generation via bootstrap (mock LLM in sandbox).
    runCliJson(sb, ['bootstrap', '--k', '3']);
    const bootStatus = runCliJson(sb, ['status']);
    const totalActive = bootStatus.totals.active;
    assert.ok(totalActive > 0, 'bootstrap deposits memory');
    const after = await daemonCall(sb, 'onboarding_status', { cwd: sb.projectDir });
    assert.equal(after.completed, true);
    assert.equal(after.current_project.total_active, totalActive);

    const reset = await daemonCall(sb, 'onboarding_reset', { cwd: sb.projectDir });
    assert.equal(reset.completed, false);
    assert.equal(Boolean(reset.completed_at), false);
    assert.equal(reset.current_project.total_active, totalActive, 'reset keeps memories');

    const statusAfter = runCliJson(sb, ['status']);
    assert.equal(statusAfter.onboarding.completed, false);
    assert.equal(statusAfter.totals.active, totalActive);
    assert.ok(statusAfter.metrics.by_kind?.onboarding?.count >= 2, 'complete + reset recorded as onboarding metrics');

    // TUI must refuse non-interactive stdin/stdout cleanly.
    const tui = runCli(sb, ['tui']);
    assert.equal(tui.status, 1);
    assert.match(tui.stdout + tui.stderr, /TTY|终端/i);
  } finally {
    await stopDaemon(sb);
    cleanupSandbox(sb);
  }
});

test('bare command: noninteractive first run prints the onboarding guide without old TUI onboarding state, writes or daemon', () => {
  const sb = makeSandbox('bare-onboarding');
  try {
    const res = runCli(sb, []);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Smarter Memory 尚未接入当前项目/);
    assert.match(res.stdout, /setup plan --json/);
    assert.match(res.stdout, /未读取输入、未写入文件、未调用模型/);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);
    assert.equal(fs.existsSync(sb.socketPath), false);
  } finally {
    cleanupSandbox(sb);
  }
});
