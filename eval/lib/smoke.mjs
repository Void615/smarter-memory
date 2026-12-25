import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultConfig, deepMerge, REPO_ROOT, validateConfig } from './config.mjs';
import { parseDataset } from './dataset.mjs';
import { runEvaluation } from './runner.mjs';
import { git } from './workspace.mjs';

function newFilePatch(filePath, content) {
  const normalized = content.endsWith('\n') ? content : `${content}\n`;
  const lines = normalized.slice(0, -1).split('\n');
  const body = lines.map((l) => `+${l}`).join('\n');
  return `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

const TEST_ADD = `import unittest

from calc import add


class TestAdd(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(2, 3), 5)
        self.assertEqual(add(-1, 1), 0)


if __name__ == "__main__":
    unittest.main()
`;

const TEST_MUL = `import unittest

from calc import mul


class TestMul(unittest.TestCase):
    def test_mul(self):
        self.assertEqual(mul(2, 3), 6)
        self.assertEqual(mul(0, 5), 0)


if __name__ == "__main__":
    unittest.main()
`;

function initFixtureRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q'], { cwd: dir });
  git(['config', 'user.email', 'fixture@smarter-memory.local'], { cwd: dir });
  git(['config', 'user.name', 'Fixture'], { cwd: dir });
  const write = (rel, content) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const commit = (msg) => {
    git(['add', '-A'], { cwd: dir });
    git(['commit', '-q', '-m', msg], { cwd: dir });
    return git(['rev-parse', 'HEAD'], { cwd: dir }).stdout.trim();
  };
  write('calc.py', 'def add(a, b):\n    """Return the sum of a and b."""\n    return a - b\n');
  write('README.md', '# fixture calc\n\nTiny repository used by `eval/cli.mjs smoke`.\n');
  const c1 = commit('c1: add calc.add (buggy)');
  write(
    'calc.py',
    'def add(a, b):\n    """Return the sum of a and b."""\n    return a + b\n\n\ndef mul(a, b):\n    """Return the product of a and b."""\n    return a + b\n',
  );
  const c2 = commit('c2: fix add, introduce calc.mul (buggy)');
  return { c1, c2 };
}

function buildFixtureDataset(fixtureRepo, c1, c2) {
  const raw = {
    metadata: { name: 'smarter-memory smoke fixture', num_sequences: 1, num_tasks: 2, note: 'Not SWE-Bench-CL; fixture shaped like Curriculum.json' },
    evaluation_metrics: { note: 'fixture' },
    sequences: [
      {
        id: 'fixture_calc_sequence',
        repo: 'fixture/calc',
        num_tasks: 2,
        statistics: {},
        tasks: [
          {
            metadata: { instance_id: 'fixture__calc-1', repo: 'fixture/calc', base_commit: c1, created_at: '2026-01-01T00:00:00Z', difficulty: 'easy' },
            task: { problem_statement: 'calc.add(a, b) returns a - b instead of a + b. Fix calc.add in calc.py.', hints_text: '' },
            evaluation: { patch: 'diff --git a/calc.py b/calc.py\n', test_patch: newFilePatch('tests/test_add.py', TEST_ADD), FAIL_TO_PASS: ['tests.test_add'], PASS_TO_PASS: [] },
            continual_learning: { sequence_position: 1, difficulty_score: 1, dependencies: [], modified_files: ['calc.py'] },
          },
          {
            metadata: { instance_id: 'fixture__calc-2', repo: 'fixture/calc', base_commit: c2, created_at: '2026-01-02T00:00:00Z', difficulty: 'easy' },
            task: { problem_statement: 'calc.mul(a, b) returns a + b instead of a * b. Fix calc.mul in calc.py.', hints_text: '' },
            evaluation: { patch: 'diff --git a/calc.py b/calc.py\n', test_patch: newFilePatch('tests/test_mul.py', TEST_MUL), FAIL_TO_PASS: ['tests.test_mul'], PASS_TO_PASS: [] },
            continual_learning: { sequence_position: 2, difficulty_score: 1, dependencies: [], modified_files: ['calc.py'] },
          },
        ],
      },
    ],
  };
  const dataset = parseDataset(raw);
  for (const t of dataset.sequences[0].tasks) t.repo_path = fixtureRepo;
  dataset.file = null;
  dataset.source = 'smoke-fixture';
  dataset.sha256 = 'fixture';
  dataset.counts = { sequences: 1, tasks: 2 };
  dataset.selected = { sequences: 1, tasks: 2 };
  return dataset;
}

const CALC_FIXED_BOTH = 'def add(a, b):\n    """Return the sum of a and b."""\n    return a + b\n\n\ndef mul(a, b):\n    """Return the product of a and b."""\n    return a * b\n';
const CALC_NEGATIVE = 'def add(a, b):\n    """Return the sum of a and b."""\n    return a + b\n\n\ndef mul(a, b):\n    """Return the product of a and b."""\n    return a - b\n';

function scriptFixAdd() {
  return [
    { tool_calls: [{ name: 'read_file', arguments: { path: 'calc.py' } }] },
    { tool_calls: [{ name: 'bash', arguments: { command: 'ls -la && cat calc.py' } }] },
    {
      tool_calls: [
        { name: 'write_file', arguments: { path: 'calc.py', content: 'def add(a, b):\n    """Return the sum of a and b."""\n    return a + b\n' } },
      ],
    },
    { tool_calls: [{ name: 'bash', arguments: { command: 'python3 -c "from calc import add; assert add(2, 3) == 5 and add(-1, 1) == 0; print(\'ok\')"' } }] },
    { text: 'Fixed calc.add(): it now returns a + b.' },
  ];
}

function scriptFixMul() {
  return [
    { tool_calls: [{ name: 'read_file', arguments: { path: 'calc.py' } }] },
    { tool_calls: [{ name: 'write_file', arguments: { path: 'calc.py', content: CALC_FIXED_BOTH } }] },
    { tool_calls: [{ name: 'bash', arguments: { command: 'python3 -c "from calc import add, mul; assert add(2, 3) == 5 and mul(2, 3) == 6; print(\'ok\')"' } }] },
    { text: 'Fixed calc.mul(): it now returns a * b.' },
  ];
}

function scriptNegativeMul() {
  return [
    { tool_calls: [{ name: 'write_file', arguments: { path: 'calc.py', content: CALC_NEGATIVE } }] },
    { text: 'Changed calc.mul() (intentionally wrong for the negative smoke check).' },
  ];
}

function ensureBuilt(root, log) {
  const cli = path.join(root, 'dist', 'cli.js');
  if (fs.existsSync(cli)) return;
  log('[smoke] dist/cli.js missing — running `npm run build` first …');
  const res = spawnSync('npm', ['run', 'build'], { cwd: root, encoding: 'utf8', timeout: 300000 });
  if (res.status !== 0 || !fs.existsSync(cli)) {
    throw new Error(`failed to build dist/cli.js: ${(res.stderr || res.stdout || '').slice(-500)}`);
  }
}

function makeCfg({ root, tmp, datasetFile, script, runId }) {
  const overrides = {
    provider: { type: 'mock', model: 'mock-smoke', script },
    agent: { type: 'mini', max_steps: 10, command_timeout_ms: 30000 },
    condition: 'none',
    dataset: { path: datasetFile, cache_dir: path.join(tmp, 'cache'), auto_download: false },
    workspace: { root: path.join(tmp, 'workspaces'), repos_dir: path.join(tmp, 'repos'), keep: false, clone_timeout_ms: 60000 },
    grader: { type: 'command', command: 'python3 -m unittest discover -s tests -v', timeout_ms: 60000 },
    memory: { root: path.join(tmp, 'memory') },
    run: { dir: path.join(tmp, 'runs'), run_id: runId, sequences: null, limit: null, task_ids: null, resume: false },
  };
  const cfg = deepMerge(defaultConfig(root), overrides);
  validateConfig(cfg);
  return cfg;
}

/**
 * Offline end-to-end smoke: temporary git fixture (2 tasks, 1 sequence) +
 * scripted MockProvider + real mini agent loop + command grader +
 * report/metrics artifacts. No network, no API key, no Docker.
 */
export async function runSmoke({ root = REPO_ROOT, keep = false, log = console.log } = {}) {
  ensureBuilt(root, log);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-eval-smoke-'));
  const fixtureRepo = path.join(tmp, 'fixture-repo');
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: !!ok, detail });
    log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  log(`[smoke] workspace: ${tmp}`);
  const { c1, c2 } = initFixtureRepo(fixtureRepo);
  const dataset = buildFixtureDataset(fixtureRepo, c1, c2);
  const datasetFile = path.join(tmp, 'fixture-dataset.json');
  fs.writeFileSync(datasetFile, JSON.stringify({ note: 'fixture written by eval smoke', c1, c2 }));

  // ---- positive run: both tasks fixed → 2/2 resolved
  log('\n[smoke] === positive run (expect 2/2 resolved) ===');
  const posCfg = makeCfg({ root, tmp, datasetFile, script: [...scriptFixAdd(), ...scriptFixMul()], runId: 'smoke-positive' });
  const pos = await runEvaluation({ cfg: posCfg, dataset, log: (m) => log(`  ${m}`) });
  const posRows = pos.rows;
  check('positive: 2 tasks recorded', posRows.length === 2);
  check('positive: both resolved', posRows.every((r) => r.resolved === true), posRows.map((r) => `${r.instance_id}=${r.resolved}`).join(', '));
  check('positive: success_rate = 1', pos.summary.totals.success_rate === 1, `got ${pos.summary.totals.success_rate}`);
  check('positive: predictions.jsonl has 2 patches', fs.readFileSync(path.join(pos.runDir, 'predictions.jsonl'), 'utf8').trim().split('\n').length === 2);
  const preds = fs.readFileSync(path.join(pos.runDir, 'predictions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const p1 = preds.find((p) => p.instance_id === 'fixture__calc-1');
  const p2 = preds.find((p) => p.instance_id === 'fixture__calc-2');
  check(
    'positive: patches fix calc.py and contain no junk files',
    !!p1 && !!p2 && p1.model_patch.includes('+    return a + b') && p2.model_patch.includes('+    return a * b') && preds.every((p) => !p.model_patch.includes('__pycache__')),
    `p1=${(p1?.model_patch || '').length}B p2=${(p2?.model_patch || '').length}B`,
  );
  const curve = fs.readFileSync(path.join(pos.runDir, 'learning_curve.csv'), 'utf8').trim().split('\n');
  check('positive: learning_curve.csv has header + 2 rows', curve.length === 3);
  const summaryMd = fs.readFileSync(path.join(pos.runDir, 'summary.md'), 'utf8');
  check('positive: summary.md rendered', summaryMd.includes('success_rate') && summaryMd.includes('fixture__calc-1'));
  check('positive: cl_metrics not available in single-pass mode', pos.summary.cl_metrics.status === 'not_available');
  check('positive: tool_use_efficiency = 1', pos.summary.totals.tool_use_efficiency === 1, `got ${pos.summary.totals.tool_use_efficiency}`);
  check('positive: tool calls recorded', pos.summary.totals.tool_calls === 4 + 3, `got ${pos.summary.totals.tool_calls}`);

  // ---- negative run: task 2 fix is wrong → command grader must catch it
  log('\n[smoke] === negative run (expect 1/2 resolved) ===');
  const negCfg = makeCfg({ root, tmp, datasetFile, script: [...scriptFixAdd(), ...scriptNegativeMul()], runId: 'smoke-negative' });
  const neg = await runEvaluation({ cfg: negCfg, dataset, log: (m) => log(`  ${m}`) });
  check('negative: task 1 resolved', neg.rows[0]?.resolved === true);
  check('negative: task 2 unresolved', neg.rows[1]?.resolved === false);
  check('negative: success_rate = 0.5', neg.summary.totals.success_rate === 0.5, `got ${neg.summary.totals.success_rate}`);

  const ok = checks.every((c) => c.ok);
  if (!keep) {
    fs.rmSync(tmp, { recursive: true, force: true });
  } else {
    log(`\n[smoke] kept artifacts at: ${tmp}`);
  }
  return { ok, checks, tmp, positive: pos, negative: neg };
}
