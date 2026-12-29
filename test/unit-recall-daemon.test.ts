import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { rawRequest } from '../src/daemon/client';
import { DaemonServer } from '../src/daemon/server';
import { MockRunner } from '../src/llm/mock-runner';
import { LLMRequest, LLMResult, LLMRunner } from '../src/llm/runner';
import { loadMemoryConfig } from '../src/memory-config';
import { cleanupIpcPath } from '../src/platform';
import { PagesResult } from '../src/protocol';
import { searchPage } from '../src/recall';
import { Store } from '../src/store/store';
import { SearchResult } from '../src/types';
import { sleep } from '../src/util';
import { cleanupSandbox, McpClient, makeSandbox, stopDaemon, writeSession } from './helpers';

function makeSlowRunner(delayMs: number, opts: { onRun?: (req: LLMRequest) => void } = {}): {
  runner: LLMRunner;
  getState: () => { calls: number; inFlight: number; maxConcurrent: number };
} {
  const inner = new MockRunner();
  let calls = 0;
  let inFlight = 0;
  let maxConcurrent = 0;
  const runner: LLMRunner = {
    name: 'slow-mock',
    async run(req: LLMRequest): Promise<LLMResult> {
      calls++;
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      opts.onRun?.(req);
      try {
        await sleep(delayMs);
        return await inner.run(req);
      } finally {
        inFlight--;
      }
    },
  };
  return {
    runner,
    getState: () => ({ calls, inFlight, maxConcurrent }),
  };
}

async function startInProcessDaemon(
  sb: ReturnType<typeof makeSandbox>,
  runner: LLMRunner,
  overrides: Partial<ReturnType<typeof getConfig>> = {},
): Promise<{
  cfg: ReturnType<typeof getConfig>;
  store: Store;
  server: DaemonServer;
  shutdownReasons: string[];
  close: () => Promise<void>;
}> {
  const cfg = getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    socketPath: sb.socketPath,
    debounceMs: 20,
    idleTimeoutMs: 60_000,
    dreamAuto: false,
    ...overrides,
  });
  const store = new Store(cfg.dbPath);
  const server = new DaemonServer(cfg, store, runner);
  const shutdownReasons: string[] = [];
  // Intercept shutdown so idle_timeout assertions never call process.exit(0) inside the test runner.
  (server as any).shutdown = async (reason: string) => {
    if ((server as any).shuttingDown) return;
    (server as any).shuttingDown = true;
    if ((server as any).idleTimer) clearTimeout((server as any).idleTimer);
    shutdownReasons.push(reason);
    try {
      (server as any).server?.close();
    } catch {
      /* ignore */
    }
    cleanupIpcPath(cfg.socketPath);
  };
  const ok = await server.listen();
  assert.equal(ok, true, 'in-process daemon should bind socket');
  await server.startBackgroundWork();
  return {
    cfg,
    store,
    server,
    shutdownReasons,
    close: async () => {
      await (server as any).shutdown('test_cleanup');
      try {
        store.close();
      } catch {
        /* ignore */
      }
    },
  };
}

test('daemon: active long-running bootstrap and dream RPCs do not trigger idle_timeout mid-flight', async () => {
  const sb = makeSandbox('idle-active');
  writeSession(sb, {
    id: 'sess-slow-1',
    cwd: sb.projectDir,
    user: '约定：所有写接口必须检查幂等键。',
    assistant: '已确认并在 src/api.ts 实现幂等校验。',
    commands: [{ cmd: 'npm test', output: 'ok', exit: 0 }],
    files: ['src/api.ts'],
  });
  const slow = makeSlowRunner(120);
  const d = await startInProcessDaemon(sb, slow.runner, { idleTimeoutMs: 70 });
  try {
    // 1. Long bootstrap exceeds idleTimeoutMs (multiple LLM page calls).
    const bootRes = await rawRequest<any>(d.cfg.socketPath, 'bootstrap', { k: 1, cwd: sb.projectDir }, 15_000);
    assert.equal(bootRes.sessions_processed, 1);
    assert.deepEqual(d.shutdownReasons, [], 'idle_timeout must not fire while bootstrap RPC is active');

    // 2. Long dream exceeds idleTimeoutMs.
    const dreamRes = await rawRequest<any>(d.cfg.socketPath, 'dream', { force: true, cwd: sb.projectDir }, 15_000);
    assert.equal(dreamRes.skipped, false);
    assert.deepEqual(d.shutdownReasons, [], 'idle_timeout must not fire while dream RPC is active');

    // 3. Once idle after RPC finishes, idle_timeout fires cleanly.
    const deadline = Date.now() + 2_000;
    while (d.shutdownReasons.length === 0 && Date.now() < deadline) {
      await sleep(20);
    }
    assert.deepEqual(d.shutdownReasons, ['idle_timeout']);
  } finally {
    await d.close();
    cleanupSandbox(sb);
  }
});

