import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATASET_PIN } from './config.mjs';

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Locate the SWE-Bench-CL dataset file:
 *   1. dataset.path (explicit local file)
 *   2. dataset.cache_dir/<pinned file>
 *   3. download the pinned raw file from GitHub and verify its sha256
 */
export async function ensureDatasetFile(datasetCfg, { log = () => {}, url = DATASET_PIN.url, file = DATASET_PIN.file, sha256 = DATASET_PIN.sha256 } = {}) {
  if (datasetCfg.path) {
    const file2 = path.resolve(datasetCfg.path);
    if (!fs.existsSync(file2)) throw new Error(`dataset.path not found: ${file2}`);
    return { file: file2, source: 'path' };
  }
  const cacheFile = path.join(datasetCfg.cache_dir, file);
  if (fs.existsSync(cacheFile)) return { file: cacheFile, source: 'cache' };
  if (datasetCfg.auto_download === false) {
    throw new Error(`SWE-Bench-CL dataset not found at ${cacheFile} and dataset.auto_download=false`);
  }
  log(`[dataset] downloading ${file} from pinned SWE-Bench-CL source …`);
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`failed to download dataset (${res.status} ${res.statusText}): ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = sha256Hex(buf);
  if (sha256 && actual !== sha256) {
    throw new Error(`dataset sha256 mismatch: expected ${sha256}, got ${actual}`);
  }
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const tmp = `${cacheFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, cacheFile);
  log(`[dataset] cached at ${cacheFile} (${buf.length} bytes, sha256 ok)`);
  return { file: cacheFile, source: 'download' };
}

