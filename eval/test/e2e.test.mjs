import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT, defaultConfig } from '../lib/config.mjs';
import { runSmoke } from '../lib/smoke.mjs';
import { prepareSeqEnv, readMemoryStatus, drainMemory, stopMemoryDaemon, deltaMetrics } from '../lib/memory.mjs';
import { runEvaluation } from '../lib/runner.mjs';
import { loadDataset, selectDataset } from '../lib/dataset.mjs';

const quiet = () => {};

test('smoke: offline fixture + MockProvider + command grader passes all checks', async () => {
  const res = await runSmoke({ root: REPO_ROOT, keep: false, log: quiet });
  const failed = res.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `failed checks: ${JSON.stringify(failed)}`);
  assert.equal(res.ok, true);
  assert.equal(res.positive.summary.totals.success_rate, 1);
  assert.equal(res.negative.summary.totals.success_rate, 0.5);
});

test('prepareSeqEnv (smarter-memory): installs hooks + MCP into isolated CODEX_HOME and starts daemon', async (t) => {
  const cli = path.join(REPO_ROOT, 'dist', 'cli.js');
  if (!fs.existsSync(cli)) {
    t.skip('dist/cli.js not built — run npm run build first');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-eval-memseq-'));
  const cfg = defaultConfig(REPO_ROOT);
  cfg.condition = 'smarter-memory';
  cfg.agent.type = 'mini'; // auth warning only fires for codex
  cfg.memory.cli = cli;
  const sequence = { id: 'fake_sequence', repo: 'fixture/calc', tasks: [] };
  let seqEnv = null;
  try {
    seqEnv = prepareSeqEnv({ cfg, runDir: tmp, sequence, condition: 'smarter-memory', log: quiet });
    assert.ok(seqEnv.memoryHome.startsWith(tmp));
    assert.ok(seqEnv.socketPath.startsWith(tmp));
    assert.equal(seqEnv.env.SMARTER_MEMORY_HOME, seqEnv.memoryHome);
    assert.ok(seqEnv.env.SMARTER_MEMORY_AGENTS_HOME.startsWith(tmp), 'skill dir is isolated with the sequence');
    assert.equal(seqEnv.env.CODEX_HOME, seqEnv.codexHome);

    const hooks = JSON.parse(fs.readFileSync(path.join(seqEnv.codexHome, 'hooks.json'), 'utf8'));
    const hookText = JSON.stringify(hooks);
    assert.match(hookText, /smarter-memory/);
    // SessionStart-only hook (lazy catch-up at session start); recall is agent-driven via MCP tools.
    assert.deepEqual(Object.keys(hooks.hooks).filter((k) => k !== 'PreToolUse').sort(), ['SessionStart']);
    assert.ok(hookText.includes('SessionStart'), 'hooks.json should contain SessionStart');
    for (const ev of ['Stop', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse']) {
      assert.ok(!hookText.includes(ev), `hooks.json must not contain legacy hook ${ev}`);
    }
    const toml = fs.readFileSync(path.join(seqEnv.codexHome, 'config.toml'), 'utf8');
    assert.ok(toml.includes('[mcp_servers.smarter-memory]'));
    assert.match(toml, /\[features\]\s*\nmemories = false/);

    const before = readMemoryStatus(seqEnv, cfg);
    assert.ok(before && before.daemon, 'daemon status available');
    assert.equal(before.totals.active, 0);
    const drained = await drainMemory(seqEnv, cfg, { timeoutMs: 5000, log: quiet });
    assert.ok(drained);
    assert.equal(drained.daemon.queued_jobs, 0);
    const delta = deltaMetrics(before, drained);
    assert.equal(delta.metrics.deposits, 0);
    assert.equal(typeof delta.metrics.llm_calls, 'number');
  } finally {
    if (seqEnv) stopMemoryDaemon(seqEnv, cfg);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('prepareSeqEnv (none / native): writes feature flag and never creates a memory home', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-eval-cond-'));
  try {
    const cfg = defaultConfig(REPO_ROOT);
    cfg.agent.type = 'mini';
    const none = prepareSeqEnv({ cfg, runDir: tmp, sequence: { id: 's1' }, condition: 'none', log: quiet });
    assert.equal(none.memoryHome, null);
    assert.match(fs.readFileSync(path.join(none.codexHome, 'config.toml'), 'utf8'), /memories = false/);
    const native = prepareSeqEnv({ cfg, runDir: tmp, sequence: { id: 's2' }, condition: 'native', log: quiet });
    assert.equal(native.memoryHome, null);
    assert.match(fs.readFileSync(path.join(native.codexHome, 'config.toml'), 'utf8'), /memories = true/);
    assert.equal(fs.existsSync(path.join(native.codexHome, 'hooks.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runner: resume skips tasks already in tasks.jsonl', async () => {
  // Full runner behavior (including resume) is covered by smoke. Here we check the resume skip logic
  // using the kept smoke artifact from a fresh smoke run, re-invoking `runEvaluation` with an empty mock script.
  const smoke = await runSmoke({ root: REPO_ROOT, keep: true, log: quiet });
  try {
    const runDir = smoke.positive.runDir;
    const rowsBefore = fs.readFileSync(path.join(runDir, 'tasks.jsonl'), 'utf8').trim().split('\n').length;
    assert.equal(rowsBefore, 2);
    // Reconstruct dataset from the fixture on disk: fixture repo still exists in smoke.tmp.
    const fixtureRepo = path.join(smoke.tmp, 'fixture-repo');
    const { parseDataset } = await import('../lib/dataset.mjs');
    const { defaultConfig, deepMerge } = await import('../lib/config.mjs');
    // Re-create dataset metadata by reading rows' base commits
    const rows = fs.readFileSync(path.join(runDir, 'tasks.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const raw = {
      sequences: [
        {
          id: 'fixture_calc_sequence',
          repo: 'fixture/calc',
          num_tasks: 2,
          tasks: rows.map((r) => ({
            metadata: { instance_id: r.instance_id, repo: r.repo, base_commit: r.base_commit },
            task: { problem_statement: 'fixture', hints_text: '' },
            evaluation: { patch: '', test_patch: '' },
            continual_learning: { sequence_position: r.sequence_position },
          })),
        },
      ],
    };
    const dataset = parseDataset(raw);
    for (const t of dataset.sequences[0].tasks) t.repo_path = fixtureRepo;
    dataset.file = path.join(smoke.tmp, 'fixture-dataset.json');
    dataset.sha256 = 'fixture';
    dataset.counts = { sequences: 1, tasks: 2 };
    dataset.selected = { sequences: 1, tasks: 2 };
    const cfg = deepMerge(defaultConfig(REPO_ROOT), {
      provider: { type: 'mock', model: 'mock-resume', script: [] },
      agent: { type: 'mini', max_steps: 3 },
      condition: 'none',
      dataset: { path: dataset.file, auto_download: false },
      workspace: { root: path.join(smoke.tmp, 'workspaces2'), repos_dir: path.join(smoke.tmp, 'repos'), keep: false },
      grader: { type: 'command', command: 'true' },
      run: { dir: path.join(smoke.tmp, 'runs'), run_id: 'smoke-positive', resume: true },
    });
    const res = await runEvaluation({ cfg, dataset, runId: 'smoke-positive', log: quiet });
    assert.equal(res.rows.length, 2, 'no new rows appended on resume');
    assert.equal(res.summary.totals.resolved, 2);
  } finally {
    fs.rmSync(smoke.tmp, { recursive: true, force: true });
  }
});
