/**
 * Metric definitions. Two layers:
 *
 * 1) Single-stream (always available): success rate, duration, tool-call efficiency,
 *    token usage, memory metrics — everything observable from a single ordered pass
 *    through each SWE-Bench-CL sequence (no re-testing of older tasks).
 *
 * 2) Matrix-based continual-learning metrics (only meaningful when the run contains
 *    replay probes, i.e. rows with kind="probe" + probe_round):
 *      a[i][j] = success on probe task j evaluated after learning task i
 *      ACC, F (forgetting), BWT, FT (forward transfer, needs probe_round=0), AULC,
 *      CL-P, CL-S, CL-F1 / CL-Fbeta, CL-Score.
 */

const MEMORY_KEYS = [
  'llm_calls',
  'llm_tokens_in',
  'llm_tokens_out',
  'hooks',
  'hook_hits',
  'searches',
  'deposits',
  'deposit_skipped',
  'job_errors',
  'markdown_human_edits',
  'mutations',
];

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function mean(arr) {
  const xs = arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!xs.length) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function round(v, digits = 4) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/**
 * Compute matrix-based CL metrics from probe rows.
 * Probe row shape: { sequence_id, probe_round, probe_task_index, resolved: boolean }
 *   probe_round 0     = zero-shot evaluation before learning anything in the sequence
 *   probe_round i>=1  = evaluation after learning tasks 1..i (evaluating tasks 1..i is enough)
 */
export function computeCLMetrics(rows, params = {}) {
  const lambdaF = params.lambda_f ?? 1;
  const lambdaFT = params.lambda_ft ?? 1;
  const lambdaBWT = params.lambda_bwt ?? 1;
  const lambdaAULC = params.lambda_aulc ?? 1;
  const beta = params.beta ?? 1;

  const probes = rows.filter((r) => r.kind === 'probe' && r.resolved !== null && r.resolved !== undefined);
  if (!probes.length) {
    return { status: 'not_available', reason: 'no replay probes in this run (single-pass mode)', sequences: {} };
  }
  const bySeq = new Map();
  for (const p of probes) {
    if (!bySeq.has(p.sequence_id)) bySeq.set(p.sequence_id, []);
    bySeq.get(p.sequence_id).push(p);
  }
  const sequences = {};
  const allDone = [];
  for (const [seqId, list] of bySeq) {
    const m = computeSequenceMatrix(list, { lambdaF, lambdaFT, lambdaBWT, lambdaAULC, beta });
    sequences[seqId] = m;
    if (m.status === 'ok') allDone.push(m);
  }
  const agg = allDone.length ? aggregateSequenceMetrics(allDone) : null;
  return {
    status: allDone.length === Object.keys(sequences).length && allDone.length > 0 ? 'ok' : 'partial',
    definition:
      'a[i][j] = success on task j after learning task i; ACC=mean_j a[n][j]; F=mean_{j<n}(max_{i<n} a[i][j] - a[n][j]); BWT=mean_{j<n}(a[n][j]-a[j][j]); FT=mean_j(a[j][j]-a[0][j]); AULC=mean_i(mean_{j<=i} a[i][j]); CL-P=ACC; CL-S=1-F; CL-Fbeta=(1+beta^2)*P*S/(beta^2*P+S); CL-Score=ACC-lF*F+lFT*FT+lBWT*BWT+lAULC*AULC+CL-Fbeta',
    sequences,
    aggregate: agg,
  };
}

