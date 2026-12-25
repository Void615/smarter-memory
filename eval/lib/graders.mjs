import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Apply the dataset's test_patch to the agent's workspace (additive to the agent's own edits).
 */
export function applyTestPatch(workspace, testPatch) {
  if (!testPatch || !String(testPatch).trim()) return { ok: true, empty: true, via: 'noop' };
  const res = spawnSync('git', ['apply', '--whitespace=nowarn', '-'], {
    cwd: workspace,
    input: String(testPatch),
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status === 0) return { ok: true, via: 'git apply' };
  const p = spawnSync('patch', ['-p1', '--batch', '--forward'], {
    cwd: workspace,
    input: String(testPatch),
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (p.status === 0) return { ok: true, via: 'patch -p1' };
  return {
    ok: false,
    via: 'failed',
    error: `git apply: ${(res.stderr || '').slice(0, 500)}; patch fallback: ${(p.stderr || p.stdout || '').slice(0, 300)}`,
  };
}

/**
 * Offline command grader: apply test_patch then run `grader.command` in the workspace.
 * Pass/fail = exit code 0. Good for fixtures/smoke and custom local repos; it does NOT
 * isolate the environment the way SWE-bench's per-instance Docker images do.
 */
export function gradeWithCommand({ task, workspace, command, timeoutMs = 600000, taskDir = null, log = () => {} }) {
  const applied = applyTestPatch(workspace, task.test_patch);
  const base = {
    resolved: false,
    resolved_source: 'command',
    grader_detail: { type: 'command', command, test_patch_applied: applied.ok, test_patch_via: applied.via },
  };
  if (!applied.ok) {
    return { ...base, grader_detail: { ...base.grader_detail, error: applied.error } };
  }
  log(`[grade] $ ${String(command).slice(0, 120)}`);
  const res = spawnSync('bash', ['-lc', command], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const timedOut = !!(res.error && res.error.code === 'ETIMEDOUT');
  if (taskDir) {
    try {
      fs.writeFileSync(path.join(taskDir, 'grade.stdout.log'), res.stdout || '');
      fs.writeFileSync(path.join(taskDir, 'grade.stderr.log'), res.stderr || '');
    } catch {
      /* ignore */
    }
  }
  return {
    resolved: res.status === 0 && !res.error,
    resolved_source: 'command',
    grader_detail: {
      type: 'command',
      command,
      exit_code: res.status,
      timed_out: timedOut,
      test_patch_applied: applied.ok,
      test_patch_via: applied.via,
      error: res.error ? String(res.error.message || res.error) : null,
      output_tail: `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-1000),
    },
  };
}

export function predictionsJsonlPath(runDir) {
  return path.join(runDir, 'predictions.jsonl');
}

/** SWE-bench predictions JSONL: one {"instance_id","model_patch","model_name_or_path"} per task. */
export function loadPredictions(runDir) {
  const file = predictionsJsonlPath(runDir);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

export function swebenchEvalPython() {
  return process.env.SWEBENCH_EVAL_PYTHON || 'python3';
}

/**
 * Official SWE-bench harness grading (requires Docker + `pip install swebench`).
 * Writes `instances.jsonl` + `predictions.jsonl` and invokes
 * `python -m swebench.harness.run_evaluation`. The report is then merged back
 * into tasks.jsonl by `applySwebenchReport` (also used by `eval/cli.mjs grade-swebench`).
 */
export function gradeWithSwebench({ runDir, instanceFile, predictionsFile, reportDir, runId, maxWorkers = 4, timeoutMs = 24 * 3600 * 1000, log = () => {} }) {
  fs.mkdirSync(reportDir, { recursive: true });
  const args = [
    '-m',
    'swebench.harness.run_evaluation',
    '--dataset_name',
    instanceFile,
    '--predictions_path',
    predictionsFile,
    '--max_workers',
    String(maxWorkers),
    '--run_id',
    runId,
    '--report_dir',
    reportDir,
  ];
  log(`[grade] ${swebenchEvalPython()} ${args.join(' ')}`);
  const res = spawnSync(swebenchEvalPython(), args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
  });
  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  try {
    fs.writeFileSync(path.join(reportDir, 'swebench.stdout.log'), stdout);
    fs.writeFileSync(path.join(reportDir, 'swebench.stderr.log'), stderr);
  } catch {
    /* ignore */
  }
  const reportFiles = fs.existsSync(reportDir)
    ? fs.readdirSync(reportDir).filter((f) => f.endsWith('.json')).map((f) => path.join(reportDir, f))
    : [];
  return {
    ok: res.status === 0 && !res.error,
    exit_code: res.status,
    error: res.error ? String(res.error.message || res.error) : null,
    report_files: reportFiles,
    report_file: reportFiles[0] || null,
    output_tail: `${stdout}\n${stderr}`.trim().slice(-1500),
  };
}

/** Read an official SWE-bench report JSON and return the set of resolved instance ids. */
export function readSwebenchReport(reportFile) {
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const ids = Array.isArray(report.resolved_ids)
    ? report.resolved_ids
    : Array.isArray(report.resolved)
      ? report.resolved
      : [];
  return {
    report,
    resolvedIds: new Set(ids.map(String)),
    summary: {
      total_instances: report.total_instances ?? null,
      submitted_instances: report.submitted_instances ?? null,
      completed_instances: report.completed_instances ?? null,
      resolved_instances: report.resolved_instances ?? ids.length,
      unresolved_instances: report.unresolved_instances ?? null,
    },
  };
}

export function applySwebenchReport(runDir, reportFile) {
  const { resolvedIds, summary } = readSwebenchReport(reportFile);
  const tasksFile = path.join(runDir, 'tasks.jsonl');
  const rows = fs
    .readFileSync(tasksFile, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  let updated = 0;
  for (const row of rows) {
    if (row.kind === 'probe') continue;
    if (resolvedIds.has(row.instance_id)) {
      row.resolved = true;
      row.resolved_source = 'swebench';
      updated++;
    } else if (row.resolved_source === 'swebench' || row.resolved === null || row.resolved === 'pending') {
      row.resolved = false;
      row.resolved_source = 'swebench';
    }
  }
  fs.writeFileSync(tasksFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(runDir, 'swebench-report.json'), JSON.stringify({ report_file: reportFile, summary, updated }, null, 2));
  return { summary, updated, total_rows: rows.length };
}