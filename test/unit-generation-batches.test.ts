import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { rawRequest } from '../src/daemon/client';
import { DaemonServer } from '../src/daemon/server';
import { sourceKeyFor, type SessionRef, type SourceProject } from '../src/discovery';
import {
  combineFactPacks,
  groupSelectedByRoot,
  generateSelectionByRoot,
  normalizeGenerateSessions,
  partitionPacks,
  MAX_COMBINED_FACT_PACK_CHARS,
} from '../src/deposit/batches';
import { depositSessions } from '../src/deposit/engine';
import { FactPack } from '../src/deposit/stage1';
import { MockRunner } from '../src/llm/mock-runner';
import { LLMRequest, LLMResult, LLMRunner } from '../src/llm/runner';
import { defaultMemoryConfig, DEFAULT_PAGES } from '../src/memory-config';
import { resolveProject } from '../src/project-resolver';
import { selectSessions } from '../src/selection';
import { sessionKey, sessionKeyOf } from '../src/session-key';
import { Store } from '../src/store/store';
import { MemoryConfig } from '../src/types';
import { canonicalPath, sha256, sleep } from '../src/util';
import { cleanupSandbox, makeSandbox, writeJsonl, writeResolvedConfig, type Sandbox } from './helpers';

function packFixture(id: string, text: string): FactPack {
  return {
    session_id: id,
    text,
    stats: {
      original_chars: text.length,
      kept_chars: text.length,
      reduction_ratio: 0,
      command_count: 0,
      file_count: 0,
      key_line_count: 0,
      dropped_output_chars: 0,
    },
  };
}

function codexMessage(role: 'user' | 'assistant', text: string, ts?: number): unknown {
  return {
    ...(ts !== undefined ? { timestamp: new Date(ts).toISOString() } : {}),
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    },
  };
}

function codexMeta(id: string, cwd: string, ts?: number): unknown {
  return {
    ...(ts !== undefined ? { timestamp: new Date(ts).toISOString() } : {}),
    type: 'session_meta',
    payload: { id, cwd },
  };
}

/** Write a substantial (~6k fact-pack chars) Codex session with a unique marker and inspectable files. */
function writeLargeSession(sb: Sandbox, id: string, cwd: string, marker: string): string {
  const file = path.join(sb.root, 'large-sessions', `${id}.jsonl`);
  const records: unknown[] = [
    codexMeta(id, cwd),
    codexMessage('user', `约定：${marker} 所有接口禁止直接返回裸数组。`),
  ];
  for (let i = 0; i < 3; i++) {
    const paths = Array.from({ length: 5 }, (_, j) => `src/${marker}/module-${i}-${j}-${'a'.repeat(32)}.ts`).join(' ');
    records.push(
      codexMessage(
        'assistant',
        `约定：${marker}-note-${i} 禁止忽略错误；${'规则说明与边界条件。'.repeat(90)} 涉及文件 ${paths}`,
      ),
    );
  }
  for (let i = 0; i < 10; i++) {
    const callId = `call-${marker}-${i}`;
    records.push({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'shell',
        call_id: callId,
        arguments: JSON.stringify({ command: [`npm test -- ${marker}-${i}`] }),
      },
    });
    records.push({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: callId,
        output: `exit code: 1\nAssertionError: ${marker} failure at src/${marker}/case-${i}.ts`,
      },
    });
  }
  writeJsonl(file, records);
  return file;
}

function singlePageConfig(overrides: { minChanges?: number; enabled?: boolean } = {}): MemoryConfig {
  const base = defaultMemoryConfig();
  const convention = base.pages.find((p) => p.id === 'convention') ?? DEFAULT_PAGES[1];
  return {
    ...base,
    pages: [convention],
    dream: {
      ...base.dream,
      enabled: overrides.enabled ?? true,
      min_changes: overrides.minChanges ?? 1,
    },
  };
}

function parseExtractionCalls(requests: LLMRequest[]): LLMRequest[] {
  return requests.filter((r) => r.purpose === 'deposit_extract');
}