function computeSequenceMatrix(list, { lambdaF, lambdaFT, lambdaBWT, lambdaAULC, beta }) {
  const rounds = new Map();
  for (const p of list) {
    const r = Number(p.probe_round);
    const j = Number(p.probe_task_index);
    if (!Number.isFinite(r) || !Number.isFinite(j)) continue;
    if (!rounds.has(r)) rounds.set(r, new Map());
    rounds.get(r).set(j, p.resolved === true ? 1 : 0);
  }
  const maxRound = Math.max(...rounds.keys());
  if (maxRound < 1) return { status: 'insufficient_rounds' };
  const n = maxRound;
  const presentRounds = [];
  for (let r = 1; r <= n; r++) {
    const m = rounds.get(r);
    if (!m) return { status: 'incomplete_matrix', missing: `probe_round ${r}` };
    for (let j = 1; j <= r; j++) {
      if (!m.has(j)) return { status: 'incomplete_matrix', missing: `round ${r} task ${j}` };
    }
    presentRounds.push(r);
  }
  const a = (i, j) => rounds.get(i).get(j);

  const finalRow = [];
  for (let j = 1; j <= n; j++) finalRow.push(a(n, j));
  const acc = mean(finalRow);

  let f = null;
  let bwt = null;
  if (n >= 2) {
    const fs2 = [];
    const bwts = [];
    for (let j = 1; j <= n - 1; j++) {
      let best = 0;
      for (let i = j; i <= n - 1; i++) best = Math.max(best, a(i, j));
      fs2.push(Math.max(0, best - a(n, j)));
      bwts.push(a(n, j) - a(j, j));
    }
    f = mean(fs2);
    bwt = mean(bwts);
  }

  let ft = null;
  if (rounds.has(0)) {
    const vals = [];
    let ok = true;
    for (let j = 1; j <= n; j++) {
      const b = rounds.get(0).get(j);
      if (b === undefined) {
        ok = false;
        break;
      }
      vals.push(a(j, j) - b);
    }
    if (ok) ft = mean(vals);
  }

  const perRoundAvg = [];
  for (const r of presentRounds) {
    const vals = [];
    for (let j = 1; j <= r; j++) vals.push(a(r, j));
    perRoundAvg.push(mean(vals));
  }
  const aulc = mean(perRoundAvg);

  const clP = acc;
  const clS = f === null ? null : 1 - f;
  let clFbeta = null;
  if (clP !== null && clS !== null) {
    const denom = beta * beta * clP + clS;
    clFbeta = denom > 0 ? ((1 + beta * beta) * clP * clS) / denom : 0;
  }
  let clScore = null;
  if (acc !== null && f !== null) {
    clScore =
      acc -
      lambdaF * f +
      lambdaFT * (ft ?? 0) +
      lambdaBWT * (bwt ?? 0) +
      lambdaAULC * (aulc ?? 0) +
      clFbeta;
  }
  return {
    status: 'ok',
    num_tasks: n,
    acc: round(acc),
    forgetting: round(f),
    bwt: round(bwt),
    ft: round(ft),
    aulc: round(aulc),
    cl_p: round(clP),
    cl_s: round(clS),
    cl_fbeta: round(clFbeta),
    cl_score: round(clScore),
    per_round_avg: perRoundAvg.map((v) => round(v)),
    matrix: presentRounds.map((r) => ({ round: r, scores: Array.from({ length: r }, (_, k) => a(r, k + 1)) })),
  };
}

function aggregateSequenceMetrics(list) {
  return {
    sequences: list.length,
    acc: round(mean(list.map((x) => x.acc))),
    forgetting: round(mean(list.map((x) => x.forgetting))),
    bwt: round(mean(list.map((x) => x.bwt))),
    ft: round(mean(list.map((x) => x.ft))),
    aulc: round(mean(list.map((x) => x.aulc))),
    cl_fbeta: round(mean(list.map((x) => x.cl_fbeta))),
    cl_score: round(mean(list.map((x) => x.cl_score))),
  };
}

