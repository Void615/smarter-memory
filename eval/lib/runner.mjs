import fs from 'node:fs';
import path from 'node:path';
import { createProvider, providerLabel } from './providers/index.mjs';
import { runAgent } from './agents/index.mjs';
import { prepareWorkspace, collectPatch, patchStats } from './workspace.mjs';
import { gradeWithCommand } from './graders.mjs';
import { prepareSeqEnv, snapshotMemory, drainMemory, stopMemoryDaemon, deltaMetrics } from './memory.mjs';
import { aggregateRun } from './metrics.mjs';
import { writeReport } from './report.mjs';
import { redactConfig } from './config.mjs';
import { toSwebenchInstance } from './dataset.mjs';

function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
}

export function defaultRunId(cfg) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const model = safeName(cfg.provider?.model || 'default').slice(0, 24);
  return `${stamp}-${cfg.condition}-${cfg.agent.type}-${model}`;
}

export function loadRows(tasksFile) {
  if (!fs.existsSync(tasksFile)) return [];
  return fs
    .readFileSync(tasksFile, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

function writeAgentLog(taskDir, agentRes) {
  fs.mkdirSync(taskDir, { recursive: true });
  const { transcript, ...rest } = agentRes;
  fs.writeFileSync(path.join(taskDir, 'agent.json'), JSON.stringify(rest, null, 2));
  if (transcript) {
    fs.writeFileSync(path.join(taskDir, 'transcript.json'), JSON.stringify(transcript, null, 2));
  }
}

/**
 * Run (or resume) a SWE-Bench-CL evaluation over the selected dataset.
 * Returns { runDir, runId, rows, summary }.
 */
export async function runEvaluation({ cfg, dataset, runId, log = () => {} }) {
  const rid = runId || cfg.run.run_id || defaultRunId(cfg);
  const runDir = path.join(cfg.run.dir, rid);
  fs.mkdirSync(path.join(runDir, 'tasks'), { recursive: true });
  const tasksFile = path.join(runDir, 'tasks.jsonl');
  const instancesFile = path.join(runDir, 'instances.jsonl');
  const predictionsFile = path.join(runDir, 'predictions.jsonl');
  const metaFile = path.join(runDir, 'run.json');

  if (!cfg.run.resume) {
    for (const f of [tasksFile, instancesFile, predictionsFile]) fs.rmSync(f, { force: true });
  }
  let rows = loadRows(tasksFile);
  const done = new Map(rows.map((r) => [r.instance_id, r]));

  const meta = {
    run_id: rid,
    started_at: new Date().toISOString(),
    condition: cfg.condition,
    agent: cfg.agent.type,
    provider: providerLabel(cfg.provider, cfg.agent.type),
    grader: cfg.grader.type,
    dataset: {
      format: dataset.format,
      file: dataset.file,
      source: dataset.source,
      sha256: dataset.sha256,
      sha256_short: String(dataset.sha256 || '').slice(0, 12),
      counts: dataset.counts,
      selected: dataset.selected,
    },
    sequences: dataset.sequences.map((s) => ({ id: s.id, tasks: s.tasks.length })),
    config: redactConfig(cfg),
    notes: [],
  };
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));

  let provider = null;
  if (cfg.agent.type === 'mini') {
    provider = createProvider(cfg.provider, { agentType: 'mini', agentCodex: cfg.agent?.codex || {} });
  }

  const allTasks = dataset.sequences.flatMap((s) => s.tasks);
  const totalTasks = allTasks.length;
  let processed = 0;
  log(`[run] ${rid} — ${dataset.sequences.length} sequence(s), ${totalTasks} task(s), condition=${cfg.condition}, agent=${cfg.agent.type}`);
  log(`[run] output: ${runDir}`);

  for (const seq of dataset.sequences) {
    const pendingTasks = seq.tasks.filter((t) => !done.has(t.instance_id));
    if (!pendingTasks.length) {
      log(`[seq] ${seq.id}: all ${seq.tasks.length} task(s) already done — skipping`);
      continue;
    }
    log(`\n[seq] ${seq.id} — ${seq.tasks.length} task(s), ${pendingTasks.length} pending`);
    const seqEnv = prepareSeqEnv({ cfg, runDir, sequence: seq, condition: cfg.condition, log });
    let memoryBefore = snapshotMemory(seqEnv, cfg);

    for (const task of seq.tasks) {
      if (done.has(task.instance_id)) continue;
      processed++;
      log(`\n[task ${processed}/${totalTasks}] ${task.instance_id} (${seq.id} #${task.sequence_position})`);
      const taskDir = path.join(runDir, 'tasks', safeName(task.instance_id));
      const workspace = path.join(cfg.workspace.root, rid, safeName(seq.id), safeName(task.instance_id));
      fs.mkdirSync(taskDir, { recursive: true });

      const row = {
        instance_id: task.instance_id,
        sequence_id: seq.id,
        sequence_position: task.sequence_position,
        repo: task.repo,
        base_commit: task.base_commit,
        kind: 'task',
        status: 'error',
        error: null,
        started_at: new Date().toISOString(),
        duration_ms: 0,
        agent: null,
        patch_files: [],
        patch_chars: 0,
        resolved: cfg.grader.type === 'command' ? false : null,
        resolved_source: cfg.grader.type === 'command' ? 'command' : 'swebench',
        grader: null,
        memory: null,
      };
      const t0 = Date.now();
      try {
        prepareWorkspace(task, cfg, workspace, { log });
        appendJsonl(instancesFile, toSwebenchInstance(task));

        const agentRes = await runAgent({ cfg, provider, task, workspace, taskDir, seqEnv, log });
        writeAgentLog(taskDir, agentRes);
        const patch = collectPatch(workspace);
        fs.writeFileSync(path.join(taskDir, 'agent.patch'), patch);
        const stats = patchStats(patch);
        row.patch_files = stats.files;
        row.patch_chars = stats.chars;
        appendJsonl(predictionsFile, {
          instance_id: task.instance_id,
          model_patch: patch,
          model_name_or_path: meta.provider,
        });
        row.agent = {
          status: agentRes.status,
          duration_ms: agentRes.duration_ms,
          steps: agentRes.steps ?? null,
          tool_calls: agentRes.tool_calls ?? null,
          tool_ok: agentRes.tool_ok ?? null,
          tokens_in: agentRes.tokens_in ?? null,
          tokens_out: agentRes.tokens_out ?? null,
          final_text: (agentRes.final_text || '').slice(0, 1500),
          error: agentRes.error || null,
        };
        if (agentRes.status === 'error') row.error = agentRes.error || 'agent error';
        row.status = agentRes.status === 'timeout' ? 'timeout' : agentRes.status === 'error' ? 'error' : 'completed';

        // Wait for Smarter Memory's async SessionStart catch-up extraction before grading / next task,
        // so the next task's hooks can already see what was just learned.
        const after = await drainMemory(seqEnv, cfg, { timeoutMs: cfg.memory.drain_timeout_ms, log });
        if (after && memoryBefore) {
          row.memory = { ...deltaMetrics(memoryBefore, after), totals_after: after.totals };
        }
        if (after) memoryBefore = after;

        if (cfg.grader.type === 'command') {
          const grade = gradeWithCommand({
            task,
            workspace,
            command: cfg.grader.command,
            timeoutMs: cfg.grader.timeout_ms,
            taskDir,
            log,
          });
          row.resolved = grade.resolved;
          row.resolved_source = grade.resolved_source;
          row.grader = grade.grader_detail;
        } else {
          row.resolved = null;
          row.resolved_source = 'swebench';
          row.grader = { type: 'swebench', status: 'pending', hint: 'run `node eval/cli.mjs grade-swebench --run-dir <runDir>` after the run' };
        }
      } catch (e) {
        row.status = 'error';
        row.error = String(e?.stack || e?.message || e).slice(0, 2000);
        log(`  [error] ${row.error.split('\n')[0]}`);
      } finally {
        row.duration_ms = Date.now() - t0;
        if (!cfg.workspace.keep) {
          try {
            fs.rmSync(workspace, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }
      appendJsonl(tasksFile, row);
      rows.push(row);
      done.set(row.instance_id, row);
      const mark = row.resolved === true ? '✅ resolved' : row.resolved === false ? '❌ unresolved' : '⏳ pending';
      log(`[task ${processed}/${totalTasks}] ${row.instance_id}: ${mark} (${Math.round(row.duration_ms / 100) / 10}s)`);
    }
    stopMemoryDaemon(seqEnv, cfg);
    // interim report after each sequence
    writeReport({ runDir, rows, summary: aggregateRun(rows, { metricsParams: cfg.metrics, meta }) });
  }

  const summary = aggregateRun(rows, { metricsParams: cfg.metrics, meta });
  const files = writeReport({ runDir, rows, summary });
  meta.finished_at = new Date().toISOString();
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  log(
    `\n[run] done: ${summary.totals.resolved}/${summary.totals.recorded} recorded tasks resolved` +
      ` (success_rate=${summary.totals.success_rate ?? 'n/a'}, pending=${summary.totals.pending})`,
  );
  log(`[run] report: ${files.summary}`);
  return { runDir, runId: rid, rows, summary, files };
}