function sourceProjectFor(harness: 'codex' | 'claude', root: string, sessions: SessionRef[]): SourceProject {
  return {
    harness,
    projectId: canonicalPath(root),
    sourceKey: sourceKeyFor(harness, canonicalPath(root)),
    name: path.basename(root),
    root,
    sessions,
  };
}

test('partitionPacks: ordered greedy partition includes separator lengths and preserves over-long packs', () => {
  assert.deepEqual(partitionPacks([], 100), []);
  const sep = '\n\n---\n\n';
  assert.equal(sep.length, 7);

  const p1 = packFixture('a', 'A'.repeat(10));
  const p2 = packFixture('b', 'B'.repeat(10));
  const p3 = packFixture('c', 'C'.repeat(10));
  const packs = [p1, p2, p3];

  // Exact combined length p1+sep+p2 = 27; budget 27 fits two, 26 splits after p1.
  assert.deepEqual(partitionPacks(packs, 27).map((b) => b.map((p) => p.session_id)), [['a', 'b'], ['c']]);
  assert.deepEqual(partitionPacks(packs, 26).map((b) => b.map((p) => p.session_id)), [['a'], ['b'], ['c']]);

  // Realistic total > 16,000 chars partitioned under the default budget with flat equality.
  const big = ['s1', 's2', 's3'].map((id) => packFixture(id, `# SESSION ${id}\n${'X'.repeat(7000)}`));
  const batches = partitionPacks(big, MAX_COMBINED_FACT_PACK_CHARS);
  assert.deepEqual(batches.flat(), big);
  assert.deepEqual(batches.map((b) => b.length), [2, 1]);
  for (const b of batches) {
    assert.ok(b.reduce((n, p) => n + p.text.length, 0) + sep.length * (b.length - 1) <= MAX_COMBINED_FACT_PACK_CHARS);
  }

  // A single over-long pack stays alone and uses the existing compression rule, keeping its header.
  const over = packFixture('over', `# SESSION over\n${'Z'.repeat(500)}`);
  const part = partitionPacks([over], 100);
  assert.deepEqual(part.flat(), [over]);
  const rendered = combineFactPacks(part[0], 100);
  assert.ok(rendered.length <= 100);
  assert.ok(rendered.includes('# SESSION over'));
});

