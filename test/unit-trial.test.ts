import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { depositSessions } from '../src/deposit/engine';
import { sourceKeyFor, type SessionRef } from '../src/discovery';
import { MockRunner } from '../src/llm/mock-runner';
import { LLMRequest, LLMResult, LLMRunner, LLMUsage } from '../src/llm/runner';
import { defaultMemoryConfig } from '../src/memory-config';
import { selectSessions } from '../src/selection';
import { sessionKeyOf } from '../src/session-key';
import { Store } from '../src/store/store';
import { runTrial } from '../src/trial';
import { estimateUsage, formatTokenPair, USAGE_REFERENCE_SAMPLE, type UsageSample } from '../src/usage';
import { sha256 } from '../src/util';
import { cleanupSandbox, makeSandbox, writeSession, writeJsonl } from './helpers';

class RecordingRunner implements LLMRunner {
  name = 'recording';
  calls: string[] = [];
  constructor(
    private inner: LLMRunner = new MockRunner(),
    private opts: { usage?: LLMUsage | null; error?: Error } = {},
  ) {}
  async run(req: LLMRequest): Promise<LLMResult> {
    this.calls.push(req.purpose);
    if (this.opts.error) throw this.opts.error;
    const res = await this.inner.run(req);
    if (this.opts.usage === null) return { ...res, usage: { input_tokens: null, output_tokens: null } };
    if (this.opts.usage) return { ...res, usage: this.opts.usage };
    return res;
  }
}

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sm-trial-${prefix}-`));
}

function cleanup(root: string): void {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function codexMessage(role: 'user' | 'assistant', text: string): unknown {
  return {
    timestamp: '2026-12-28T10:00:00.000Z',
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    },
  };
}

function codexShellCall(callId: string, cmd: string, output: string, exit: number): unknown[] {
  return [
    {
      timestamp: '2026-12-28T10:00:01.000Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', call_id: callId, arguments: JSON.stringify({ command: [cmd] }) },
    },
    {
      timestamp: '2026-12-28T10:00:02.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: callId, output: `exit code: ${exit}\n${output}` },
    },
  ];
}

function writeCodexTranscript(file: string, id: string, cwd: string, records: unknown[]): string {
  const jsonl = [
    { timestamp: '2026-12-28T09:59:59.000Z', type: 'session_meta', payload: { id, cwd } },
    ...records,
  ];
  writeJsonl(file, jsonl);
  return file;
}

function progressSnapshot(store: Store): unknown {
  return {
    sessions: store.db
      .prepare(
        'SELECT session_key, session_id, transcript_hash, deposit_count FROM sessions ORDER BY session_key',
      )
      .all(),
    items: store.db.prepare('SELECT COUNT(*) AS n FROM items').get(),
    revisions: store.db.prepare('SELECT COUNT(*) AS n FROM revisions').get(),
    jobs: store.db.prepare('SELECT COUNT(*) AS n FROM jobs').get(),
    metrics: store.db.prepare('SELECT COUNT(*) AS n FROM metrics').get(),
    dream_jobs: store.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE kind = 'dream'`).get(),
  };
}

function makeRef(file: string, sessionId: string, sourceKey: string, lastActiveMs = Date.now()): SessionRef {
  return { sourceKey, sessionId, path: file, lastActiveMs };
}

test('usage preview: missing samples are unknown and make zero model calls', () => {
  const runner = new RecordingRunner();
  const est = estimateUsage([], 5, { model: 'chosen' });
  assert.equal(est.known, false);
  assert.equal(est.sample_count, 0);
  assert.equal(est.sessions, 5);
  assert.equal(est.calls, null);
  assert.equal(est.duration_ms, null);
  assert.equal(est.tokens_in, null);
  assert.equal(est.tokens_out, null);
  assert.equal(est.source, 'none');
  assert.match(est.basis, /未知/);
  assert.deepEqual(runner.calls, [], 'usage preview must never call the model');
});