test('daemon: concurrent bootstrap and SessionStart catchup for the same session_id serialize without duplicate deposit', async () => {
  const sb = makeSandbox('session-lock');
  writeSession(sb, {
    id: 'sess-same',
    cwd: sb.projectDir,
    user: '约定：模块导出必须使用具名导出，禁止默认导出。',
    assistant: '已在 src/exports.ts 按约定改为具名导出。',
    commands: [{ cmd: 'npm test', output: 'ok', exit: 0 }],
    files: ['src/exports.ts'],
  });

  // Track which page requests are in-flight simultaneously to verify zero concurrent deposit runs.
  let activeDepositRuns = 0;
  let maxConcurrentRuns = 0;
  const origDepositLock = makeSlowRunner(60);
  const trackedRunner: LLMRunner = {
    name: 'tracked-slow-mock',
    async run(req: LLMRequest): Promise<LLMResult> {
      activeDepositRuns++;
      if (activeDepositRuns > maxConcurrentRuns) maxConcurrentRuns = activeDepositRuns;
      try {
        return await origDepositLock.runner.run(req);
      } finally {
        activeDepositRuns--;
      }
    },
  };

  const d = await startInProcessDaemon(sb, trackedRunner, { debounceMs: 5, idleTimeoutMs: 60_000 });
  try {
    // Order 1: bootstrap starts first, SessionStart catchup arrives mid-flight.
    const bootPromise = rawRequest<any>(
      d.cfg.socketPath,
      'bootstrap',
      { session_id: 'sess-same', cwd: sb.projectDir },
      15_000,
    );
    await sleep(25);
    const hookRes1 = await rawRequest<any>(
      d.cfg.socketPath,
      'hook',
      { event: 'SessionStart', session_id: 'sess-live-1', cwd: sb.projectDir },
      5_000,
    );
    assert.equal(hookRes1.note, 'enqueued');
    const [bootRes1] = await Promise.all([bootPromise, rawRequest(d.cfg.socketPath, 'drain', {}, 15_000)]);
    assert.equal(bootRes1.sessions_processed, 1);
    const jobsAfter1 = await rawRequest<any>(d.cfg.socketPath, 'recent_jobs', { limit: 5, cwd: sb.projectDir }, 5_000);
    const job1 = jobsAfter1.jobs.find((j: any) => j.kind === 'catchup');
    assert.equal(job1.status, 'done');
    assert.equal(job1.result.sessions_processed, 0, 'queued catchup should skip after bootstrap finishes');
    assert.ok(
      job1.result.sessions_skipped.some((s: any) => s.session_id === 'sess-same' && s.reason === 'already_deposited'),
    );
    assert.equal(maxConcurrentRuns, 1, 'bootstrap and catchup must not run concurrently for same session');

    // Order 2: SessionStart catchup starts first on a new session, bootstrap for same session arrives mid-flight.
    writeSession(sb, {
      id: 'sess-rev',
      cwd: sb.projectDir,
      user: '踩坑：CI 上 SQLite WAL 必须显式 close 否则文件锁残留。',
      assistant: '已在 src/db.ts 的 teardown 中显式 close。',
      commands: [{ cmd: 'npm test', output: 'Error: SQLITE_BUSY', exit: 1 }],
      files: ['src/db.ts'],
    });
    const hookRes2 = await rawRequest<any>(
      d.cfg.socketPath,
      'hook',
      { event: 'SessionStart', session_id: 'sess-live-2', cwd: sb.projectDir },
      5_000,
    );
    assert.equal(hookRes2.note, 'enqueued');
    await sleep(25);
    const bootRes2 = await rawRequest<any>(
      d.cfg.socketPath,
      'bootstrap',
      { session_id: 'sess-rev', cwd: sb.projectDir },
      15_000,
    );
    await rawRequest(d.cfg.socketPath, 'drain', {}, 15_000);
    assert.equal(bootRes2.sessions_processed, 0, 'bootstrap should skip after in-flight catchup finishes');
    assert.ok(
      bootRes2.sessions_skipped.some((s: any) => s.session_id === 'sess-rev' && s.reason === 'already_deposited'),
    );
    assert.equal(maxConcurrentRuns, 1, 'catchup and bootstrap must not run concurrently for same session');
  } finally {
    await d.close();
    cleanupSandbox(sb);
  }
});