test('generate dispatch: groups a cross-source selection by landing root and preserves source keys/boundaries', async () => {
  const rootA = canonicalPath('/work/shop');
  const rootB = canonicalPath('/work/other');
  const codexA = sourceKeyFor('codex', rootA);
  const claudeA = sourceKeyFor('claude', rootA);
  const codexB = sourceKeyFor('codex', rootB);
  const refA: SessionRef = { sourceKey: codexA, sessionId: 'a1', path: '/a1.jsonl', lastActiveMs: 10 };
  const refAClaude: SessionRef = { sourceKey: claudeA, sessionId: 'a1', path: '/a1-claude.jsonl', lastActiveMs: 9 };
  const refB: SessionRef = { sourceKey: codexB, sessionId: 'b1', path: '/b1.jsonl', lastActiveMs: 8 };
  const projects = [
    sourceProjectFor('codex', rootA, [refA]),
    sourceProjectFor('claude', rootA, [refAClaude]),
    sourceProjectFor('codex', rootB, [refB]),
  ];

  const selection = selectSessions(
    projects,
    { mode: 'manual', explicitSessions: [sessionKey(refA), sessionKey(refB), sessionKey(refAClaude)] },
    Date.parse('2026-12-29T12:00:00Z'),
  );
  assert.equal(selection.selected.length, 3);

  const groups = groupSelectedByRoot(projects, selection.selected);
  assert.deepEqual(
    groups.map((g) => [g.root, g.source_keys, g.selected.map((s) => sessionKey(s))]),
    [
      [rootA, [codexA, claudeA], [sessionKey(refA), sessionKey(refAClaude)]],
      [rootB, [codexB], [sessionKey(refB)]],
    ],
  );

  const dispatched: Array<{ root: string; params: Record<string, unknown> }> = [];
  await generateSelectionByRoot(projects, {
    ...selection,
    skipped: [{ sourceKey: claudeA, sessionId: 'old-a', path: '/old.jsonl', lastActiveMs: 1, reason: 'not_requested' }],
  }, {
    trigger: 'manual',
    dispatch: async (root, params) => {
      dispatched.push({ root, params });
      return {
        project: { project_key: `p_${root}`, name: path.basename(root), roots: [root] },
        mode: 'manual',
        trigger: 'manual',
        job_id: null,
        status: 'empty',
        extraction: {
          status: 'empty',
          sessions_selected: 0,
          sessions_processed: 0,
          sessions_failed: 0,
          sessions_skipped: [],
          sessions: [],
          batches: [],
          pages: [],
          totals: { created: 0, updated: 0, invalidated: 0, skipped: 0, guards: 0, tokens_in: 0, tokens_out: 0, llm_calls: 0 },
          duration_ms: 0,
        },
        dream: { auto: false, scheduled: false, job_id: null, reason: 'disabled', changed: 0, trigger: 'deposit' },
        duration_ms: 0,
        tokens_in: 0,
        tokens_out: 0,
        usage: { tokens_in: 0, tokens_out: 0, llm_calls: 0 },
        source_keys: [],
        errors: [],
        selection_skipped: [],
      };
    },
  });

  assert.deepEqual(dispatched.map((d) => d.root), [rootA, rootB]);
  assert.equal(dispatched[0].params.cwd, rootA);
  assert.deepEqual(
    (dispatched[0].params.selected as Array<Record<string, unknown>>).map((s) => [s.sourceKey, s.sessionId, s.path]),
    [
      [codexA, 'a1', '/a1.jsonl'],
      [claudeA, 'a1', '/a1-claude.jsonl'],
    ],
  );
  assert.deepEqual(dispatched[0].params.selection_skipped, [
    { sourceKey: claudeA, sessionId: 'old-a', reason: 'not_requested', path: '/old.jsonl', lastActiveMs: 1 },
  ]);
  assert.equal((dispatched[1].params.selection_skipped as unknown[] | undefined) ?? undefined, undefined);

  // Normalization keeps source key + incremental boundary and dedupes by source-qualified key.
  const normalized = normalizeGenerateSessions({
    selected: [
      { sourceKey: codexA, sessionId: 'a1', path: '/a1.jsonl', incrementalFromMs: 1234 },
      { sourceKey: claudeA, sessionId: 'a1', path: '/a1-claude.jsonl' },
      { sourceKey: codexA, sessionId: 'a1', path: '/a1.jsonl', incrementalFromMs: 1234 },
    ],
  });
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].incrementalFromMs, 1234);
  assert.equal(normalized[1].sourceKey, claudeA);
});