test('usage preview: same-model similar-scale samples report sample count; mismatches are unknown', () => {
  const samples: UsageSample[] = [
    {
      kind: 'extract',
      model: 'chosen',
      sessions: 5,
      calls: 5,
      duration_ms: 28_000,
      tokens_in: 28_082,
      tokens_out: 3_441,
      source: 'local',
    },
    {
      kind: 'extract',
      model: 'other',
      sessions: 5,
      calls: 5,
      duration_ms: 9_999,
      tokens_in: 100,
      tokens_out: 10,
      source: 'local',
    },
    {
      kind: 'reconcile',
      model: 'chosen',
      sessions: 5,
      calls: 1,
      duration_ms: 39_500,
      tokens_in: 24_590,
      tokens_out: 5_189,
      source: 'local',
    },
  ];

  const est = estimateUsage(samples, 5, { model: 'chosen' });
  assert.equal(est.known, true);
  assert.equal(est.sample_count, 1, 'only one same-model similar-scale extract sample qualifies');
  assert.equal(est.source, 'local');
  assert.equal(est.sessions, 5);
  assert.equal(est.calls, 5);
  assert.equal(est.duration_ms, 28_000);
  assert.equal(est.tokens_in, 28_082);
  assert.equal(est.tokens_out, 3_441);
  assert.match(est.basis, /1 条/);
  assert.match(est.basis, /chosen/);

  const scaled = estimateUsage(samples, 6, { model: 'chosen' });
  assert.equal(scaled.sample_count, 1);
  assert.equal(scaled.duration_ms, Math.round((28_000 / 5) * 6));
  assert.equal(scaled.tokens_in, Math.round((28_082 / 5) * 6));
  assert.equal(scaled.tokens_out, Math.round((3_441 / 5) * 6));

  const wrongModel = estimateUsage(samples, 5, { model: 'missing' });
  assert.equal(wrongModel.known, false);
  assert.equal(wrongModel.sample_count, 0);
  assert.equal(wrongModel.tokens_in, null);

  const wrongScale = estimateUsage(samples, 1, { model: 'chosen' });
  assert.equal(wrongScale.known, false, '5-session records are not a similar scale for 1 session');
  assert.equal(wrongScale.tokens_in, null);
});

test('usage preview: samples without token usage stay unknown instead of zero', () => {
  const est = estimateUsage(
    [
      {
        kind: 'extract',
        model: 'chosen',
        sessions: 5,
        calls: 5,
        duration_ms: 12_000,
        tokens_in: null,
        tokens_out: null,
        source: 'local',
      },
    ],
    5,
    { model: 'chosen' },
  );
  assert.equal(est.known, true);
  assert.equal(est.sample_count, 1);
  assert.equal(est.duration_ms, 12_000);
  assert.equal(est.tokens_in, null);
  assert.equal(est.tokens_out, null);
  assert.notEqual(est.tokens_in, 0);
  assert.equal(formatTokenPair(est.tokens_in, est.tokens_out), '未知 / 未知');
});

test('usage reference: 2026-12-28 agy record separates extract and reconcile and cannot extrapolate one session', () => {
  const ref = USAGE_REFERENCE_SAMPLE;
  assert.equal(ref.recorded_at, '2026-12-28');
  assert.equal(ref.channel, 'agy');
  const extract = ref.samples.find((s) => s.kind === 'extract');
  const reconcile = ref.samples.find((s) => s.kind === 'reconcile');
  assert.ok(extract && reconcile);
  assert.deepEqual(
    [extract.sessions, extract.duration_ms, extract.tokens_in, extract.tokens_out],
    [5, 28_000, 28_082, 3_441],
  );
  assert.deepEqual(
    [reconcile.duration_ms, reconcile.tokens_in, reconcile.tokens_out],
    [39_500, 24_590, 5_189],
  );
  assert.match(ref.note, /两阶段/);
  assert.match(ref.note, /不代表计价或时长承诺/);
  assert.match(ref.note, /不能推算单会话试用费用/);

  const oneSession = estimateUsage(ref.samples, 1, { model: 'agy' });
  assert.equal(oneSession.known, false);
});

