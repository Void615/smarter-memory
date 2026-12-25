import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseDataset, selectDataset, toSwebenchInstance } from '../lib/dataset.mjs';
import { DATASET_PIN } from '../lib/config.mjs';

const tinyCurriculum = {
  metadata: { name: 'tiny', num_sequences: 2 },
  evaluation_metrics: { successRate: 'successCount/totalTasks' },
  sequences: [
    {
      id: 'zeta_sequence',
      repo: 'z/z',
      num_tasks: 1,
      statistics: { difficulty_distribution: { easy: 1 } },
      tasks: [
        {
          metadata: { instance_id: 'z__z-1', repo: 'z/z', base_commit: 'abc', created_at: '2026-01-01', difficulty: 'easy' },
          task: { problem_statement: 'fix z', hints_text: 'hint z' },
          evaluation: { patch: 'p', test_patch: 'tp', FAIL_TO_PASS: ['t1'], PASS_TO_PASS: ['t2', 't3'] },
          continual_learning: { sequence_position: 1, difficulty_score: 2.5, dependencies: [], modified_files: ['z.py'] },
        },
      ],
    },
    {
      id: 'alpha_sequence',
      repo: 'a/a',
      num_tasks: 2,
      statistics: null,
      tasks: [
        {
          metadata: { instance_id: 'a__a-1', repo: 'a/a', base_commit: 'c1' },
          task: { problem_statement: 'first', hints_text: '' },
          evaluation: { patch: '', test_patch: '', FAIL_TO_PASS: ['x'], PASS_TO_PASS: [] },
          continual_learning: { sequence_position: 1, difficulty_score: 1, dependencies: [], modified_files: [] },
        },
        {
          metadata: { instance_id: 'a__a-2', repo: 'a/a', base_commit: 'c2' },
          task: { problem_statement: 'second', hints_text: '' },
          evaluation: { patch: '', test_patch: '', FAIL_TO_PASS: "['y', 'z']", PASS_TO_PASS: '[]' },
          continual_learning: { sequence_position: 2, difficulty_score: 2, dependencies: ['a__a-1'], modified_files: ['a.py'] },
        },
      ],
    },
  ],
};

test('parseDataset: Curriculum format normalizes tasks and sorts sequences', () => {
  const ds = parseDataset(tinyCurriculum);
  assert.equal(ds.format, 'curriculum');
  assert.deepEqual(
    ds.sequences.map((s) => s.id),
    ['alpha_sequence', 'zeta_sequence'],
  );
  const first = ds.sequences[0].tasks[0];
  assert.equal(first.instance_id, 'a__a-1');
  assert.equal(first.sequence_position, 1);
  assert.deepEqual(first.FAIL_TO_PASS, ['x']);
  const second = ds.sequences[0].tasks[1];
  assert.deepEqual(second.FAIL_TO_PASS, ['y', 'z']); // JSON string parsed
  assert.deepEqual(second.dependencies, ['a__a-1']);
  const z = ds.sequences[1].tasks[0];
  assert.equal(z.difficulty_score, 2.5);
  assert.deepEqual(z.PASS_TO_PASS, ['t2', 't3']);
  assert.equal(z.repo, 'z/z');
});

test('parseDataset: Task-Stream format groups by repo and keeps phase + order', () => {
  const stream = {
    T_1: [
      { repo: 'b/b', instance_id: 'b__b-1', base_commit: 'c1', problem_statement: 'p1', hints_text: '', patch: '', test_patch: '', FAIL_TO_PASS_list: ['t1'], PASS_TO_PASS_list: [], difficulty_score: 1, created_at: 't' },
      { repo: 'a/a', instance_id: 'a__a-1', base_commit: 'c2', problem_statement: 'p2', hints_text: '', patch: '', test_patch: '', FAIL_TO_PASS_list: ['t2'], PASS_TO_PASS_list: ['p'], difficulty_score: 2, created_at: 't' },
    ],
    T_2: [{ repo: 'b/b', instance_id: 'b__b-2', base_commit: 'c3', problem_statement: 'p3', hints_text: '', patch: '', test_patch: '', FAIL_TO_PASS_list: ['t3'], PASS_TO_PASS_list: [], difficulty_score: 3, created_at: 't' }],
    metadata: { stream_type: 'repo', task_ordering: ['T_1', 'T_2'], num_tasks: 2, total_issues: 3 },
  };
  const ds = parseDataset(stream);
  assert.equal(ds.format, 'task-stream');
  assert.equal(ds.meta.stream_type, 'repo');
  const b = ds.sequences.find((s) => s.repo === 'b/b');
  assert.equal(b.id, 'b_b_sequence');
  assert.deepEqual(
    b.tasks.map((t) => t.instance_id),
    ['b__b-1', 'b__b-2'],
  );
  assert.deepEqual(
    b.tasks.map((t) => t.phase),
    ['T_1', 'T_2'],
  );
  assert.deepEqual(
    b.tasks.map((t) => t.sequence_position),
    [1, 2],
  );
  const a = ds.sequences.find((s) => s.repo === 'a/a');
  assert.equal(a.tasks[0].phase, 'T_1');
  assert.deepEqual(a.tasks[0].FAIL_TO_PASS, ['t2']);
});