test('depositSessions batching: second batch failure isolates tail sessions and retry never repeats successful batches', async () => {
  const sb = makeSandbox('generation-batches');
  try {
    const cfg = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      llmMode: 'mock',
    });
    const store = new Store(cfg.dbPath);
    const project = resolveProject({ cwd: sb.projectDir });
    store.upsertProject(project);
    const memCfg = singlePageConfig({ minChanges: 1 });
    const workspace = canonicalPath(sb.projectDir);
    const sourceKey = sourceKeyFor('codex', workspace);
    const sessions = ['large-1', 'large-2', 'large-3', 'large-4'].map((id) => ({
      session_id: id,
      sourceKey,
      transcript_path: writeLargeSession(sb, id, sb.projectDir, id.replace('-', '')),
      cwd: sb.projectDir,
    }));
    const keyOf = (s: { session_id: string; sourceKey: string }) =>
      sessionKey({ sourceKey: s.sourceKey, sessionId: s.session_id });
    assert.equal(store.hasSessionHash(keyOf(sessions[0]), sha256(fs.readFileSync(sessions[0].transcript_path))), false);

    const mock = new MockRunner();
    const seenPrompts: string[] = [];
    let extractCalls = 0;
    const failingSecondBatch: LLMRunner = {
      name: 'fail-second-batch',
      async run(req: LLMRequest): Promise<LLMResult> {
        if (req.purpose === 'deposit_extract') {
          extractCalls++;
          seenPrompts.push((req.context as any)?.factPack ?? req.prompt);
          if (extractCalls >= 2) throw new Error('second batch model unavailable');
        }
        return mock.run(req);
      },
    };

    const first = await depositSessions(store, failingSecondBatch, cfg, {
      projectKey: project.project_key,
      sessions,
      kind: 'deposit',
      config: memCfg,
    });

    // The constructed fact packs total > 16,000 chars and partition into 2 batches of 2 sessions.
    assert.ok(first.batches!.length === 2, `expected 2 batches, got ${first.batches!.length}`);
    assert.deepEqual(first.batches!.map((b) => b.status), ['done', 'failed']);
    assert.deepEqual(first.batches!.map((b) => b.session_ids), [
      ['large-1', 'large-2'],
      ['large-3', 'large-4'],
    ]);
    assert.ok(first.batches!.reduce((n, b) => n + b.chars, 0) > 16_000);

    // Every session (including tail failures) has a traceable outcome.
    const byId = new Map(first.sessions!.map((o) => [o.session_id, o]));
    assert.equal(byId.get('large-1')?.status, 'processed');
    assert.equal(byId.get('large-2')?.status, 'processed');
    assert.equal(byId.get('large-1')?.batch_index, 0);
    for (const id of ['large-3', 'large-4']) {
      assert.equal(byId.get(id)?.status, 'failed');
      assert.equal(byId.get(id)?.reason, 'batch_failed');
      assert.equal(byId.get(id)?.batch_index, 1);
      assert.match(byId.get(id)?.error ?? '', /second batch model unavailable/);
    }
    assert.equal(first.sessions_failed, 2);
    assert.equal(first.sessions_processed, 2);
    assert.equal(first.note, 'partial_failure');
    assert.equal(first.totals.errors, 1);

    const hashes = sessions.map((s) => sha256(fs.readFileSync(s.transcript_path)));
    assert.equal(store.hasSessionHash(keyOf(sessions[0]), hashes[0]), true);
    assert.equal(store.hasSessionHash(keyOf(sessions[1]), hashes[1]), true);
    const failedKey = keyOf(sessions[2]);
    assert.equal(store.hasSessionHash(failedKey, hashes[2]), false);
    assert.equal(store.hasSessionHash(keyOf(sessions[3]), hashes[3]), false);
    // Only the first two sessions were recorded in progress.
    assert.equal(store.getSession(keyOf(sessions[2])), null);
    assert.equal(store.getSession(keyOf(sessions[3])), null);

    // Prompt for batch 1 contained only its own two sessions.
    assert.equal(parseExtractionCalls([]).length, 0);
    assert.ok(seenPrompts.length >= 2);
    assert.equal(seenPrompts[0].includes('large-3'), false);
    assert.ok(seenPrompts[1].includes('large-3') && seenPrompts[1].includes('large-4'));
    assert.equal(seenPrompts[1].includes('large-1'), false);

    // Retry with a healthy runner: successful batch is skipped (no duplicate LLM/items), failed tail succeeds.
    const firstBatchItems = store.listItems(project.project_key).map((i) => ({ id: i.id, version: i.version }));
    const revisionsBefore = store.latestRevisionId(project.project_key);
    const retryRequests: LLMRequest[] = [];
    const healthy: LLMRunner = {
      name: 'healthy',
      async run(req) {
        retryRequests.push(req);
        return mock.run(req);
      },
    };
    const retry = await depositSessions(store, healthy, cfg, {
      projectKey: project.project_key,
      sessions,
      kind: 'deposit',
      config: memCfg,
    });
    assert.equal(retry.batches!.length, 1);
    assert.deepEqual(retry.batches![0].session_ids, ['large-3', 'large-4']);
    assert.equal(retry.batches![0].status, 'done');
    assert.equal(retry.sessions_processed, 2);
    assert.equal(retry.sessions_failed, 0);
    const retrySkipped = retry.sessions_skipped.map((s) => [s.session_id, s.reason]);
    assert.ok(retrySkipped.some(([id, reason]) => id === 'large-1' && reason === 'already_deposited'));
    assert.ok(retrySkipped.some(([id, reason]) => id === 'large-2' && reason === 'already_deposited'));
    assert.equal(retry.totals.llm_calls, 1, 'retry only calls the model for the failed batch');
    assert.ok(retryRequests.every((r) => !String((r.context as any)?.factPack ?? '').includes('large-1')));
    assert.equal(store.hasSessionHash(failedKey, hashes[2]), true);
    assert.equal(store.hasSessionHash(keyOf(sessions[3]), hashes[3]), true);
    for (const row of firstBatchItems) {
      const after = store.getItem(row.id)!;
      assert.equal(after.version, row.version, 'successful batch items are not re-applied on retry');
    }
    assert.ok(store.latestRevisionId(project.project_key) > revisionsBefore);

    // Repeating the exact selection is now a zero-LLM no-op.
    const noopRequests: LLMRequest[] = [];
    const noop = await depositSessions(
      store,
      { name: 'noop', async run(req) { noopRequests.push(req); return mock.run(req); } },
      cfg,
      { projectKey: project.project_key, sessions, kind: 'deposit', config: memCfg },
    );
    assert.equal(noop.sessions_processed, 0);
    assert.equal(noop.batches!.length, 0);
    assert.equal(noopRequests.length, 0);
    assert.equal(noop.sessions_skipped.length, 4);

    store.close();
  } finally {
    cleanupSandbox(sb);
  }
});