test('trial: valid session runs one extract, skips reconcile/apply/dream and preserves progress', async () => {
  const sb = makeSandbox('trial-valid');
  const stateStore = new Store(path.join(sb.root, 'state', 'memory.db'));
  try {
    const sourceKey = sourceKeyFor('codex', sb.projectDir);
    const file = writeSession(sb, {
      id: 'trial-valid',
      cwd: sb.projectDir,
      user: '约定：禁止在生产代码里写 console.log。这个项目用 pnpm 跑测试。',
      assistant: '好的，已记下这条约定。',
      commands: [{ cmd: 'pnpm test', output: 'All tests passed', exit: 0 }],
      files: ['src/app.ts'],
    });
    const ref = makeRef(file, 'trial-valid', sourceKey);
    stateStore.recordSession({
      session_id: 'prior-session',
      source_key: sourceKey,
      project_key: 'p_prior',
      cwd: sb.projectDir,
      transcript_path: file,
      transcript_hash: 'prior-hash',
    });

    const runner = new RecordingRunner();
    const progressBefore = progressSnapshot(stateStore);
    const result = await runTrial(ref, runner, { config: defaultMemoryConfig() });
    const progressAfter = progressSnapshot(stateStore);

    assert.equal(result.ok, true);
    assert.equal(result.status, 'extracted');
    assert.deepEqual(result.calls, ['deposit_extract']);
    assert.equal(result.call_count, 1);
    assert.deepEqual(runner.calls, ['deposit_extract'], 'reconcile and dreaming must not run');
    assert.ok(result.items.length > 0, 'trial returns temporary sample items');
    assert.ok(result.pages.length >= 1);
    assert.ok(result.items.every((it) => typeof it.page === 'string' && it.op === 'create'));
    assert.equal(result.usage_known, true);
    assert.equal(typeof result.tokens_in, 'number');
    assert.equal(typeof result.tokens_out, 'number');
    assert.ok(result.duration_ms >= 0);
    assert.deepEqual(progressAfter, progressBefore, 'trial must not write formal progress, items, jobs or metrics');
    assert.equal((progressAfter as { dream_jobs: { n: number } }).dream_jobs.n, 0);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false, 'trial must not create project assets');
    assert.deepEqual(fs.readdirSync(sb.home), [], 'trial must not touch host/global config');

    assert.equal(stateStore.hasSessionHash(sessionKeyOf({ sourceKey, session_id: 'trial-valid' }), sha256(fs.readFileSync(file))), false);
    const project = {
      harness: 'codex' as const,
      projectId: sb.projectDir,
      sourceKey,
      name: 'repo',
      root: sb.projectDir,
      sessions: [ref],
    };
    const selection = selectSessions([project], { mode: 'cold' }, Date.now());
    assert.ok(selection.selected.some((s) => s.sessionId === 'trial-valid'), 'session remains formally selectable');

    const cfg = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
      llmMode: 'mock',
    });
    const formalStore = new Store(cfg.dbPath);
    try {
      const summary = await depositSessions(formalStore, new MockRunner(), cfg, {
        projectKey: 'p_formal',
        sessions: [{ session_id: 'trial-valid', sourceKey, transcript_path: file, cwd: sb.projectDir }],
        kind: 'deposit',
        config: defaultMemoryConfig(),
      });
      assert.equal(summary.sessions_processed, 1, 'trial must not consume the session hash for formal deposit');
      assert.deepEqual(summary.sessions_skipped, []);
      assert.ok(summary.totals.created >= 1);
    } finally {
      formalStore.close();
    }
  } finally {
    stateStore.close();
    cleanupSandbox(sb);
  }
});

