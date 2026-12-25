import fs from 'node:fs';
import path from 'node:path';
import { learningCurveCSV, compareSummaries } from './metrics.mjs';

function fmt(v, digits = 3) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v);
    return v.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '');
  }
  return String(v);
}

export function renderSummaryMarkdown(summary, rows) {
  const s = summary;
  const run = s.run || {};
  const lines = [];
  lines.push(`# SWE-Bench-CL evaluation — ${run.run_id || 'run'}`);
  lines.push('');
  lines.push('| Field | Value |');
  lines.push('| --- | --- |');
  lines.push(`| condition | \`${run.condition ?? ''}\` |`);
  lines.push(`| agent | \`${run.agent ?? ''}\` |`);
  lines.push(`| provider | \`${run.provider ?? ''}\` |`);
  lines.push(`| grader | \`${run.grader ?? ''}\` |`);
  lines.push(`| dataset | ${run.dataset?.format ?? ''} \`${run.dataset?.sha256_short ?? ''}\` (${run.dataset?.source ?? ''}) |`);
  lines.push(`| sequences | ${run.sequences?.join(', ') || 'all'} |`);
  lines.push(`| generated_at | ${s.generated_at} |`);
  lines.push('');

  lines.push('## Overall');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | --- |');
  const t = s.totals;
  lines.push(`| tasks | ${t.tasks} |`);
  lines.push(`| completed / errors / timeouts | ${t.completed} / ${t.errors} / ${t.timeouts} |`);
  lines.push(`| recorded (graded) | ${t.recorded} |`);
  lines.push(`| resolved | ${t.resolved} |`);
  lines.push(`| pending | ${t.pending} |`);
  lines.push(`| **success_rate** | **${fmt(t.success_rate)}** |`);
  lines.push(`| tool_use_efficiency | ${fmt(t.tool_use_efficiency)} |`);
  lines.push(`| avg_duration_ms | ${fmt(t.avg_duration_ms, 0)} |`);
  lines.push(`| total_duration_ms | ${fmt(t.total_duration_ms, 0)} |`);
  lines.push('');

  lines.push('## Per sequence');
  lines.push('');
  lines.push('| sequence | tasks | resolved | success_rate | avg_duration_ms | tool_eff | tokens_in | tokens_out |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of s.per_sequence) {
    lines.push(
      `| ${p.sequence_id} | ${p.total} | ${p.resolved}/${p.recorded} | ${fmt(p.success_rate)} | ${fmt(p.avg_duration_ms, 0)} | ${fmt(p.tool_success_rate)} | ${fmt(p.tokens_in, 0)} | ${fmt(p.tokens_out, 0)} |`,
    );
  }
  lines.push('');

  if (s.memory.tasks_with_memory > 0) {
    lines.push('## Memory (smarter-memory condition)');
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('| --- | --- |');
    for (const k of ['tasks_with_memory', 'deposits', 'active_delta', 'invalidated_delta', 'llm_calls', 'llm_tokens_in', 'llm_tokens_out', 'hooks', 'hook_hits', 'searches', 'mutations', 'job_errors']) {
      lines.push(`| ${k} | ${s.memory[k] ?? 0} |`);
    }
    lines.push('');
  }

  lines.push('## Continual-learning metrics');
  lines.push('');
  if (s.cl_metrics.status === 'not_available') {
    lines.push(`_Not available: ${s.cl_metrics.reason}._`);
    lines.push('');
    lines.push('Single-pass streams only give the diagonal a[i][i] (final success rate). Forgetting (F), forward/backward transfer (FT/BWT) and AULC need replay probes; see `eval/README.md` → "Replay probe matrix".');
  } else {
    lines.push('| sequence | ACC | F ↓ | BWT | FT | AULC | CL-Fβ | CL-Score |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const [id, m] of Object.entries(s.cl_metrics.sequences)) {
      if (m.status !== 'ok') {
        lines.push(`| ${id} | _${m.status}_ | | | | | | |`);
        continue;
      }
      lines.push(`| ${id} | ${fmt(m.acc)} | ${fmt(m.forgetting)} | ${fmt(m.bwt)} | ${fmt(m.ft)} | ${fmt(m.aulc)} | ${fmt(m.cl_fbeta)} | ${fmt(m.cl_score)} |`);
    }
  }
  lines.push('');

  lines.push('## Learning curve');
  lines.push('');
  const taskRows = rows
    .filter((r) => r.kind !== 'probe')
    .slice()
    .sort((a, b) => (a.sequence_id === b.sequence_id ? (a.sequence_position ?? 0) - (b.sequence_position ?? 0) : String(a.sequence_id).localeCompare(String(b.sequence_id))));
  lines.push('| # | instance_id | resolved | duration_ms | steps | tool_calls | tokens_in | tokens_out |');
  lines.push('| ---: | --- | :---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of taskRows) {
    const res = r.resolved === true ? '✅' : r.resolved === false ? '❌' : '⏳';
    lines.push(
      `| ${r.sequence_position ?? ''} | ${r.instance_id} | ${res} | ${fmt(r.duration_ms, 0)} | ${fmt(r.agent?.steps, 0)} | ${fmt(r.agent?.tool_calls, 0)} | ${fmt(r.agent?.tokens_in, 0)} | ${fmt(r.agent?.tokens_out, 0)} |`,
    );
  }
  lines.push('');

  lines.push('## Notes & limitations');
  lines.push('');
  for (const n of s.notes) lines.push(`- ${n}`);
  lines.push('- The offline `command` grader is for fixtures/smoke only; real SWE-Bench-CL grading requires Docker + `swebench` (`grader.type=swebench`).');
  lines.push('- See `eval/README.md` for the full metric definitions and experimental protocol.');
  lines.push('');
  return lines.join('\n');
}

export function writeReport({ runDir, rows, summary }) {
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'metrics.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(runDir, 'learning_curve.csv'), learningCurveCSV(rows));
  fs.writeFileSync(path.join(runDir, 'summary.md'), renderSummaryMarkdown(summary, rows));
  return {
    metrics: path.join(runDir, 'metrics.json'),
    learning_curve: path.join(runDir, 'learning_curve.csv'),
    summary: path.join(runDir, 'summary.md'),
  };
}

export function loadRunForReport(runDir) {
  const rows = fs
    .readFileSync(path.join(runDir, 'tasks.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  return rows;
}

/** `eval/cli.mjs report --runs a,b,c` multi-run comparison. */
export function writeComparison(runDirs, outFile) {
  const summaries = runDirs.map((d) => JSON.parse(fs.readFileSync(path.join(d, 'metrics.json'), 'utf8')));
  const rows = compareSummaries(summaries);
  const lines = [];
  lines.push('# SWE-Bench-CL run comparison');
  lines.push('');
  lines.push('| run_id | condition | agent | provider | tasks | resolved | success_rate | avg_duration_ms | tool_eff | mem_tasks | mem_deposits | mem_active | mem_llm_calls | ACC | F ↓ | CL-Score |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of rows) {
    lines.push(
      `| ${r.run_id} | ${r.condition} | ${r.agent} | ${r.provider} | ${r.tasks} | ${r.resolved} | ${fmt(r.success_rate)} | ${fmt(r.avg_duration_ms, 0)} | ${fmt(r.tool_use_efficiency)} | ${r.memory_tasks} | ${r.memory_deposits} | ${r.memory_active_delta} | ${r.memory_llm_calls} | ${fmt(r.acc)} | ${fmt(r.forgetting)} | ${fmt(r.cl_score)} |`,
    );
  }
  lines.push('');
  const md = lines.join('\n');
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, md);
  }
  return { markdown: md, rows };
}