test('depositSessions: incremental boundary limits extraction and fully-clipped/empty sessions are not marked success', async () => {
  const sb = makeSandbox('generation-boundary');
  try {
    const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, llmMode: 'mock' });
    const store = new Store(cfg.dbPath);
    const project = resolveProject({ cwd: sb.projectDir });
    store.upsertProject(project);
    const memCfg = singlePageConfig();
    const boundary = Date.parse('2026-12-29T12:00:00.000Z');
    const file = path.join(sb.root, 'boundary.jsonl');
    writeJsonl(file, [
      codexMeta('inc-1', sb.projectDir, boundary - 60_000),
      codexMessage('user', '约定：旧历史里的规则禁止进入增量提取', boundary - 50_000),
      codexMessage('assistant', '旧历史回复', boundary - 40_000),
      codexMessage('user', '约定：启用后的新规则必须进入提取', boundary + 10_000),
      codexMessage('assistant', '已确认新规则。', boundary + 20_000),
    ]);

    const prompts: string[] = [];
    const runner: LLMRunner = {
      name: 'capture',
      async run(req) {
        prompts.push((req.context as any)?.factPack ?? req.prompt);
        return new MockRunner().run(req);
      },
    };
    const summary = await depositSessions(store, runner, cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'inc-1', transcript_path: file, cwd: sb.projectDir, incrementalFromMs: boundary }],
      kind: 'deposit',
      config: memCfg,
    });
    assert.equal(summary.sessions_processed, 1);
    assert.ok(prompts.length > 0);
    assert.ok(prompts.every((p) => !p.includes('旧历史里的规则')));
    assert.ok(prompts.some((p) => p.includes('启用后的新规则必须进入提取')));

    // Only pre-boundary records remain after filtering -> empty slice, never marked processed.
    const staleFile = path.join(sb.root, 'stale.jsonl');
    writeJsonl(staleFile, [
      codexMeta('stale-1', sb.projectDir, boundary - 60_000),
      codexMessage('user', '约定：纯旧内容', boundary - 50_000),
    ]);
    const staleHash = sha256(fs.readFileSync(staleFile));
    const stale = await depositSessions(store, runner, cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'stale-1', transcript_path: staleFile, cwd: sb.projectDir, incrementalFromMs: boundary }],
      kind: 'deposit',
      config: memCfg,
    });
    assert.equal(stale.sessions_processed, 0);
    assert.equal(stale.sessions_failed, 0);
    assert.deepEqual(stale.sessions_skipped, [{ session_id: 'stale-1', reason: 'empty_transcript' }]);
    assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'stale-1' }), staleHash), false);

    // A batch budget too small to retain even the session header marks it skipped/truncated, not success.
    const clippedFile = path.join(sb.root, 'clipped.jsonl');
    writeJsonl(clippedFile, [
      codexMeta('clip-1', sb.projectDir),
      codexMessage('user', '约定：超长内容在极端预算下也不能被标成成功'),
      codexMessage('assistant', '已确认。'),
    ]);
    const clippedHash = sha256(fs.readFileSync(clippedFile));
    const clipped = await depositSessions(store, new MockRunner(), cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'clip-1', transcript_path: clippedFile, cwd: sb.projectDir }],
      kind: 'deposit',
      config: memCfg,
      maxBatchChars: 4,
    });
    assert.equal(clipped.sessions_processed, 0);
    assert.deepEqual(clipped.sessions_skipped, [{ session_id: 'clip-1', reason: 'truncated' }]);
    assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'clip-1' }), clippedHash), false);

    store.close();
  } finally {
    cleanupSandbox(sb);
  }
});