test('trial: empty session makes zero calls and does not substitute other history', async () => {
  const root = makeTempRoot('empty');
  try {
    const dir = path.join(root, 'sessions');
    const emptyFile = writeCodexTranscript(path.join(dir, 'empty.jsonl'), 'trial-empty', '/work/shop', []);
    writeCodexTranscript(path.join(dir, 'other-valid.jsonl'), 'other-valid', '/work/shop', [
      codexMessage('user', '约定：禁止在生产代码里写 console.log。'),
      ...codexShellCall('c1', 'pnpm test', 'All tests passed', 0),
    ]);
    const runner = new RecordingRunner();
    const result = await runTrial(makeRef(emptyFile, 'trial-empty', sourceKeyFor('codex', '/work/shop')), runner, {
      config: defaultMemoryConfig(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'empty');
    assert.equal(result.session.sessionId, 'trial-empty');
    assert.equal(result.session.path, emptyFile);
    assert.deepEqual(result.calls, []);
    assert.equal(result.call_count, 0);
    assert.deepEqual(result.items, []);
    assert.equal(result.tokens_in, null);
    assert.equal(result.tokens_out, null);
    assert.deepEqual(runner.calls, [], 'empty session must not call the model or pick another session');
  } finally {
    cleanup(root);
  }
});

test('trial: low-signal session makes zero calls and returns no sample', async () => {
  const root = makeTempRoot('low-signal');
  try {
    const file = writeCodexTranscript(path.join(root, 'low.jsonl'), 'trial-low', '/work/shop', [
      codexMessage('user', '你好，帮我看下 git status'),
      codexMessage('assistant', '工作区干净，在 main 分支。'),
      ...codexShellCall('c1', 'git status -sb', '## main', 0),
    ]);
    const runner = new RecordingRunner();
    const result = await runTrial(makeRef(file, 'trial-low', sourceKeyFor('codex', '/work/shop')), runner, {
      config: defaultMemoryConfig(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'low_signal');
    assert.deepEqual(result.calls, []);
    assert.equal(result.call_count, 0);
    assert.deepEqual(result.items, []);
    assert.equal(result.tokens_in, null);
    assert.deepEqual(runner.calls, []);
  } finally {
    cleanup(root);
  }
});

test('trial: request failure is surfaced once without retry or scope expansion', async () => {
  const root = makeTempRoot('failure');
  try {
    const file = writeCodexTranscript(path.join(root, 'valid.jsonl'), 'trial-fail', '/work/shop', [
      codexMessage('user', '约定：禁止在生产代码里写 console.log。'),
      ...codexShellCall('c1', 'pnpm test', 'AssertionError: boom', 1),
    ]);
    const runner = new RecordingRunner(new MockRunner(), {
      error: new Error('API request failed (HTTP 401): Bearer sk-secret-value'),
    });
    const result = await runTrial(makeRef(file, 'trial-fail', sourceKeyFor('codex', '/work/shop')), runner, {
      config: defaultMemoryConfig(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.calls, ['deposit_extract']);
    assert.equal(result.call_count, 1);
    assert.deepEqual(runner.calls, ['deposit_extract'], 'no retry, reconcile or fallback session');
    assert.ok(result.error && result.error.includes('HTTP 401'));
    assert.ok(!result.error!.includes('sk-secret-value'), 'error output must not echo secrets');
    assert.deepEqual(result.items, []);
    assert.equal(result.tokens_in, null);
    assert.equal(result.tokens_out, null);
  } finally {
    cleanup(root);
  }
});

test('trial: missing provider usage stays unknown, never zero', async () => {
  const root = makeTempRoot('no-usage');
  try {
    const file = writeCodexTranscript(path.join(root, 'valid.jsonl'), 'trial-no-usage', '/work/shop', [
      codexMessage('user', '约定：禁止在生产代码里写 console.log。'),
      ...codexShellCall('c1', 'pnpm test', 'All tests passed', 0),
    ]);
    const runner = new RecordingRunner(new MockRunner(), { usage: null });
    const result = await runTrial(makeRef(file, 'trial-no-usage', sourceKeyFor('codex', '/work/shop')), runner, {
      config: defaultMemoryConfig(),
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'extracted');
    assert.deepEqual(result.calls, ['deposit_extract']);
    assert.equal(result.usage_known, false);
    assert.equal(result.tokens_in, null);
    assert.equal(result.tokens_out, null);
    assert.notEqual(result.tokens_in, 0);
    assert.equal(formatTokenPair(result.tokens_in, result.tokens_out), '未知 / 未知');
  } finally {
    cleanup(root);
  }
});

test('trial: resolves default config read-only and creates no project or host files', async () => {
  const sb = makeSandbox('trial-readonly');
  try {
    const file = writeSession(sb, {
      id: 'trial-readonly',
      cwd: sb.projectDir,
      user: '约定：禁止在生产代码里写 console.log。',
      assistant: '好的。',
      commands: [],
      files: [],
    });
    const runner = new RecordingRunner();
    const result = await runTrial(makeRef(file, 'trial-readonly', sourceKeyFor('codex', sb.projectDir)), runner, {
      cwd: sb.projectDir,
    });
    assert.equal(result.status, 'extracted');
    assert.deepEqual(runner.calls, ['deposit_extract']);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);
    assert.equal(fs.existsSync(sb.socketPath), false);
    assert.deepEqual(fs.readdirSync(sb.home), []);
  } finally {
    cleanupSandbox(sb);
  }
});