/** Aggregate a run's task rows (single-pass metrics + optional CL matrix metrics). */
export function aggregateRun(rows, { metricsParams = {}, meta = {} } = {}) {
  const taskRows = rows.filter((r) => r.kind !== 'probe');
  const probeRows = rows.filter((r) => r.kind === 'probe');

  const sumBool = (arr) => arr.filter((v) => v === true).length;
  const recorded = taskRows.filter((r) => typeof r.resolved === 'boolean');
  const resolvedCount = sumBool(recorded.map((r) => r.resolved));

  const seqIds = Array.from(new Set(taskRows.map((r) => r.sequence_id)));
  const perSequence = seqIds.map((seqId) => {
    const list = taskRows.filter((r) => r.sequence_id === seqId);
    const seqRecorded = list.filter((r) => typeof r.resolved === 'boolean');
    const seqResolved = sumBool(seqRecorded.map((r) => r.resolved));
    const toolCalls = list.reduce((n, r) => n + (num(r.agent?.tool_calls) ?? 0), 0);
    const toolOk = list.reduce((n, r) => n + (num(r.agent?.tool_ok) ?? 0), 0);
    const tokensIn = list.filter((r) => num(r.agent?.tokens_in) !== null);
    const tokensOut = list.filter((r) => num(r.agent?.tokens_out) !== null);
    const memory = {};
    for (const k of MEMORY_KEYS) memory[k] = list.reduce((n, r) => n + (num(r.memory?.metrics?.[k]) ?? 0), 0);
    const tasksWithMemory = list.filter((r) => r.memory && r.memory.metrics).length;
    return {
      sequence_id: seqId,
      repo: list[0]?.repo ?? null,
      total: list.length,
      resolved: seqResolved,
      recorded: seqRecorded.length,
      success_rate: seqRecorded.length ? round(seqResolved / seqRecorded.length) : null,
      errors: list.filter((r) => r.status === 'error' || r.status === 'timeout').length,
      avg_duration_ms: round(mean(list.map((r) => num(r.duration_ms)))),
      total_duration_ms: list.reduce((n, r) => n + (num(r.duration_ms) ?? 0), 0),
      avg_steps: round(mean(list.map((r) => num(r.agent?.steps)))),
      tool_calls: toolCalls,
      tool_calls_ok: toolOk,
      tool_success_rate: toolCalls ? round(toolOk / toolCalls) : null,
      tokens_in: tokensIn.length ? tokensIn.reduce((n, r) => n + r.agent.tokens_in, 0) : null,
      tokens_out: tokensOut.length ? tokensOut.reduce((n, r) => n + r.agent.tokens_out, 0) : null,
      tokens_recorded_tasks: tokensIn.length,
      memory: {
        tasks_with_memory: tasksWithMemory,
        active_delta: list.reduce((n, r) => n + (num(r.memory?.totals?.active_delta) ?? 0), 0),
        invalidated_delta: list.reduce((n, r) => n + (num(r.memory?.totals?.invalidated_delta) ?? 0), 0),
        ...memory,
      },
    };
  });

  const toolCallsAll = taskRows.reduce((n, r) => n + (num(r.agent?.tool_calls) ?? 0), 0);
  const toolOkAll = taskRows.reduce((n, r) => n + (num(r.agent?.tool_ok) ?? 0), 0);
  const totalDuration = taskRows.reduce((n, r) => n + (num(r.duration_ms) ?? 0), 0);
  const memoryTotals = {};
  for (const k of MEMORY_KEYS) memoryTotals[k] = taskRows.reduce((n, r) => n + (num(r.memory?.metrics?.[k]) ?? 0), 0);
  memoryTotals.active_delta = taskRows.reduce((n, r) => n + (num(r.memory?.totals?.active_delta) ?? 0), 0);
  memoryTotals.invalidated_delta = taskRows.reduce((n, r) => n + (num(r.memory?.totals?.invalidated_delta) ?? 0), 0);

  const summary = {
    generated_at: new Date().toISOString(),
    engine: 'swebench-cl',
    run: meta,
    totals: {
      tasks: taskRows.length,
      completed: taskRows.filter((r) => r.status === 'completed').length,
      errors: taskRows.filter((r) => r.status === 'error').length,
      timeouts: taskRows.filter((r) => r.status === 'timeout').length,
      recorded: recorded.length,
      resolved: resolvedCount,
      pending: taskRows.filter((r) => r.resolved === null || r.resolved === undefined).length,
      success_rate: recorded.length ? round(resolvedCount / recorded.length) : null,
      tool_calls: toolCallsAll || null,
      tool_calls_ok: toolCallsAll ? toolOkAll : null,
      tool_use_efficiency: toolCallsAll ? round(toolOkAll / toolCallsAll) : null,
      total_duration_ms: totalDuration,
      avg_duration_ms: taskRows.length ? round(totalDuration / taskRows.length) : null,
    },
    per_sequence: perSequence,
    memory: {
      ...memoryTotals,
      tasks_with_memory: taskRows.filter((r) => r.memory && r.memory.metrics).length,
    },
    probes: {
      count: probeRows.length,
    },
    cl_metrics: computeCLMetrics(rows, metricsParams),
    notes: [
      'success_rate counts rows with a boolean resolved value; rows graded by the official SWE-bench harness are back-filled via `grade-swebench`.',
      'Single-pass runs (no replay probes) cannot produce forgetting/FT/BWT: those stay null and cl_metrics.status=not_available.',
      'CL-P=ACC, CL-S=1-F, CL-Fbeta=harmonic generalisation of P and S; CL-Score uses lambda weights from metrics config (null terms treated as 0).',
      'Memory counters are deltas of `smarter-memory status --json` metrics per task (only for condition=smarter-memory).',
    ],
  };
  return summary;
}

