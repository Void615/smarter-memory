import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { applyTestPatch, gradeWithCommand, readSwebenchReport } from '../lib/graders.mjs';
import { sanitizePatch, patchStats, collectPatch } from '../lib/workspace.mjs';
import { buildCodexArgs, parseCodexUsage } from '../lib/agents/codex.mjs';
import { buildTaskPrompt } from '../lib/agents/prompt.mjs';
import { git } from '../lib/workspace.mjs';

const NEW_TEST_PATCH = `diff --git a/tests/test_calc.py b/tests/test_calc.py
new file mode 100644
--- /dev/null
+++ b/tests/test_calc.py
@@ -0,0 +1,9 @@
+import unittest
+from calc import add
+
+class TestCalc(unittest.TestCase):
+    def test_add(self):
+        self.assertEqual(add(2, 3), 5)
+
+if __name__ == "__main__":
+    unittest.main()
`;

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-eval-grader-'));
  git(['init', '-q'], { cwd: dir });
  git(['config', 'user.email', 't@t.local'], { cwd: dir });
  git(['config', 'user.name', 'T'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'calc.py'), 'def add(a, b):\n    return a - b\n');
  git(['add', '-A'], { cwd: dir });
  git(['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

test('applyTestPatch + gradeWithCommand: fails before fix, passes after fix', () => {
  const dir = tempRepo();
  try {
    const task = { instance_id: 't__1', test_patch: NEW_TEST_PATCH };
    const before = gradeWithCommand({ task, workspace: dir, command: 'python3 -m unittest discover -s tests -v', timeoutMs: 30000 });
    assert.equal(before.resolved, false);
    assert.equal(before.grader_detail.test_patch_applied, true);
    assert.match(before.grader_detail.output_tail, /FAILED|Ran 1 test/);

    const dir2 = tempRepo();
    try {
      fs.writeFileSync(path.join(dir2, 'calc.py'), 'def add(a, b):\n    return a + b\n');
      const after = gradeWithCommand({ task, workspace: dir2, command: 'python3 -m unittest discover -s tests -v', timeoutMs: 30000 });
      assert.equal(after.resolved, true);
      assert.equal(after.resolved_source, 'command');
      assert.equal(after.grader_detail.exit_code, 0);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyTestPatch: empty patch is a no-op; unappliable patch reports error', () => {
  assert.equal(applyTestPatch('/tmp', '').empty, true);
  const res = applyTestPatch(os.tmpdir(), 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+b\n');
  assert.equal(res.ok, false);
  assert.ok(res.error);
});

test('readSwebenchReport: parses official report JSON', () => {
  const f = path.join(os.tmpdir(), `swebench-report-${process.pid}.json`);
  fs.writeFileSync(
    f,
    JSON.stringify({ total_instances: 3, submitted_instances: 3, completed_instances: 3, resolved_instances: 2, unresolved_instances: 1, resolved_ids: ['a', 'c'], unresolved_ids: ['b'] }),
  );
  const r = readSwebenchReport(f);
  fs.rmSync(f, { force: true });
  assert.equal(r.summary.resolved_instances, 2);
  assert.equal(r.resolvedIds.has('c'), true);
  assert.equal(r.resolvedIds.has('b'), false);
});

test('sanitizePatch: drops bytecode/cache/node_modules sections, keeps source patches', () => {
  const patch = [
    'diff --git a/__pycache__/calc.cpython-312.pyc b/__pycache__/calc.cpython-312.pyc\nnew file mode 100644\nBinary files /dev/null and b/__pycache__/calc.cpython-312.pyc differ\n',
    'diff --git a/calc.py b/calc.py\nindex 1..2 100644\n--- a/calc.py\n+++ b/calc.py\n@@ -1 +1 @@\n-a\n+b\n',
    'diff --git a/.pytest_cache/v/cache/lastfailed b/.pytest_cache/v/cache/lastfailed\nnew file mode 100644\n--- /dev/null\n+++ b/.pytest_cache/v/cache/lastfailed\n@@ -0,0 +1 @@\n+{}\n',
    'diff --git a/node_modules/x/index.js b/node_modules/x/index.js\nnew file mode 100644\n--- /dev/null\n+++ b/node_modules/x/index.js\n@@ -0,0 +1 @@\n+1\n',
  ].join('');
  const clean = sanitizePatch(patch);
  assert.ok(clean.includes('diff --git a/calc.py b/calc.py'));
  assert.ok(!clean.includes('__pycache__'));
  assert.ok(!clean.includes('.pytest_cache'));
  assert.ok(!clean.includes('node_modules'));
  const stats = patchStats(clean);
  assert.deepEqual(stats.files, ['calc.py']);
});

test('collectPatch: ignores runtime artifacts caught by .git/info/exclude', () => {
  const dir = tempRepo();
  try {
    fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '\n__pycache__/\n*.py[cod]\n');
    fs.mkdirSync(path.join(dir, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(dir, '__pycache__', 'calc.cpython-312.pyc'), 'junk');
    fs.writeFileSync(path.join(dir, 'calc.py'), 'def add(a, b):\n    return a + b\n');
    const patch = collectPatch(dir);
    assert.ok(patch.includes('calc.py'));
    assert.ok(!patch.includes('__pycache__'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildCodexArgs: conditions map to the right flags (and never --ephemeral)', () => {
  const cfg = {
    provider: { model: null },
    condition: 'none',
    agent: { codex: { bin: 'codex', sandbox: 'workspace-write', native_memories: false, bypass_hook_trust: true, extra_args: ['--skip-git-repo-check'] } },
  };
  const base = { cfg, workspace: '/tmp/ws', lastMessagePath: '/tmp/last.txt' };

  const none = buildCodexArgs({ ...base, condition: 'none' });
  assert.equal(none[0], 'exec');
  assert.ok(none.includes('--json'));
  assert.ok(none.includes('-o'));
  assert.deepEqual(none.slice(none.indexOf('-c'), none.indexOf('-c') + 2), ['-c', 'features.memories=false']);
  assert.ok(!none.includes('--dangerously-bypass-hook-trust'));
  assert.ok(!none.includes('--ephemeral'));
  assert.equal(none[none.length - 1], '-');
  assert.ok(none.includes('--skip-git-repo-check'));

  const native = buildCodexArgs({ ...base, condition: 'native' });
  assert.deepEqual(native.slice(native.indexOf('-c'), native.indexOf('-c') + 2), ['-c', 'features.memories=true']);

  const sm = buildCodexArgs({ ...base, condition: 'smarter-memory' });
  assert.ok(sm.includes('--dangerously-bypass-hook-trust'));
  assert.deepEqual(sm.slice(sm.indexOf('-c'), sm.indexOf('-c') + 2), ['-c', 'features.memories=false']);

  const smModel = buildCodexArgs({
    ...base,
    cfg: { ...cfg, provider: { model: 'gpt-5-codex' }, agent: { codex: { ...cfg.agent.codex, native_memories: true } } },
    condition: 'smarter-memory',
  });
  assert.deepEqual(smModel.slice(smModel.indexOf('-m'), smModel.indexOf('-m') + 2), ['-m', 'gpt-5-codex']);
  assert.deepEqual(smModel.slice(smModel.indexOf('-c'), smModel.indexOf('-c') + 2), ['-c', 'features.memories=true']);
});

test('parseCodexUsage: extracts tokens + tool events from exec --json lines', () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 't' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 30 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [] } }),
    'not json at all',
  ].join('\n');
  const u = parseCodexUsage(stdout);
  assert.equal(u.tokens_in, 120);
  assert.equal(u.tokens_out, 30);
  assert.equal(u.tool_events, 2);
  const empty = parseCodexUsage('');
  assert.deepEqual(empty, { tokens_in: null, tokens_out: null, tool_events: null });
});

test('buildTaskPrompt: includes issue, hints and base commit', () => {
  const p = buildTaskPrompt({
    repo: 'django/django',
    base_commit: 'abcdef1234567890',
    sequence_id: 'django_django_sequence',
    sequence_position: 7,
    problem_statement: 'Something is broken in ORM.',
    hints_text: 'Look at db/models.',
  });
  assert.ok(p.includes('django/django'));
  assert.ok(p.includes('abcdef1234567890'));
  assert.ok(p.includes('Something is broken in ORM.'));
  assert.ok(p.includes('Look at db/models.'));
  assert.ok(p.includes('task #7'));
});

test('mini agent: executes bash/read_file/write_file tools and returns final text', async () => {
  const { runMiniAgent } = await import('../lib/agents/mini.mjs');
  const { MockProvider } = await import('../lib/providers/mock.mjs');
  const dir = tempRepo();
  try {
    const provider = new MockProvider({
      script: [
        { tool_calls: [{ name: 'read_file', arguments: { path: 'calc.py' } }] },
        { tool_calls: [{ name: 'write_file', arguments: { path: 'calc.py', content: 'def add(a, b):\n    return a + b\n' } }] },
        { tool_calls: [{ name: 'bash', arguments: { command: 'python3 -c "from calc import add; assert add(2, 3) == 5; print(\'ok\')"' } }] },
        { tool_calls: [{ name: 'read_file', arguments: { path: '../escape.py' } }] },
        { text: 'Fixed add().' },
      ],
    });
    const cfg = { agent: { max_steps: 10, command_timeout_ms: 15000 }, provider: { model: 'mock' } };
    const res = await runMiniAgent({
      task: { repo: 'x/x', base_commit: 'c', problem_statement: 'fix add', hints_text: '' },
      workspace: dir,
      provider,
      cfg,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.steps, 5);
    assert.equal(res.tool_calls, 4);
    assert.equal(res.tool_ok, 3); // path escape rejected
    assert.equal(res.final_text, 'Fixed add().');
    const toolMsgs = res.transcript.filter((m) => m.role === 'tool');
    assert.ok(toolMsgs[0].content.includes('return a - b'));
    assert.ok(toolMsgs[2].content.includes('exit code: 0'));
    assert.match(toolMsgs[3].content, /escapes the workspace/);
    assert.equal(fs.readFileSync(path.join(dir, 'calc.py'), 'utf8').includes('a + b'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mini agent: max_steps stop and provider error are reported, not thrown', async () => {
  const { runMiniAgent } = await import('../lib/agents/mini.mjs');
  const { MockProvider } = await import('../lib/providers/mock.mjs');
  const cfg = { agent: { max_steps: 2, command_timeout_ms: 5000 }, provider: { model: 'mock' } };
  const loop = new MockProvider({ script: () => ({ tool_calls: [{ name: 'bash', arguments: { command: 'true' } }] }) });
  const r1 = await runMiniAgent({ task: { problem_statement: 'x' }, workspace: os.tmpdir(), provider: loop, cfg });
  assert.equal(r1.status, 'max_steps');
  assert.equal(r1.steps, 2);
  const r2 = await runMiniAgent({ task: { problem_statement: 'x' }, workspace: os.tmpdir(), provider: new MockProvider({ script: [] }), cfg });
  assert.equal(r2.status, 'error');
  assert.match(r2.error, /exhausted/);
});

test('spawnSync spread check: git helper returns stdout', () => {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /git version/);
});
