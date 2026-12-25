import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateRun, computeCLMetrics, learningCurveCSV, compareSummaries } from '../lib/metrics.mjs';

function row(over = {}) {
  return {
    instance_id: 'inst',
    sequence_id: 'seq',
    sequence_position: 1,
    repo: 'r/r',
    kind: 'task',
    status: 'completed',
    resolved: true,
    duration_ms: 1000,
    agent: { steps: 3, tool_calls: 4, tool_ok: 3, tokens_in: 100, tokens_out: 50 },
    memory: null,
    ...over,
  };
}

test('aggregateRun: totals, per-sequence, pending and memory deltas', () => {
  const rows = [
    row({ instance_id: 'a1', sequence_position: 1, resolved: true }),
    row({ instance_id: 'a2', sequence_position: 2, resolved: false, duration_ms: 3000, agent: { steps: 5, tool_calls: 2, tool_ok: 2, tokens_in: 200, tokens_out: 100 } }),
    row({
      instance_id: 'b1',
      sequence_id: 'seq2',
      resolved: null,
      status: 'completed',
      duration_ms: 500,
      agent: { steps: 1, tool_calls: 1, tool_ok: 1, tokens_in: null, tokens_out: null },
      memory: { metrics: { deposits: 2, llm_calls: 1, active_delta: 3 }, totals: { active_delta: 3 } },
    }),
    row({ instance_id: 'a3', sequence_position: 3, status: 'error', error: 'boom', resolved: false, agent: { steps: 0, tool_calls: 0, tool_ok: 0, tokens_in: 0, tokens_out: 0 } }),
  ];
  const s = aggregateRun(rows, { meta: { run_id: 'test' } });
  assert.equal(s.totals.tasks, 4);
  assert.equal(s.totals.completed, 3);
  assert.equal(s.totals.errors, 1);
  assert.equal(s.totals.pending, 1);
  assert.equal(s.totals.recorded, 3);
  assert.equal(s.totals.resolved, 1);
  assert.equal(s.totals.success_rate, 0.3333);
  assert.equal(s.totals.tool_calls, 7);
  assert.equal(s.totals.tool_calls_ok, 6);
  assert.equal(s.totals.tool_use_efficiency, 0.8571);
  assert.equal(s.totals.total_duration_ms, 5500);
  assert.equal(s.per_sequence.length, 2);
  const seq2 = s.per_sequence.find((p) => p.sequence_id === 'seq2');
  assert.equal(seq2.success_rate, null);
  assert.equal(seq2.recorded, 0);
  assert.equal(seq2.memory.deposits, 2);
  assert.equal(s.cl_metrics.status, 'not_available');
  assert.equal(s.memory.tasks_with_memory, 1);
  const csv = learningCurveCSV(rows).trim().split('\n');
  assert.equal(csv.length, 5);
  assert.ok(csv[0].startsWith('sequence_id,sequence_position,instance_id,resolved'));
});

test('aggregateRun: memory metrics read from memory.metrics', () => {
  const rows = [
    row({ memory: { metrics: { deposits: 2, llm_calls: 1, hooks: 5, hook_hits: 2, searches: 1 }, totals: { active_delta: 3, invalidated_delta: 0, revisions_delta: 0 } } }),
    row({ instance_id: 'x2', memory: { metrics: { deposits: 1, llm_calls: 1, hooks: 4, hook_hits: 1, searches: 0 }, totals: { active_delta: 1, invalidated_delta: 1, revisions_delta: 0 } } }),
  ];
  const s = aggregateRun(rows);
  assert.equal(s.memory.deposits, 3);
  assert.equal(s.memory.hooks, 9);
  assert.equal(s.memory.active_delta, 4);
  assert.equal(s.memory.invalidated_delta, 1);
  assert.equal(s.memory.tasks_with_memory, 2);
  const seq = s.per_sequence[0];
  assert.equal(seq.memory.deposits, 3);
  assert.equal(seq.memory.llm_calls, 2);
});

test('computeCLMetrics: no probes → not_available', () => {
  const m = computeCLMetrics([row()]);
  assert.equal(m.status, 'not_available');
  assert.equal(m.reason.includes('replay'), true);
});

test('computeCLMetrics: synthetic 3x3 matrix matches hand-computed ACC/F/BWT/FT/AULC/CL-Score', () => {
  const probes = [];
  const add = (round, idx, val) => probes.push({ kind: 'probe', sequence_id: 's', probe_round: round, probe_task_index: idx, resolved: val });
  // round 0: zero-shot all fail
  add(0, 1, false); add(0, 2, false); add(0, 3, false);
  // round 1: a11=1
  add(1, 1, true);
  // round 2: a21=1, a22=1
  add(2, 1, true); add(2, 2, true);
  // round 3: a31=0, a32=1, a33=1
  add(3, 1, false); add(3, 2, true); add(3, 3, true);
  const m = computeCLMetrics(probes, { lambda_f: 1, lambda_ft: 1, lambda_bwt: 1, lambda_aulc: 1, beta: 1 });
  assert.equal(m.status, 'ok');
  const s = m.sequences.s;
  assert.equal(s.acc, 0.6667);
  assert.equal(s.forgetting, 0.5);
  assert.equal(s.bwt, -0.5);
  assert.equal(s.ft, 1);
  assert.equal(s.aulc, 0.8889);
  assert.equal(s.cl_p, 0.6667);
  assert.equal(s.cl_s, 0.5);
  assert.equal(s.cl_fbeta, 0.5714);
  assert.equal(s.cl_score, 2.127);
  assert.equal(s.matrix.length, 3);
  assert.equal(m.aggregate.cl_score, 2.127);
});

test('computeCLMetrics: missing round 0 → FT null; incomplete matrix flagged', () => {
  const probes = [];
  const add = (round, idx, val) => probes.push({ kind: 'probe', sequence_id: 's', probe_round: round, probe_task_index: idx, resolved: val });
  add(1, 1, true);
  add(2, 1, false); add(2, 2, true);
  const m = computeCLMetrics(probes);
  assert.equal(m.sequences.s.status, 'ok');
  assert.equal(m.sequences.s.ft, null);
  assert.ok(typeof m.sequences.s.cl_score === 'number');

  const bad = [add(1, 1, true), { kind: 'probe', sequence_id: 's', probe_round: 2, probe_task_index: 1, resolved: true }];
  const m2 = computeCLMetrics(bad);
  assert.equal(m2.sequences.s.status, 'incomplete_matrix');
  assert.equal(m2.status, 'partial');
});

test('compareSummaries: builds comparison rows', () => {
  const a = aggregateRun([row()], { meta: { run_id: 'r1', condition: 'none', agent: 'mini', provider: 'mock:m' } });
  const b = aggregateRun([row(), row({ instance_id: 'b', resolved: false })], { meta: { run_id: 'r2', condition: 'smarter-memory', agent: 'codex', provider: 'codex-cli' } });
  const rows = compareSummaries([a, b]);
  assert.equal(rows[0].success_rate, 1);
  assert.equal(rows[1].success_rate, 0.5);
  assert.equal(rows[1].condition, 'smarter-memory');
});