/** CSV learning curve: one row per task in stream order. */
export function learningCurveCSV(rows) {
  const taskRows = rows
    .filter((r) => r.kind !== 'probe')
    .slice()
    .sort((a, b) => {
      const s = String(a.sequence_id).localeCompare(String(b.sequence_id));
      return s !== 0 ? s : (a.sequence_position ?? 0) - (b.sequence_position ?? 0);
    });
  const header = [
    'sequence_id',
    'sequence_position',
    'instance_id',
    'resolved',
    'status',
    'duration_ms',
    'steps',
    'tool_calls',
    'tool_ok',
    'tokens_in',
    'tokens_out',
    'patch_files',
    'memory_active_delta',
    'memory_deposits',
    'cum_success_rate',
  ];
  const lines = [header.join(',')];
  const perSeq = new Map();
  for (const r of taskRows) {
    const s = perSeq.get(r.sequence_id) || { resolved: 0, total: 0 };
    if (typeof r.resolved === 'boolean') {
      s.total++;
      if (r.resolved) s.resolved++;
    }
    perSeq.set(r.sequence_id, s);
    const cells = [
      r.sequence_id,
      r.sequence_position ?? '',
      r.instance_id,
      r.resolved === true ? '1' : r.resolved === false ? '0' : '',
      r.status ?? '',
      r.duration_ms ?? '',
      r.agent?.steps ?? '',
      r.agent?.tool_calls ?? '',
      r.agent?.tool_ok ?? '',
      r.agent?.tokens_in ?? '',
      r.agent?.tokens_out ?? '',
      Array.isArray(r.patch_files) ? r.patch_files.length : '',
      r.memory?.totals?.active_delta ?? '',
      r.memory?.metrics?.deposits ?? '',
      s.total ? round(s.resolved / s.total) : '',
    ];
    lines.push(cells.map((c) => (typeof c === 'string' && /[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(','));
  }
  return lines.join('\n') + '\n';
}

/** Compare multiple run summaries (for `eval/cli.mjs report --runs ...`). */
export function compareSummaries(summaries) {
  const rows = summaries.map((s) => ({
    run_id: s.run?.run_id ?? 'unknown',
    condition: s.run?.condition ?? '',
    agent: s.run?.agent ?? '',
    provider: s.run?.provider ?? '',
    tasks: s.totals?.tasks ?? 0,
    resolved: s.totals?.resolved ?? 0,
    success_rate: s.totals?.success_rate,
    avg_duration_ms: s.totals?.avg_duration_ms,
    tool_use_efficiency: s.totals?.tool_use_efficiency,
    memory_tasks: s.memory?.tasks_with_memory ?? 0,
    memory_deposits: s.memory?.deposits ?? 0,
    memory_active_delta: s.memory?.active_delta ?? 0,
    memory_llm_calls: s.memory?.llm_calls ?? 0,
    acc: s.cl_metrics?.aggregate?.acc ?? null,
    forgetting: s.cl_metrics?.aggregate?.forgetting ?? null,
    cl_score: s.cl_metrics?.aggregate?.cl_score ?? null,
  }));
  return rows;
}