test('memory_pages RPC & MCP expose read-only memory_md and wiki entry indexes without full text', async () => {
  const sb = makeSandbox('pages-l2-l3');
  const client = new McpClient(sb);
  try {
    await client.initialize();
    const tools = await client.request('tools/list', {});
    assert.deepEqual(
      tools.result.tools.map((t: any) => t.name).sort(),
      ['memory_add', 'memory_edit', 'memory_pages', 'memory_search'],
      'exactly 4 MCP tools',
    );
    const searchTool = tools.result.tools.find((t: any) => t.name === 'memory_search');
    assert.deepEqual(searchTool.inputSchema.required, ['page'], 'query is optional in memory_search schema');

    // Initialize the project store so MCP and daemon RPC read the same landing project.
    const dbPath = path.join(sb.projectDir, '.smemory', 'memory.db');
    const store = new Store(dbPath);
    store.close();

    // Before Dream artifacts exist
    const pagesBefore = await client.callTool('memory_pages', {});
    assert.equal(pagesBefore.isError, false);
    const before = pagesBefore.payload as PagesResult;
    const expectedMemoryMd = path.join(sb.projectDir, '.smemory', 'MEMORY.md');
    assert.equal(before.memory_md.exists, false);
    assert.equal(before.memory_md.path, expectedMemoryMd);
    assert.equal(before.memory_md.last_run_at, null);
    assert.deepEqual(before.wiki, []);

    // Write MEMORY.md + wiki/*.md + dream_last_run_at meta
    const wikiDir = path.join(sb.projectDir, '.smemory', 'wiki');
    fs.mkdirSync(wikiDir, { recursive: true });
    fs.writeFileSync(expectedMemoryMd, '# Project Radar\n\nSECRET_RADAR_BODY\n');
    const authWikiPath = path.join(wikiDir, 'auth-flow.md');
    const dbWikiPath = path.join(wikiDir, 'db-schema.md');
    fs.writeFileSync(authWikiPath, '# Auth Flow\n\nSECRET_WIKI_BODY\n');
    fs.writeFileSync(dbWikiPath, '# DB Schema\n\nDetails\n');

    const store2 = new Store(dbPath);
    try {
      store2.setMeta('dream_last_run_at', '2026-12-28T10:00:00.000Z');
    } finally {
      store2.close();
    }

    // Check via both Daemon RPC and MCP
    const rpcRes = await rawRequest<PagesResult>(sb.socketPath, 'pages', {}, 5_000);
    const mcpRes = await client.callTool('memory_pages', {});
    assert.equal(mcpRes.isError, false);

    for (const res of [rpcRes, mcpRes.payload as PagesResult]) {
      assert.equal(res.memory_md.exists, true);
      assert.equal(res.memory_md.path, expectedMemoryMd);
      assert.equal(res.memory_md.last_run_at, '2026-12-28T10:00:00.000Z');
      assert.deepEqual(res.wiki, [
        { slug: 'auth-flow', title: 'Auth Flow', path: authWikiPath },
        { slug: 'db-schema', title: 'DB Schema', path: dbWikiPath },
      ]);
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes('SECRET_RADAR_BODY'), false, 'must not inject MEMORY.md body');
      assert.equal(serialized.includes('SECRET_WIKI_BODY'), false, 'must not inject wiki body');
    }
  } finally {
    await client.close();
    await stopDaemon(sb);
    cleanupSandbox(sb);
  }
});