function toList(v) {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map(String);
      if (typeof parsed === 'string') return [parsed];
    } catch {
      /* not JSON — fall through */
    }
    // Python-style repr such as "['tests/test_a.py::test_x', 'tests/test_b.py::test_y']"
    if (s.startsWith('[') && s.endsWith(']')) {
      try {
        const parsed = JSON.parse(s.replace(/'/g, '"'));
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {
        /* fall through */
      }
      return s
        .slice(1, -1)
        .split(',')
        .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    }
    return s
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeTask(raw, { sequenceId, position, phase = null }) {
  const ev = raw.evaluation ?? {};
  const md = raw.metadata ?? {};
  const cl = raw.continual_learning ?? {};
  const t = raw.task ?? {};
  const instanceId = md.instance_id ?? raw.instance_id;
  return {
    instance_id: String(instanceId),
    repo: String(md.repo ?? raw.repo),
    sequence_id: sequenceId,
    sequence_position: Number(cl.sequence_position ?? position),
    base_commit: String(md.base_commit ?? raw.base_commit),
    created_at: md.created_at ?? raw.created_at ?? null,
    difficulty: md.difficulty ?? raw.difficulty ?? null,
    difficulty_score: cl.difficulty_score ?? raw.difficulty_score ?? null,
    problem_statement: String(t.problem_statement ?? raw.problem_statement ?? ''),
    hints_text: String(t.hints_text ?? raw.hints_text ?? ''),
    patch: String(ev.patch ?? raw.patch ?? ''),
    test_patch: String(ev.test_patch ?? raw.test_patch ?? ''),
    FAIL_TO_PASS: toList(ev.FAIL_TO_PASS ?? raw.FAIL_TO_PASS_list ?? raw.FAIL_TO_PASS),
    PASS_TO_PASS: toList(ev.PASS_TO_PASS ?? raw.PASS_TO_PASS_list ?? raw.PASS_TO_PASS),
    modified_files: Array.isArray(cl.modified_files) ? cl.modified_files : [],
    dependencies: Array.isArray(cl.dependencies) ? cl.dependencies : [],
    phase,
    environment_setup_commit: raw.environment_setup_commit ?? null,
    version: raw.version ?? null,
  };
}

/** Parse either SWE-Bench-CL-Curriculum.json or SWE-Bench-CL-Task-Stream.json. */
export function parseDataset(json) {
  if (json && Array.isArray(json.sequences)) {
    const sequences = json.sequences.map((seq) => ({
      id: String(seq.id),
      repo: String(seq.repo),
      num_tasks: Number(seq.num_tasks ?? seq.tasks?.length ?? 0),
      statistics: seq.statistics ?? null,
      tasks: (seq.tasks ?? []).map((raw, i) =>
        normalizeTask(raw, { sequenceId: String(seq.id), position: i + 1 }),
      ),
    }));
    sequences.sort((a, b) => a.id.localeCompare(b.id));
    return {
      format: 'curriculum',
      meta: json.metadata ?? {},
      evaluation_metrics: json.evaluation_metrics ?? null,
      sequences,
    };
  }

  // Task-Stream: { T_1: [...], ..., metadata }
  const phases = Object.keys(json ?? {})
    .filter((k) => /^T_\d+$/.test(k) && Array.isArray(json[k]))
    .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
  if (phases.length) {
    const byRepo = new Map();
    for (const phase of phases) {
      for (const raw of json[phase]) {
        const repo = raw.repo;
        if (!byRepo.has(repo)) byRepo.set(repo, []);
        byRepo.get(repo).push({ raw, phase });
      }
    }
    const sequences = Array.from(byRepo.entries()).map(([repo, entries]) => {
      const id = `${repo.replace(/\//g, '_')}_sequence`;
      return {
        id,
        repo,
        num_tasks: entries.length,
        statistics: null,
        tasks: entries.map((e, i) =>
          normalizeTask(e.raw, { sequenceId: id, position: i + 1, phase: e.phase }),
        ),
      };
    });
    sequences.sort((a, b) => a.id.localeCompare(b.id));
    return {
      format: 'task-stream',
      meta: json.metadata ?? {},
      evaluation_metrics: null,
      sequences,
    };
  }

  throw new Error('Unrecognized dataset format: expected SWE-Bench-CL Curriculum (sequences[]) or Task-Stream (T_1..T_n)');
}

export async function loadDataset(cfg, { log = () => {} } = {}) {
  const { file, source } = await ensureDatasetFile(cfg.dataset, { log });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const dataset = parseDataset(raw);
  dataset.file = file;
  dataset.source = source;
  dataset.sha256 = sha256Hex(fs.readFileSync(file));
  const totalTasks = dataset.sequences.reduce((n, s) => n + s.tasks.length, 0);
  dataset.counts = { sequences: dataset.sequences.length, tasks: totalTasks };
  if (dataset.format === 'curriculum' && dataset.meta?.num_sequences && dataset.meta.num_sequences !== dataset.sequences.length) {
    log(`[dataset] warning: metadata.num_sequences=${dataset.meta.num_sequences} but parsed ${dataset.sequences.length}`);
  }
  return dataset;
}

/**
 * Filter sequences / tasks.
 *  - sequences: array of sequence ids (or repo names) to keep; null = all
 *  - limit: keep first N tasks of each selected sequence (CL streams are ordered!)
 *  - taskIds: keep only these instance ids
 */
export function selectDataset(dataset, { sequences = null, limit = null, taskIds = null } = {}) {
  let seqs = dataset.sequences;
  if (sequences && sequences.length) {
    const wanted = new Set(sequences);
    seqs = seqs.filter((s) => wanted.has(s.id) || wanted.has(s.repo));
  }
  const ids = taskIds && taskIds.length ? new Set(taskIds) : null;
  const out = [];
  for (const s of seqs) {
    let tasks = s.tasks;
    if (ids) tasks = tasks.filter((t) => ids.has(t.instance_id));
    if (limit != null) tasks = tasks.slice(0, Math.max(0, Number(limit)));
    if (!tasks.length) continue;
    out.push({ ...s, tasks });
  }
  return {
    ...dataset,
    sequences: out,
    selected: { sequences: out.length, tasks: out.reduce((n, s) => n + s.tasks.length, 0) },
  };
}

export function datasetSummary(dataset) {
  return dataset.sequences.map((s) => ({
    id: s.id,
    repo: s.repo,
    tasks: s.tasks.length,
    difficulties: s.statistics?.difficulty_distribution ?? null,
  }));
}

/** SWE-bench instance schema JSONL rows (for `swebench.harness.run_evaluation --dataset_name <file>`). */
export function toSwebenchInstance(task) {
  return {
    repo: task.repo,
    instance_id: task.instance_id,
    base_commit: task.base_commit,
    patch: task.patch,
    test_patch: task.test_patch,
    problem_statement: task.problem_statement,
    hints_text: task.hints_text,
    created_at: task.created_at,
    version: task.version ?? '',
    environment_setup_commit: task.environment_setup_commit ?? '',
    FAIL_TO_PASS: JSON.stringify(task.FAIL_TO_PASS),
    PASS_TO_PASS: JSON.stringify(task.PASS_TO_PASS),
  };
}