test('generate RPC: batches one landing root across sources, reports outcomes, schedules dream once, and exposes recent_jobs', async () => {
  const sb = makeSandbox('generation-rpc');
  const cfg = getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    socketPath: sb.socketPath,
    debounceMs: 10,
    idleTimeoutMs: 60_000,
    dreamAuto: true,
  });
  writeResolvedConfig(sb.projectDir, singlePageConfig({ minChanges: 1, enabled: true }));
  const workspace = canonicalPath(sb.projectDir);
  const codexSource = sourceKeyFor('codex', workspace);
  const claudeSource = sourceKeyFor('claude', workspace);
  const files = ['rpc-1', 'rpc-2', 'rpc-3', 'rpc-4'].map((id) =>
    writeLargeSession(sb, id, sb.projectDir, id.replace('-', '')),
  );
  const lowSignalFile = path.join(sb.root, 'low-signal.jsonl');
  writeJsonl(lowSignalFile, [
    codexMeta('low-1', sb.projectDir),
    codexMessage('user', '你好，看下 ls'),
    codexMessage('assistant', '目录为空。'),
  ]);

  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  const mock = new MockRunner();
  let extractCalls = 0;
  let failSecondBatch = true;
  const runner: LLMRunner = {
    name: 'rpc-runner',
    async run(req: LLMRequest): Promise<LLMResult> {
      if (req.purpose === 'deposit_extract') {
        extractCalls++;
        if (failSecondBatch && extractCalls >= 2) throw new Error('model failed on batch 2');
      }
      return mock.run(req);
    },
  };
  const server = new DaemonServer({ ...cfg, debounceMs: 10 }, store, runner);
  assert.equal(await server.listen(), true);
  try {
    const selected = [
      { sourceKey: codexSource, sessionId: 'rpc-1', path: files[0] },
      { sourceKey: claudeSource, sessionId: 'rpc-2', path: files[1] },
      { sourceKey: codexSource, sessionId: 'rpc-3', path: files[2] },
      { sourceKey: claudeSource, sessionId: 'rpc-4', path: files[3] },
      { sourceKey: codexSource, sessionId: 'low-1', path: lowSignalFile },
    ];
    const report = await rawRequest<any>(cfg.socketPath, 'generate', {
      cwd: sb.projectDir,
      mode: 'manual',
      trigger: 'manual',
      selected,
      selection_skipped: [{ sourceKey: codexSource, sessionId: 'old-1', reason: 'out_of_window' }],
    }, 20_000);

    // Partial failure is visible with every session traceable; failed batch stays retryable.
    assert.equal(report.status, 'partial');
    assert.equal(report.project.project_key, project.project_key);
    assert.equal(report.trigger, 'manual');
    assert.deepEqual(report.source_keys, [codexSource, claudeSource]);
    assert.equal(report.extraction.batches.length, 2);
    assert.deepEqual(report.extraction.batches.map((b: any) => b.status), ['done', 'failed']);
    assert.equal(report.extraction.sessions_processed, 2);
    assert.equal(report.extraction.sessions_failed, 2);
    assert.equal(report.extraction.sessions_skipped.find((s: any) => s.session_id === 'low-1')?.reason, 'low_signal');
    assert.equal(report.extraction.sessions.find((s: any) => s.session_id === 'rpc-1')?.source_key, codexSource);
    assert.equal(report.extraction.sessions.find((s: any) => s.session_id === 'rpc-2')?.source_key, claudeSource);
    assert.equal(report.extraction.sessions.find((s: any) => s.session_id === 'rpc-3')?.status, 'failed');
    assert.equal(report.extraction.sessions.find((s: any) => s.session_id === 'rpc-4')?.status, 'failed');
    assert.ok(report.errors.some((e: any) => /model failed on batch 2/.test(e.error)));
    assert.match(report.error, /batch/);
    assert.equal(report.selection_skipped.length, 1);
    assert.equal(report.selection_skipped[0].reason, 'out_of_window');
    assert.ok(report.job_id !== null);
    assert.equal(report.dream.scheduled, true);
    assert.equal(report.dream.reason, 'scheduled');
    assert.ok(report.dream.job_id !== null);
    assert.ok(report.usage.tokens_in > 0 && report.usage.tokens_out > 0);

    // Failed tail hashes are absent; successful batch hashes recorded with their source keys.
    const hashes = files.map((f) => sha256(fs.readFileSync(f)));
    assert.equal(store.hasSessionHash(sessionKey({ sourceKey: codexSource, sessionId: 'rpc-1' }), hashes[0]), true);
    assert.equal(store.hasSessionHash(sessionKey({ sourceKey: claudeSource, sessionId: 'rpc-2' }), hashes[1]), true);
    assert.equal(store.hasSessionHash(sessionKey({ sourceKey: codexSource, sessionId: 'rpc-3' }), hashes[2]), false);
    assert.equal(store.hasSessionHash(sessionKey({ sourceKey: claudeSource, sessionId: 'rpc-4' }), hashes[3]), false);

    // Only one dream job was enqueued for the landing root despite multiple batches.
    const dreamJobs = store.listRecentJobs(project.project_key, 20).filter((j) => j.kind === 'dream');
    assert.equal(dreamJobs.length, 1);

    // recent_jobs exposes manual task source, result, duration, usage, skipped sessions and errors.
    const recent = await rawRequest<any>(cfg.socketPath, 'recent_jobs', { cwd: sb.projectDir, limit: 10 }, 5_000);
    const generateJob = recent.jobs.find((j: any) => j.id === report.job_id);
    assert.ok(generateJob);
    assert.equal(generateJob.kind, 'generate');
    assert.equal(generateJob.trigger, 'manual');
    assert.deepEqual(generateJob.source_keys, [codexSource, claudeSource]);
    assert.ok(generateJob.duration_ms >= 0);
    assert.ok(generateJob.usage.tokens_in > 0 && generateJob.usage.tokens_out > 0 && generateJob.usage.llm_calls > 0);
    assert.ok(generateJob.skipped.some((s: any) => s.session_id === 'low-1' && s.reason === 'low_signal'));
    assert.ok(generateJob.errors.some((e: any) => e.session_id === 'rpc-3'));
    assert.equal(generateJob.result.status, 'partial');
    assert.equal(generateJob.result.extraction.batches.length, 2);

    // Retry after the model recovers: successful batch is skipped, only tail batch runs, dream not duplicated.
    failSecondBatch = false;
    extractCalls = 0;
    const firstBatchItems = store.listItems(project.project_key).map((i) => ({ id: i.id, version: i.version }));
    const retry = await rawRequest<any>(cfg.socketPath, 'generate', {
      cwd: sb.projectDir,
      mode: 'manual',
      selected,
    }, 20_000);
    assert.equal(retry.status, 'done');
    assert.equal(retry.extraction.batches.length, 1);
    assert.deepEqual(retry.extraction.batches[0].session_ids.sort(), ['rpc-3', 'rpc-4']);
    assert.equal(retry.extraction.sessions_processed, 2);
    assert.equal(extractCalls, 1);
    assert.ok(
      retry.extraction.sessions_skipped.some((s: any) => s.session_id === 'rpc-1' && s.reason === 'already_deposited'),
    );
    assert.equal(store.hasSessionHash(sessionKey({ sourceKey: codexSource, sessionId: 'rpc-3' }), hashes[2]), true);
    assert.equal(store.hasSessionHash(sessionKey({ sourceKey: claudeSource, sessionId: 'rpc-4' }), hashes[3]), true);
    for (const row of firstBatchItems) {
      assert.equal(store.getItem(row.id)!.version, row.version);
    }

    // Auto-dream job history carries source/usage/duration fields as well.
    await sleep(30);
    await rawRequest(cfg.socketPath, 'drain', {}, 20_000);
    const recentAfter = await rawRequest<any>(cfg.socketPath, 'recent_jobs', { cwd: sb.projectDir, limit: 20 }, 5_000);
    const dreamJob = recentAfter.jobs.find((j: any) => j.kind === 'dream');
    assert.ok(dreamJob);
    assert.equal(dreamJob.trigger, 'auto');
    assert.ok(dreamJob.duration_ms >= 0);
    assert.equal(typeof dreamJob.usage.tokens_in, 'number');
  } finally {
    (server as any).shuttingDown = true;
    if ((server as any).idleTimer) clearTimeout((server as any).idleTimer);
    (server as any).server?.close();
    store.close();
    cleanupSandbox(sb);
  }
});

