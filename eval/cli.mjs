#!/usr/bin/env node
/**
 * Smarter Memory × SWE-Bench-CL evaluation CLI.
 *
 *   node eval/cli.mjs <command> [options]
 *
 * Commands: doctor | list-sequences | export-instances | run | report | grade-swebench | smoke | help
 * Zero third-party dependencies (Node >= 22: built-in fetch / node:test / child_process).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, DATASET_PIN, loadConfig, defaultConfig, redactConfig } from './lib/config.mjs';
import { loadDataset, selectDataset, datasetSummary, toSwebenchInstance, ensureDatasetFile } from './lib/dataset.mjs';
import { aggregateRun } from './lib/metrics.mjs';
import { writeReport, loadRunForReport, writeComparison } from './lib/report.mjs';
import { runEvaluation, defaultRunId } from './lib/runner.mjs';
import { applySwebenchReport, gradeWithSwebench, predictionsJsonlPath } from './lib/graders.mjs';
import { runSmoke } from './lib/smoke.mjs';
import { expandHome } from './lib/config.mjs';
import { resolveLocalCodexProvider, describeLocalCodexProvider } from './lib/codex-config.mjs';

function parseArgs(argv) {
  const opts = {};
  const positional = [];
  const aliases = { c: 'config', s: 'sequence', l: 'limit', o: 'out', h: 'help', r: 'run-dir' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      let key = a.slice(2);
      let val;
      const eq = key.indexOf('=');
      if (eq >= 0) {
        val = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (key.startsWith('no-')) {
        opts[key.slice(3)] = false;
        continue;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        val = argv[++i];
      } else {
        val = true;
      }
      if (key === 'keep' || key === 'dry-run' || key === 'json' || key === 'help' || key === 'stdout') opts[key] = val === true ? true : val !== 'false';
      else if (key === 'resume') opts.resume = val === true ? true : val !== 'false';
      else opts[key] = val;
    } else if (a.startsWith('-') && a.length > 1 && aliases[a.slice(1)]) {
      const key = aliases[a.slice(1)];
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) opts[key] = argv[++i];
      else opts[key] = true;
    } else positional.push(a);
  }
  return { cmd: positional[0] || 'help', args: positional.slice(1), opts };
}

function splitList(v) {
  if (v === true || v === undefined || v === null) return null;
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildOverrides(opts) {
  const o = {};
  if (opts.condition) o.condition = opts.condition;
  if (opts.agent) o.agent = { type: opts.agent };
  if (opts.provider || opts.model) {
    o.provider = {};
    if (opts.provider) o.provider.type = opts.provider;
    if (opts.model) o.provider.model = opts.model;
  }
  if (opts.grader) o.grader = { type: opts.grader };
  if (opts['grader-command']) o.grader = { ...(o.grader || {}), command: opts['grader-command'] };
  if (opts['run-id']) o.run = { ...(o.run || {}), run_id: opts['run-id'] };
  if (opts.sequence) o.run = { ...(o.run || {}), sequences: splitList(opts.sequence) };
  if (opts.limit !== undefined) o.run = { ...(o.run || {}), limit: Number(opts.limit) };
  if (opts.task) o.run = { ...(o.run || {}), task_ids: splitList(opts.task) };
  if (opts.resume === false) o.run = { ...(o.run || {}), resume: false };
  if (opts['no-resume']) o.run = { ...(o.run || {}), resume: false };
  if (opts['dataset-path']) o.dataset = { path: opts['dataset-path'] };
  if (opts['max-steps']) o.agent = { ...(o.agent || {}), max_steps: Number(opts['max-steps']) };
  if (opts['max-workers']) o.grader = { ...(o.grader || {}), swebench: { max_workers: Number(opts['max-workers']) } };
  if (opts.keep) o.workspace = { keep: true };
  return o;
}

function loadCtx(opts) {
  const cfgPath = opts.config || null;
  const cfg = loadConfig(cfgPath, buildOverrides(opts));
  return { cfg, cfgPath };
}

function which(bin) {
  const res = spawnSync('bash', ['-lc', `command -v ${bin}`], { encoding: 'utf8', timeout: 10000 });
  return res.status === 0 ? (res.stdout || '').trim() : null;
}

function cmdVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  console.log(`smarter-memory-eval ${pkg.version} (engine: swebench-cl, node ${process.version})`);
}

async function cmdDoctor(opts) {
  const { cfg, cfgPath } = loadCtx(opts);
  const lines = [];
  const add = (level, name, detail = '') => lines.push({ level, name, detail });
  add('ok', 'node', `${process.version} (${process.platform}/${process.arch})`);
  add('ok', 'repo root', REPO_ROOT);
  add('ok', 'config', cfgPath ? path.resolve(cfgPath) : '(built-in defaults)');
  add('ok', 'condition / agent / grader', `${cfg.condition} / ${cfg.agent.type} / ${cfg.grader.type}`);

  const local = resolveLocalCodexProvider(cfg, process.env);
  add(local.configExists ? 'ok' : 'warn', 'local codex config', `${local.configPath}${local.configExists ? '' : ' (not found — falling back to openai defaults)'}`);
  add('ok', 'local codex provider', describeLocalCodexProvider(local));

  if (cfg.agent.type === 'mini') {
    add('ok', 'provider', `${cfg.provider.type} (model=${cfg.provider.model || (cfg.provider.type === 'codex' ? local.model || 'unset' : 'unset')})`);
    if (cfg.provider.type === 'openai') {
      const key = cfg.provider.api_key || (cfg.provider.api_key_env ? process.env[cfg.provider.api_key_env] : '') || process.env.OPENAI_API_KEY;
      add(key ? 'ok' : 'fail', 'api key', key ? 'present' : `missing — export ${cfg.provider.api_key_env || 'OPENAI_API_KEY'} or set provider.api_key`);
    } else if (cfg.provider.type === 'anthropic') {
      const key = cfg.provider.api_key || (cfg.provider.api_key_env ? process.env[cfg.provider.api_key_env] : '') || process.env.ANTHROPIC_API_KEY;
      add(key ? 'ok' : 'fail', 'api key', key ? 'present' : `missing — export ${cfg.provider.api_key_env || 'ANTHROPIC_API_KEY'} or set provider.api_key`);
    } else if (cfg.provider.type === 'mock') {
      add('warn', 'provider', 'mock provider — only for smoke/tests, not a real evaluation');
    } else if (cfg.provider.type === 'codex') {
      const model = cfg.provider.model || local.model;
      const baseUrl = cfg.provider.base_url || local.baseUrl;
      const envKey = cfg.provider.api_key_env || local.envKey || 'OPENAI_API_KEY';
      const key = cfg.provider.api_key || process.env[envKey] || local.authFileKey;
      add(model ? 'ok' : 'fail', 'model', model || `missing — set model in ${local.configPath} or provider.model`);
      add(baseUrl ? 'ok' : 'fail', 'base_url', baseUrl || `missing — configure [model_providers.${local.providerId}] base_url in ${local.configPath}`);
      add(key ? 'ok' : 'fail', 'api key', key ? `present (${envKey} / local codex auth)` : `missing — export ${envKey} (env_key in local codex config), or use --agent codex to reuse local Codex auth/Responses API`);
      if (local.wireApi === 'responses') add('warn', 'wire_api', 'local codex provider uses wire_api=responses; mini agent calls /chat/completions — use --agent codex unless your gateway also exposes chat/completions');
    }
  } else {
    const bin = cfg.agent.codex.bin || 'codex';
    const p = which(bin);
    add(p ? 'ok' : 'fail', 'codex binary', p || `${bin} not found in PATH`);
    if (p) {
      const v = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
      add(v.status === 0 ? 'ok' : 'warn', 'codex version', (v.stdout || v.stderr || '').trim().split('\n')[0] || 'unknown');
    }
    const explicitAuth = cfg.agent.codex.auth_source ? expandHome(cfg.agent.codex.auth_source) : null;
    const authOk = local.authExists || Boolean(explicitAuth && fs.existsSync(explicitAuth));
    add(authOk ? 'ok' : 'warn', 'codex auth', authOk ? `${local.authExists ? local.authFile : explicitAuth} (copied per sequence)` : `not found under ${local.codexHome} or auth_source — run \`codex login\``);
    add('ok', 'codex config inheritance', `isolated CODEX_HOME per sequence copies ${local.configPath} (provider/model preserved) + feature flags`);
    add('ok', 'codex sandbox', cfg.agent.codex.sandbox || 'workspace-write');
  }

  if (cfg.condition === 'smarter-memory') {
    const cli = cfg.memory.cli;
    add(fs.existsSync(cli) ? 'ok' : 'fail', 'smarter-memory CLI', fs.existsSync(cli) ? cli : `${cli} missing — run \`npm run build\` in the repo root`);
    add('ok', 'memory llm mode', cfg.memory.llm_mode || 'codex');
  } else {
    add('ok', 'memory condition', `${cfg.condition} — Smarter Memory hooks are not installed`);
  }

  const git = which('git');
  add(git ? 'ok' : 'fail', 'git', git || 'not found');
  const py = which('python3');
  add(py ? 'ok' : 'warn', 'python3', py || 'not found (needed for swebench grader)');
  if (py) {
    const mod = spawnSync('python3', ['-c', "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('swebench') else 1)"], { encoding: 'utf8', timeout: 20000 });
    add(mod.status === 0 ? 'ok' : 'warn', 'swebench python package', mod.status === 0 ? 'installed' : 'not installed — needed for grader.type=swebench');
  }
  const docker = which('docker');
  if (docker) {
    const info = spawnSync('docker', ['info'], { encoding: 'utf8', timeout: 15000 });
    add(info.status === 0 ? 'ok' : 'warn', 'docker', info.status === 0 ? 'daemon reachable' : 'installed but daemon not reachable');
  } else {
    add('warn', 'docker', 'not found — official SWE-Bench-CL grading (grader.type=swebench) requires Docker');
  }

  try {
    const cacheFile = path.join(cfg.dataset.cache_dir, DATASET_PIN.file);
    if (cfg.dataset.path) add(fs.existsSync(cfg.dataset.path) ? 'ok' : 'fail', 'dataset', `local file: ${path.resolve(cfg.dataset.path)}`);
    else if (fs.existsSync(cacheFile)) add('ok', 'dataset', `cached: ${cacheFile} (${fs.statSync(cacheFile).size} bytes)`);
    else add('warn', 'dataset', `not cached yet — first run downloads ${DATASET_PIN.file} (sha256 pinned) from ${DATASET_PIN.repo}@${DATASET_PIN.commit.slice(0, 8)}`);
  } catch (e) {
    add('warn', 'dataset', String(e.message || e));
  }

  console.log(`\nSmarter Memory eval doctor — condition=${cfg.condition}, agent=${cfg.agent.type}, grader=${cfg.grader.type}\n`);
  const icon = { ok: '✅', warn: '⚠️ ', fail: '❌' };
  for (const l of lines) console.log(`${icon[l.level]} ${l.name.padEnd(24)} ${l.detail}`);
  const fails = lines.filter((l) => l.level === 'fail');
  const warns = lines.filter((l) => l.level === 'warn');
  console.log(`\n${fails.length ? `❌ ${fails.length} blocking issue(s)` : '✅ ready for the configured condition'}${warns.length ? `, ⚠️  ${warns.length} warning(s)` : ''}`);
  if (opts.json) console.log(JSON.stringify({ lines, fails: fails.length, warns: warns.length }, null, 2));
  return fails.length ? 1 : 0;
}

async function cmdListSequences(opts) {
  const { cfg } = loadCtx(opts);
  const dataset = await loadDataset(cfg, { log: (m) => console.error(m) });
  const rows = datasetSummary(dataset);
  if (opts.json) {
    console.log(JSON.stringify({ format: dataset.format, counts: dataset.counts, sha256: dataset.sha256, sequences: rows }, null, 2));
    return 0;
  }
  console.log(`SWE-Bench-CL dataset — format=${dataset.format}, sequences=${dataset.counts.sequences}, tasks=${dataset.counts.tasks}`);
  console.log(`sha256=${dataset.sha256}  source=${dataset.source}`);
  console.log(`pinned: ${DATASET_PIN.repo}@${DATASET_PIN.commit.slice(0, 12)}`);
  console.log('');
  console.log('sequence'.padEnd(42), 'repo'.padEnd(30), 'tasks', '  phase/difficulty');
  for (const r of rows) {
    console.log(r.id.padEnd(42), String(r.repo).padEnd(30), String(r.tasks).padStart(5), ' ', r.difficulties ? JSON.stringify(r.difficulties) : '');
  }
  return 0;
}

async function cmdExportInstances(opts) {
  const { cfg } = loadCtx(opts);
  const dataset = await loadDataset(cfg, { log: (m) => console.error(m) });
  const selected = selectDataset(dataset, cfg.run);
  const tasks = selected.sequences.flatMap((s) => s.tasks);
  const out = path.resolve(opts.out || path.join(cfg.run.dir, 'swebench-instances.jsonl'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, tasks.map((t) => JSON.stringify(toSwebenchInstance(t))).join('\n') + '\n');
  console.log(`wrote ${tasks.length} instance(s) → ${out}`);
  if (opts['per-repo-dir']) {
    const dir = path.resolve(opts['per-repo-dir']);
    fs.mkdirSync(dir, { recursive: true });
    const byRepo = new Map();
    for (const t of tasks) {
      if (!byRepo.has(t.repo)) byRepo.set(t.repo, []);
      byRepo.get(t.repo).push(t);
    }
    for (const [repo, list] of byRepo) {
      const f = path.join(dir, `${repo.replace(/\//g, '__')}.jsonl`);
      fs.writeFileSync(f, list.map((t) => JSON.stringify(toSwebenchInstance(t))).join('\n') + '\n');
      console.log(`  ${repo}: ${list.length} → ${f}`);
    }
  }
  console.log('Use with: python -m swebench.harness.run_evaluation --dataset_name <file> --predictions_path <run>/predictions.jsonl ...');
  console.log('Note: every instance needs its Docker image (x86_64); building all SWE-bench-CL images is expensive — start with --limit 2.');
  return 0;
}

async function cmdRun(opts) {
  const { cfg } = loadCtx(opts);
  const dataset = await loadDataset(cfg, { log: (m) => console.error(m) });
  const selected = selectDataset(dataset, cfg.run);
  if (!selected.sequences.length) {
    console.error('No sequences selected. Check --sequence / --task / --limit.');
    return 1;
  }
  if (opts['dry-run']) {
    console.log(`[dry-run] run_id: ${cfg.run.run_id || defaultRunId(cfg)}`);
    console.log(`[dry-run] condition=${cfg.condition} agent=${cfg.agent.type} provider=${cfg.provider.type}:${cfg.provider.model || 'default'} grader=${cfg.grader.type}`);
    console.log(`[dry-run] dataset=${dataset.format} tasks=${selected.selected.tasks}/${dataset.counts.tasks} sequences=${selected.selected.sequences}/${dataset.counts.sequences}`);
    for (const s of selected.sequences) {
      console.log(`  - ${s.id} (${s.tasks.length} tasks, ${s.tasks[0].instance_id} … ${s.tasks[s.tasks.length - 1].instance_id})`);
    }
    return 0;
  }
  const res = await runEvaluation({ cfg, dataset: selected, runId: cfg.run.run_id || undefined, log: console.log });
  console.log(`\nmetrics: ${res.files.metrics}\nsummary: ${res.files.summary}`);
  return 0;
}

function latestRunDir(cfg) {
  const base = cfg.run.dir;
  if (!fs.existsSync(base)) return null;
  const dirs = fs
    .readdirSync(base)
    .map((d) => path.join(base, d))
    .filter((d) => fs.existsSync(path.join(d, 'tasks.jsonl')))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return dirs[0] || null;
}

function readRunMeta(runDir) {
  const f = path.join(runDir, 'run.json');
  if (!fs.existsSync(f)) return {};
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

async function cmdReport(opts) {
  if (opts.runs) {
    const dirs = String(opts.runs)
      .split(',')
      .map((s) => path.resolve(s.trim()));
    if (opts.out) fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    const { markdown } = writeComparison(dirs, opts.out || null);
    if (opts.out) console.log(`wrote ${path.resolve(opts.out)}`);
    if (!opts.out || opts.stdout) console.log(markdown);
    return 0;
  }
  const cfg = defaultConfig();
  const runDir = path.resolve(opts['run-dir'] || latestRunDir(cfg) || '');
  if (!runDir || !fs.existsSync(path.join(runDir, 'tasks.jsonl'))) {
    console.error('No run found. Pass --run-dir <dir> or run an evaluation first.');
    return 1;
  }
  const rows = loadRunForReport(runDir);
  const meta = readRunMeta(runDir);
  const metricsParams = meta.config?.metrics || cfg.metrics;
  const summary = aggregateRun(rows, { metricsParams, meta });
  const files = writeReport({ runDir, rows, summary });
  console.log(`wrote ${files.summary}\nwrote ${files.metrics}\nwrote ${files.learning_curve}`);
  if (opts.stdout) console.log(fs.readFileSync(files.summary, 'utf8'));
  return 0;
}

async function cmdGradeSwebench(opts) {
  const cfg = defaultConfig();
  let runDir = opts['run-dir'] ? path.resolve(opts['run-dir']) : latestRunDir(cfg);
  if (!runDir || !fs.existsSync(path.join(runDir, 'tasks.jsonl'))) {
    console.error('No run found. Pass --run-dir <dir>.');
    return 1;
  }
  const meta = readRunMeta(runDir);
  if (opts.report) {
    const res = applySwebenchReport(runDir, path.resolve(opts.report));
    const rows = loadRunForReport(runDir);
    const summary = aggregateRun(rows, { metricsParams: meta.config?.metrics || cfg.metrics, meta });
    writeReport({ runDir, rows, summary });
    console.log(`applied report: resolved ${res.summary.resolved_instances}/${res.summary.total_instances}, updated ${res.updated} row(s)`);
    console.log(`success_rate=${summary.totals.success_rate} (recorded=${summary.totals.recorded})`);
    return 0;
  }
  const instanceFile = path.join(runDir, 'instances.jsonl');
  const predictionsFile = predictionsJsonlPath(runDir);
  if (!fs.existsSync(instanceFile) || !fs.existsSync(predictionsFile)) {
    console.error(`Missing ${instanceFile} or ${predictionsFile}. Run the evaluation first.`);
    return 1;
  }
  if (opts['dry-run']) {
    console.log(`[dry-run] python3 -m swebench.harness.run_evaluation --dataset_name ${instanceFile} --predictions_path ${predictionsFile} --max_workers ${opts['max-workers'] || cfg.grader.swebench.max_workers} --run_id ${opts['run-id'] || meta.run_id} --report_dir ${path.join(runDir, 'swebench-report')}`);
    return 0;
  }
  const res = gradeWithSwebench({
    runDir,
    instanceFile,
    predictionsFile,
    reportDir: path.join(runDir, 'swebench-report'),
    runId: opts['run-id'] || meta.run_id || 'eval',
    maxWorkers: Number(opts['max-workers'] || cfg.grader.swebench.max_workers),
    log: console.log,
  });
  if (!res.ok || !res.report_file) {
    console.error(`SWE-bench harness failed (exit ${res.exit_code}): ${res.error || ''}\n${res.output_tail || ''}`);
    if (res.report_files?.length) console.error(`report files present: ${res.report_files.join(', ')}`);
    return 1;
  }
  const applied = applySwebenchReport(runDir, res.report_file);
  const rows = loadRunForReport(runDir);
  const summary = aggregateRun(rows, { metricsParams: meta.config?.metrics || cfg.metrics, meta });
  writeReport({ runDir, rows, summary });
  console.log(`resolved ${applied.summary.resolved_instances}/${applied.summary.total_instances}; success_rate=${summary.totals.success_rate}`);
  return 0;
}

async function cmdSmoke(opts) {
  const res = await runSmoke({ root: REPO_ROOT, keep: !!opts.keep, log: console.log });
  console.log(`\n${res.ok ? '✅ smoke passed' : '❌ smoke failed'} (${res.checks.filter((c) => c.ok).length}/${res.checks.length} checks)`);
  return res.ok ? 0 : 1;
}

function usage() {
  console.log(`Smarter Memory eval CLI (SWE-Bench-CL)

Usage: node eval/cli.mjs <command> [options]

Commands:
  doctor                 Check environment, provider keys, codex, docker, dataset cache
  list-sequences         List SWE-Bench-CL sequences (Curriculum or Task-Stream)
  export-instances       Export selected instances as SWE-bench JSONL (optionally --per-repo-dir)
  run                    Run (or resume) an evaluation over the selected sequences
  report                 Regenerate summary.md/metrics.json, or compare runs with --runs a,b,c
  grade-swebench         Grade a run with the official SWE-bench harness, or apply --report <json>
  smoke                  Offline end-to-end smoke (fixture repo + MockProvider + command grader)
  help                   Show this help

Common options:
  -c, --config <file>    JSON config (see eval/configs/)
  --condition <none|native|smarter-memory>
  --agent <mini|codex>   Agent backend (mini = provider-driven ReAct loop; codex = Codex CLI)
  --provider <codex|openai|anthropic|mock> --model <name>   (codex = inherit local ~/.codex/config.toml provider)
  --grader <command|swebench> [--grader-command "..."]
  --sequence <a,b> --limit <n> --task <instance_id,...>
  --run-id <id> --no-resume --keep --dry-run

Examples:
  node eval/cli.mjs smoke
  node eval/cli.mjs list-sequences
  node eval/cli.mjs run -c eval/configs/swebench-cl.codex.json --limit 2 --dry-run
  node eval/cli.mjs run -c eval/configs/swebench-cl.codex.json --condition smarter-memory --sequence pytest-dev_pytest_sequence
  node eval/cli.mjs report --run-dir eval/runs/<run_id>
  node eval/cli.mjs report --runs eval/runs/a,eval/runs/b --out eval/runs/compare.md
  node eval/cli.mjs grade-swebench --run-dir eval/runs/<run_id>
`);
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || cmd === 'help') {
    usage();
    return 0;
  }
  switch (cmd) {
    case 'version':
      cmdVersion();
      return 0;
    case 'doctor':
      return cmdDoctor(opts);
    case 'list-sequences':
      return cmdListSequences(opts);
    case 'export-instances':
      return cmdExportInstances(opts);
    case 'run':
      return cmdRun(opts);
    case 'report':
      return cmdReport(opts);
    case 'grade-swebench':
      return cmdGradeSwebench(opts);
    case 'smoke':
      return cmdSmoke(opts);
    default:
      console.error(`Unknown command: ${cmd}\n`);
      usage();
      return 2;
  }
}

main()
  .then((code) => {
    process.exitCode = code || 0;
  })
  .catch((e) => {
    console.error(`\nError: ${e?.message || e}`);
    if (process.env.EVAL_DEBUG) console.error(e.stack);
    process.exitCode = 1;
  });