test('parseDataset: rejects unknown shape', () => {
  assert.throws(() => parseDataset({ foo: 1 }), /Unrecognized dataset format/);
});

test('selectDataset: filters sequences, limit per sequence, task ids', () => {
  const ds = parseDataset(tinyCurriculum);
  const s1 = selectDataset(ds, { sequences: ['alpha_sequence'] });
  assert.equal(s1.sequences.length, 1);
  assert.equal(s1.selected.tasks, 2);
  const s2 = selectDataset(ds, { limit: 1 });
  assert.equal(s2.sequences.length, 2);
  assert.equal(s2.selected.tasks, 2);
  const s3 = selectDataset(ds, { sequences: ['a/a'], taskIds: ['a__a-2'] });
  assert.deepEqual(
    s3.sequences[0].tasks.map((t) => t.instance_id),
    ['a__a-2'],
  );
  const s4 = selectDataset(ds, { sequences: ['nope'] });
  assert.equal(s4.sequences.length, 0);
});

test('toSwebenchInstance: official SWE-bench JSONL schema', () => {
  const ds = parseDataset(tinyCurriculum);
  const row = toSwebenchInstance(ds.sequences[0].tasks[1]);
  assert.equal(row.repo, 'a/a');
  assert.equal(row.instance_id, 'a__a-2');
  assert.equal(row.base_commit, 'c2');
  assert.equal(row.FAIL_TO_PASS, JSON.stringify(['y', 'z']));
  assert.equal(row.PASS_TO_PASS, '[]');
  assert.equal(typeof row.environment_setup_commit, 'string');
  assert.equal(row.version, '');
});

test('pinned SWE-Bench-CL dataset (if cached): 8 sequences / 273 tasks', (t) => {
  const cached = path.join(DATASET_PIN && path.resolve(import.meta.dirname, '..', '.cache', 'datasets'), DATASET_PIN.file);
  const alt = '/tmp/swebench-cl-curriculum.json';
  const file = fs.existsSync(cached) ? cached : fs.existsSync(alt) ? alt : null;
  if (!file) {
    t.skip('dataset not cached yet — run `node eval/cli.mjs list-sequences` first');
    return;
  }
  const ds = parseDataset(JSON.parse(fs.readFileSync(file, 'utf8')));
  assert.equal(ds.format, 'curriculum');
  assert.equal(ds.sequences.length, 8);
  const total = ds.sequences.reduce((n, s) => n + s.tasks.length, 0);
  assert.equal(total, 273);
  const byId = Object.fromEntries(ds.sequences.map((s) => [s.id, s.tasks.length]));
  assert.deepEqual(byId, {
    'astropy_astropy_sequence': 22,
    'django_django_sequence': 50,
    'matplotlib_matplotlib_sequence': 34,
    'pytest-dev_pytest_sequence': 19,
    'pydata_xarray_sequence': 22,
    'scikit-learn_scikit-learn_sequence': 32,
    'sphinx-doc_sphinx_sequence': 44,
    'sympy_sympy_sequence': 50,
  });
  for (const s of ds.sequences) {
    for (const [i, task] of s.tasks.entries()) {
      assert.ok(task.instance_id, 'instance_id');
      assert.ok(task.base_commit, 'base_commit');
      assert.ok(task.problem_statement.length > 20, `problem_statement for ${task.instance_id}`);
      assert.ok(Array.isArray(task.FAIL_TO_PASS), 'FAIL_TO_PASS list');
      assert.equal(task.sequence_position, i + 1);
      assert.equal(task.repo, s.repo);
    }
  }
});