test('generate RPC: all batches failing marks the job failed and retry processes every session', async () => {
  const sb = makeSandbox('generation-all-fail');
  const cfg = getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    socketPath: sb.socketPath,
    debounceMs: 10,
    idleTimeoutMs: 60_000,
    dreamAuto: false,
  });
  writeResolvedConfig(sb.projectDir, singlePageConfig({ minChanges: 1 }));
  const workspace = canonicalPath(sb.projectDir);
  const sourceKey = sourceKeyFor('codex', workspace);
  const files = ['all-1', 'all-2'].map((id) => writeLargeSession(sb, id, sb.projectDir, id.replace('-', '')));
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  const mock = new MockRunner();
  let broken = true;
  const runner: LLMRunner = {
    name: 'toggle',
    async run(req) {
      if (broken) throw new Error('provider unavailable');
      return mock.run(req);
    },
  };
  const server = new DaemonServer({ ...cfg, dreamAuto: false }, store, runner);
  assert.equal(await server.listen(), true);
  try {
    const selected = files.map((file, i) => ({ sourceKey, sessionId: `all-${i + 1}`, path: file }));
    const failed = await rawRequest<any>(cfg.socketPath, 'generate', { cwd: sb.projectDir, selected }, 20_000);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.dream.scheduled, false);
    assert.ok(failed.dream.reason);
    assert.ok(failed.extraction.sessions.every((s: any) => s.status === 'failed'));
    assert.equal(failed.extraction.sessions_processed, 0);
    for (let i = 0; i < files.length; i++) {
      assert.equal(store.hasSessionHash(sessionKey({ sourceKey, sessionId: `all-${i + 1}` }), sha256(fs.readFileSync(files[i]))), false);
    }
    const recent = await rawRequest<any>(cfg.socketPath, 'recent_jobs', { limit: 5, cwd: sb.projectDir }, 5_000);
    const job = recent.jobs.find((j: any) => j.id === failed.job_id);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /provider unavailable/);
    assert.ok(job.errors.length > 0);

    // Retry succeeds and records every session hash.
    broken = false;
    const ok = await rawRequest<any>(cfg.socketPath, 'generate', { cwd: sb.projectDir, selected }, 20_000);
    assert.equal(ok.status, 'done');
    assert.equal(ok.extraction.sessions_processed, 2);
    assert.equal(ok.extraction.sessions_failed, 0);
    for (let i = 0; i < files.length; i++) {
      assert.equal(store.hasSessionHash(sessionKey({ sourceKey, sessionId: `all-${i + 1}` }), sha256(fs.readFileSync(files[i]))), true);
    }

    // Reject a selection dispatched to the wrong landing root.
    const otherRoot = path.join(sb.root, 'other-project');
    fs.mkdirSync(otherRoot, { recursive: true });
    await assert.rejects(
      rawRequest(cfg.socketPath, 'generate', { cwd: sb.projectDir, root: otherRoot, selected }, 5_000),
      /root/,
    );
  } finally {
    (server as any).shuttingDown = true;
    if ((server as any).idleTimer) clearTimeout((server as any).idleTimer);
    (server as any).server?.close();
    store.close();
    cleanupSandbox(sb);
  }
});