test('memory_search supports empty/omitted query and applies authority weighting (unit + RPC + MCP)', async () => {
  const sb = makeSandbox('search-authority');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
  const loaded = loadMemoryConfig(cfg.projectRoot);
  if (!loaded.ok) throw new Error(loaded.error);
  const store = new Store(cfg.dbPath);
  const pk = (await import('../src/project-resolver')).resolveProject({ cwd: sb.projectDir }).project_key;
  let idAutoNew = '';
  let idAgent = '';
  let idHuman = '';
  let idUnmatched = '';
  try {
    // Same lexical match ("cache policy") across all three protection levels; auto item is newest.
    const human = store.createItem({
      project_key: pk,
      page: 'convention',
      title: 'cache policy rule',
      fields: { rule: 'use soft delete', scope: 'src', why: 'safety' },
      protection: 2,
      source: 'human',
    });
    const agent = store.createItem({
      project_key: pk,
      page: 'convention',
      title: 'cache policy rule',
      fields: { rule: 'use soft delete', scope: 'src', why: 'safety' },
      protection: 1,
      source: 'agent',
    });
    const autoNew = store.createItem({
      project_key: pk,
      page: 'convention',
      title: 'cache policy rule',
      fields: { rule: 'use soft delete', scope: 'src', why: 'safety' },
      protection: 0,
      source: 'deposit',
    });
    const unmatched = store.createItem({
      project_key: pk,
      page: 'convention',
      title: 'logging format',
      fields: { rule: 'json lines', scope: 'logs', why: 'parsing' },
      protection: 2,
      source: 'human',
    });
    idHuman = human.id;
    idAgent = agent.id;
    idAutoNew = autoNew.id;
    idUnmatched = unmatched.id;

    // Make timestamps strictly distinct: autoNew newest, agent middle, human oldest.
    store.db.prepare(`UPDATE items SET updated_at = ? WHERE id = ?`).run(1000, human.id);
    store.db.prepare(`UPDATE items SET updated_at = ? WHERE id = ?`).run(2000, agent.id);
    store.db.prepare(`UPDATE items SET updated_at = ? WHERE id = ?`).run(3000, autoNew.id);
    store.db.prepare(`UPDATE items SET updated_at = ? WHERE id = ?`).run(500, unmatched.id);

    // 1. Unit: empty / omitted query sorts protection DESC -> updated_at DESC -> id ASC
    const emptyUnit = searchPage(store, loaded.config, pk, 'convention', '', 10);
    assert.deepEqual(
      emptyUnit.items.map((i) => i.id),
      [idHuman, idUnmatched, idAgent, idAutoNew],
    );
    const omittedUnit = searchPage(store, loaded.config, pk, 'convention', undefined, 2);
    assert.deepEqual(
      omittedUnit.items.map((i) => i.id),
      [idHuman, idUnmatched],
    );

    // 2. Unit: non-empty query adds +1.0 for protection>=2 and +0.5 for protection===1; unmatched stays filtered out
    const kwUnit = searchPage(store, loaded.config, pk, 'convention', 'cache policy', 10);
    assert.deepEqual(
      kwUnit.items.map((i) => i.id),
      [idHuman, idAgent, idAutoNew],
    );
    assert.equal(kwUnit.items[0].score, kwUnit.items[2].score + 1.0);
    assert.equal(kwUnit.items[1].score, kwUnit.items[2].score + 0.5);
  } finally {
    store.close();
  }

  // 3. RPC + MCP end-to-end check
  const client = new McpClient(sb);
  try {
    await client.initialize();
    const rpcEmpty = await rawRequest<SearchResult>(
      sb.socketPath,
      'memory_search',
      { page: 'convention', cwd: sb.projectDir },
      5_000,
    ).catch(async () => {
      // Trigger lazy daemon startup via MCP first if daemon isn't running yet.
      await client.callTool('memory_pages', {});
      return rawRequest<SearchResult>(sb.socketPath, 'memory_search', { page: 'convention', cwd: sb.projectDir }, 5_000);
    });
    assert.deepEqual(
      rpcEmpty.items.map((i) => i.id),
      [idHuman, idUnmatched, idAgent, idAutoNew],
    );

    const mcpOmitted = await client.callTool('memory_search', { page: 'convention' });
    assert.equal(mcpOmitted.isError, false);
    assert.deepEqual(
      mcpOmitted.payload.items.map((i: any) => i.id),
      [idHuman, idUnmatched, idAgent, idAutoNew],
    );

    const mcpWhitespace = await client.callTool('memory_search', { page: 'convention', query: '   ', limit: 3 });
    assert.equal(mcpWhitespace.isError, false);
    assert.deepEqual(
      mcpWhitespace.payload.items.map((i: any) => i.id),
      [idHuman, idUnmatched, idAgent],
    );

    const mcpWeighted = await client.callTool('memory_search', { page: 'convention', query: 'cache policy' });
    assert.equal(mcpWeighted.isError, false);
    assert.deepEqual(
      mcpWeighted.payload.items.map((i: any) => i.id),
      [idHuman, idAgent, idAutoNew],
    );
    assert.equal(mcpWeighted.payload.items[0].score, mcpWeighted.payload.items[2].score + 1.0);
    assert.equal(mcpWeighted.payload.items[1].score, mcpWeighted.payload.items[2].score + 0.5);
  } finally {
    await client.close();
    await stopDaemon(sb);
    cleanupSandbox(sb);
  }
});
