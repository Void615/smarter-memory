import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  applySandboxEnv,
  BIG_NOISE,
  cleanupSandbox,
  CLI_JS,
  createFakeCodexState,
  daemonCall,
  makeSandbox,
  McpClient,
  runCli,
  runCliJson,
  runHook,
  Sandbox,
  waitForDaemon,
  writeSession,
} from './helpers';

// ---------------------------------------------------------------- setup
const sb = makeSandbox('e2e');
applySandboxEnv(sb); // daemon / hook / mcp children inherit the same isolated settings

const hooksPath = path.join(sb.codexHome, 'hooks.json');
const configPath = path.join(sb.codexHome, 'config.toml');
const ORIGINAL_HOOKS = {
  description: 'user hooks that must survive install/uninstall',
  customKey: 42,
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-guard' }] }],
  },
};
const ORIGINAL_CONFIG = '# user config\nmodel = "gpt-5"\n';
fs.writeFileSync(hooksPath, JSON.stringify(ORIGINAL_HOOKS, null, 2) + '\n');
fs.writeFileSync(configPath, ORIGINAL_CONFIG);

// three historical sessions → bootstrap corpus
const s1 = writeSession(sb, {
  id: 'sess-1',
  cwd: sb.projectDir,
  user: '帮我把订单导出改成流式写入',
  assistant:
    '约定：仓储层禁止直接调用外部 API，必须经 ClientGateway 封装。\n决定：订单导出改为分块流式写入，待续：补分页。\n涉及文件：src/order/export.ts src/order/repo.ts',
  commands: [
    { cmd: 'npm test', output: `${BIG_NOISE}AssertionError: expect(exportOrder) toEqual expected\n${BIG_NOISE}` },
    { cmd: 'npm run build', output: `${BIG_NOISE}Build finished\n${BIG_NOISE}` },
  ],
  files: ['src/order/export.ts', 'src/order/repo.ts'],
});
const s2 = writeSession(sb, {
  id: 'sess-2',
  cwd: sb.projectDir,
  user: '优化缓存层性能',
  assistant:
    '约定：缓存失效必须走 version 字段，禁止直接 delete key。\n决定：淘汰策略改为 LRU。\n涉及文件：src/cache/store.ts src/cache/lru.ts',
  commands: [{ cmd: 'npm test', output: 'Tests: 12 passed' }],
  files: ['src/cache/store.ts', 'src/cache/lru.ts'],
});
const s3 = writeSession(sb, {
  id: 'sess-3',
  cwd: sb.projectDir,
  user: '排查导出超时问题',
  assistant:
    '约定：新增环境变量必须同步更新 config/schema.ts。\n决定：导出任务改为异步队列。\n涉及文件：src/order/queue.ts',
  commands: [{ cmd: 'npm run lint', output: 'lint ok' }],
  files: ['src/order/queue.ts'],
});

createFakeCodexState(sb.codexHome, {
  projects: [{ id: 'proj-demo', name: 'demo-repo', roots: [sb.projectDir] }],
  threads: [
    { id: 'sess-1', project_id: 'proj-demo', cwd: sb.projectDir, rollout_path: s1, recency_at_ms: 100 },
    { id: 'sess-2', project_id: 'proj-demo', cwd: sb.projectDir, rollout_path: s2, recency_at_ms: 200 },
    { id: 'sess-3', project_id: 'proj-demo', cwd: sb.projectDir, rollout_path: s3, recency_at_ms: 150 },
  ],
});

// shared state across the sequential E2E steps
let convId = '';
let navId = '';
let pitfallId = '';
let recentId = '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface JobResult {
  session_id?: string;
  result?: {
    sessions_processed: number;
    totals: { created: number; updated: number; invalidated: number; skipped: number; guards: number };
    categories: Array<{
      category: string;
      signal: boolean;
      applied: { created: number; updated: number; invalidated: number; skipped: number };
      guards: string[];
    }>;
  };
}

function latestJobs(limit = 5): Array<{ id: number; kind: string; session_id: string | null; status: string; payload: JobResult }> {
  const db = new DatabaseSync(path.join(sb.home, 'memory.db'), { readOnly: true });
  try {
    const rows = db
      .prepare('SELECT id, kind, session_id, status, payload FROM jobs ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<{ id: number; kind: string; session_id: string | null; status: string; payload: string }>;
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) as JobResult }));
  } finally {
    db.close();
  }
}

after(async () => {
  try {
    await daemonCall(sb, 'shutdown', {}, 800);
  } catch {
    /* ignore */
  }
  cleanupSandbox(sb);
});

// ------------------------------------------------------------------ steps
test('E2E 01 install: registers 5 hooks + MCP server incrementally and idempotently', () => {
  const res = runCliJson(sb, ['install']);
  assert.deepEqual(res.hooksAdded, ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);
  assert.equal(res.skillInstalled, true);
  assert.equal(fs.existsSync(res.skillPath), true);
  assert.match(fs.readFileSync(res.skillPath, 'utf8'), /name: smarter-memory/);
  var hooksAfterFirst = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(hooksAfterFirst.hooks.PreToolUse.length, 2);
  assert.deepEqual(hooksAfterFirst.hooks.PreToolUse[0], ORIGINAL_HOOKS.hooks.PreToolUse[0]);
  assert.equal(hooksAfterFirst.customKey, 42);
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
    const ours = hooksAfterFirst.hooks[ev].filter((e: any) => e.hooks?.[0]?.statusMessage === 'smarter-memory');
    assert.equal(ours.length, 1, `${ev} should have exactly one managed entry`);
    assert.equal(hooksAfterFirst.hooks[ev].length, ev === 'PreToolUse' ? 2 : 1, ev);
    assert.match(ours[0].hooks[0].command, /dist[\\/]shell[\\/]hook\.js/);
  }
  const cfgText = fs.readFileSync(configPath, 'utf8');
  assert.ok(cfgText.startsWith(ORIGINAL_CONFIG.trimEnd()));
  assert.ok(cfgText.includes('[mcp_servers.smarter-memory]'));
  assert.ok(cfgText.includes(JSON.stringify(CLI_JS.replace(/cli\.js$/, path.join('shell', 'mcp.js')))));

  // second install → no dups
  runCliJson(sb, ['install']);
  const hooksAfterSecond = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(hooksAfterSecond.hooks.PreToolUse.length, 2);
  assert.equal(hooksAfterSecond.hooks.SessionStart.length, 1);
  assert.equal((fs.readFileSync(configPath, 'utf8').match(/\[mcp_servers\.smarter-memory\]/g) ?? []).length, 1);
});

test('E2E 02 hook before daemon exists: fail-open, silent, lazily spawns daemon', async () => {
  const r = runHook(sb, 'SessionStart', { session_id: 'pre-1', cwd: sb.projectDir });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'must stay silent when daemon is cold (fail-open)');
  assert.ok(r.elapsedMs < 2000, `hook took ${r.elapsedMs}ms`);
  assert.equal(await waitForDaemon(sb, 8000), true, 'daemon should have been spawned in background');
});

test('E2E 03 bootstrap: cold start deposits all four structured memory categories', () => {
  const r = runCliJson(sb, ['bootstrap', '--k', '3']);
  assert.equal(r.project.name, 'demo-repo');
  assert.equal(r.sessions_selected, 3);
  assert.equal(r.sessions_processed, 3);
  assert.equal(r.sessions_skipped.length, 0);
  assert.equal(r.stage1.length, 3);
  // bulky tool output (sess-1) is compressed by ≥70%; tiny sessions are not expected to shrink
  const stSess1 = r.stage1.find((s: any) => s.session_id === 'sess-1');
  assert.ok(stSess1 && stSess1.reduction_ratio >= 0.7, `sess-1 stage1 reduction ${stSess1?.reduction_ratio}`);
  const totalOrig = r.stage1.reduce((n: number, s: any) => n + s.original_chars, 0);
  const totalKept = r.stage1.reduce((n: number, s: any) => n + s.kept_chars, 0);
  assert.ok(totalKept / totalOrig <= 0.5, `aggregate stage1 ratio ${totalKept}/${totalOrig}`);

  const byCat = Object.fromEntries(r.categories.map((c: any) => [c.category, c]));
  for (const cat of ['nav', 'convention', 'pitfall', 'recent']) {
    assert.equal(byCat[cat].signal_active, true, `${cat} signal should be active`);
    assert.ok(byCat[cat].applied.created >= 1, `${cat} should create at least one item`);
  }
  assert.ok(r.totals.llm_calls >= 4);
  assert.ok(r.totals.tokens_in > 0);

  // 4 markdown views exist and carry machine-readable blocks
  const mdDir = path.join(sb.home, 'projects');
  const projectDirName = fs.readdirSync(mdDir)[0];
  const dir = path.join(mdDir, projectDirName);
  for (const f of ['01-navigation.md', '02-conventions.md', '03-pitfalls.md', '04-recent.md']) {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.match(raw, /<!-- sm:meta project="p_/, f);
    assert.match(raw, /<!-- sm:item \{/, `${f} should contain at least one item block`);
  }
  assert.match(fs.readFileSync(path.join(dir, '03-pitfalls.md'), 'utf8'), /AssertionError: expect\(exportOrder\)/);
  assert.match(fs.readFileSync(path.join(dir, '02-conventions.md'), 'utf8'), /禁止直接 delete key/);

  // item list
  const list = runCliJson(sb, ['list']);
  assert.equal(list.count, 4);
  const items = list.items as any[];
  navId = items.find((i) => i.category === 'nav').id;
  convId = items.find((i) => i.category === 'convention').id;
  pitfallId = items.find((i) => i.category === 'pitfall').id;
  recentId = items.find((i) => i.category === 'recent').id;
  for (const id of [navId, convId, pitfallId, recentId]) assert.ok(id && id.startsWith('itm_'), `missing item id ${id}`);
  const nav = items.find((i) => i.id === navId);
  assert.equal(nav.title, '代码导航 · src/cache/store.ts');
  assert.equal(nav.triggers.paths[0], 'src/cache/store.ts');
  assert.ok(nav.triggers.paths.includes('src/cache/lru.ts'), JSON.stringify(nav.triggers.paths));
  assert.ok(nav.triggers.paths.includes('config/schema.ts'), 'paths mentioned inside Chinese prose (full-width colon) are detected');
  const conv = items.find((i) => i.id === convId);
  assert.ok(conv.triggers.keywords.length > 0);
  const pit = items.find((i) => i.id === pitfallId);
  assert.ok(pit.triggers.error_fingerprints.length > 0);
  assert.equal(pit.triggers.commands[0], 'npm test');

  // re-running bootstrap is a zero-LLM no-op
  const before = runCliJson(sb, ['status']).metrics;
  const again = runCliJson(sb, ['bootstrap', '--k', '3']);
  assert.equal(again.sessions_processed, 0);
  assert.equal(again.sessions_skipped.length, 3);
  assert.ok(again.sessions_skipped.every((s: any) => s.reason === 'already_deposited'));
  assert.equal(again.totals.llm_calls, 0);
  const afterStatus = runCliJson(sb, ['status']).metrics;
  assert.equal(afterStatus.llm_calls, before.llm_calls, 'no extra LLM call on repeated bootstrap');
});

test('E2E 04 SessionStart hook: stable digest injected as additionalContext', () => {
  const r1 = runHook(sb, 'SessionStart', { session_id: 'live-A', cwd: sb.projectDir });
  assert.equal(r1.status, 0);
  const digest = r1.additionalContext;
  assert.ok(digest, `expected digest, stderr=${r1.stderr}`);
  assert.match(digest!, /^<smarter-memory project="demo-repo">/);
  assert.match(digest!, /导航: 代码导航 · src\/cache\/store\.ts/);
  assert.match(digest!, /约定\(1\)/);
  assert.match(digest!, /避坑\(1\)/);
  assert.match(digest!, /动态\(1\)/);
  assert.ok(digest!.endsWith('</smarter-memory>'));
  assert.ok(digest!.length <= 400);
  assert.equal(r1.parsed.hookSpecificOutput.hookEventName, 'SessionStart');

  // identical input → byte-identical output (prompt-cache friendly)
  const r2 = runHook(sb, 'SessionStart', { session_id: 'live-A', cwd: sb.projectDir });
  assert.equal(r2.additionalContext, digest);
});

test('E2E 05 UserPromptSubmit hook: light push by keyword + per-session dedupe', () => {
  const list = runCliJson(sb, ['list', '--category', 'convention']);
  const conv = list.items[0];
  const kw: string = conv.triggers.keywords[0];
  assert.ok(kw && kw.length >= 2);

  const r1 = runHook(sb, 'UserPromptSubmit', {
    session_id: 'live-A',
    cwd: sb.projectDir,
    prompt: `请问「${kw}」这条约定怎么理解？`,
  });
  assert.equal(r1.status, 0);
  assert.ok(r1.additionalContext, 'expected hint');
  assert.match(r1.additionalContext!, /<smarter-memory-hint>/);
  assert.match(r1.additionalContext!, /- \[约定\]/);
  assert.match(r1.additionalContext!, /缓存失效必须走 version/);

  // same session, same prompt → deduped (silent, exit 0)
  const r2 = runHook(sb, 'UserPromptSubmit', {
    session_id: 'live-A',
    cwd: sb.projectDir,
    prompt: `请问「${kw}」这条约定怎么理解？`,
  });
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, '');

  // different session → pushed again
  const r3 = runHook(sb, 'UserPromptSubmit', {
    session_id: 'live-B',
    cwd: sb.projectDir,
    prompt: `请问「${kw}」这条约定怎么理解？`,
  });
  assert.ok(r3.additionalContext && r3.additionalContext.includes('[约定]'));

  // empty/irrelevant prompt → no output
  const r4 = runHook(sb, 'UserPromptSubmit', { session_id: 'live-C', cwd: sb.projectDir, prompt: '今天天气怎么样' });
  assert.equal(r4.stdout, '');
});

test('E2E 06 PreToolUse / PostToolUse hooks: path + error-fingerprint triggers with dedupe', () => {
  const list = runCliJson(sb, ['list']);
  const nav = list.items.find((i: any) => i.id === navId);
  const pit = list.items.find((i: any) => i.id === pitfallId);
  const navPath: string = nav.triggers.paths[0]; // src/cache/store.ts
  const fp: string = pit.triggers.error_fingerprints[0];

  // PreToolUse: reading a known path returns the navigation item
  const p1 = runHook(sb, 'PreToolUse', {
    session_id: 'live-A',
    cwd: sb.projectDir,
    tool_name: 'shell',
    tool_input: { command: ['cat', navPath] },
  });
  assert.equal(p1.status, 0);
  assert.ok(p1.additionalContext, 'expected PreToolUse hint');
  assert.match(p1.additionalContext!, /- \[导航\]/);
  const p2 = runHook(sb, 'PreToolUse', {
    session_id: 'live-A',
    cwd: sb.projectDir,
    tool_name: 'shell',
    tool_input: { command: ['cat', navPath] },
  });
  assert.equal(p2.stdout, '', 'PreToolUse must dedupe per session');

  // PostToolUse: output carrying the normalized error fingerprint → pitfall hint
  const rawError = 'trace...\n  AssertionError: expect(exportOrder) toEqual expected\n  at src/order/export.ts:12';
  assert.ok(rawError.toLowerCase().includes(fp.split(' ')[0]), 'fixture error should match fingerprint');
  const o1 = runHook(sb, 'PostToolUse', {
    session_id: 'live-A',
    cwd: sb.projectDir,
    tool_name: 'shell',
    tool_response: { output: rawError },
  });
  assert.equal(o1.status, 0);
  assert.ok(o1.additionalContext, 'expected PostToolUse hint');
  assert.match(o1.additionalContext!, /- \[避坑\]/);
  const o2 = runHook(sb, 'PostToolUse', {
    session_id: 'live-A',
    cwd: sb.projectDir,
    tool_name: 'shell',
    tool_response: { output: rawError },
  });
  assert.equal(o2.stdout, '', 'PostToolUse must dedupe per session');
});

let sess4File = '';
test('E2E 07 Stop hook: fast non-blocking enqueue → async deposit → dedupe on repeat', async () => {
  sess4File = writeSession(sb, {
    id: 'sess-4',
    cwd: sb.projectDir,
    user: '排查缓存读取慢的问题',
    assistant: '约定：缓存键必须包含租户 ID。\n决定：缓存预热任务延后到启动后执行。\n涉及文件：无',
    commands: [
      {
        cmd: 'npm test',
        output: "TypeError: Cannot read properties of undefined (reading 'version') at src/cache/store.ts:42",
      },
    ],
    files: ['src/cache/store.ts'],
  });

  const before = runCliJson(sb, ['status']);
  const itemsBefore = before.totals.active;
  const tokensBefore = before.metrics.llm_tokens_in;

  const stop = runHook(sb, 'Stop', { session_id: 'sess-4', cwd: sb.projectDir, transcript_path: sess4File });
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, '', 'Stop hook must not emit output');
  assert.ok(stop.elapsedMs < 600, `Stop hook should return immediately, took ${stop.elapsedMs}ms`);

  await daemonCall(sb, 'drain', {}, 30_000);
  const after = runCliJson(sb, ['status']);
  assert.ok(after.totals.active > itemsBefore, `expected new items after deposit (${itemsBefore} → ${after.totals.active})`);
  assert.equal(after.metrics.deposits, before.metrics.deposits + 1);
  assert.ok(after.metrics.llm_tokens_in > tokensBefore, 'async deposit should consume LLM tokens');
  assert.equal(after.metrics.job_errors, 0);

  const list = runCliJson(sb, ['list']);
  const active = list.items as any[];
  assert.ok(active.some((i) => i.category === 'convention' && /缓存键必须包含租户 ID/.test(i.title)));
  assert.ok(active.some((i) => i.category === 'recent' && /缓存预热任务延后/.test(i.title)));
  assert.ok(active.some((i) => i.category === 'pitfall' && /TypeError: Cannot read/.test(i.title)));
  // nav item with the same title as the existing one is merged, not duplicated
  assert.equal(active.filter((i) => i.category === 'nav' && i.title === '代码导航 · src/cache/store.ts').length, 1);

  // repeat Stop for the same session → job is deduped, no new tokens
  const stop2 = runHook(sb, 'Stop', { session_id: 'sess-4', cwd: sb.projectDir, transcript_path: sess4File });
  assert.equal(stop2.status, 0);
  await daemonCall(sb, 'drain', {}, 10_000);
  const after2 = runCliJson(sb, ['status']);
  assert.equal(after2.totals.active, after.totals.active);
  assert.equal(after2.metrics.deposits, after.metrics.deposits);
  const jobs = latestJobs(3);
  assert.ok(jobs[0].status === 'done');
  assert.equal(jobs[0].payload.session_id, 'sess-4');
  // the second Stop found the session hash already deposited → skipped
  assert.ok(jobs[0].payload.result?.sessions_processed === 0);
  void recentId;
});

test('E2E 08 MCP stdio bridge: initialize / tools / search strategies / mutate', async () => {
  const client = new McpClient(sb);
  try {
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, 'smarter-memory');
    assert.ok(init.capabilities.tools);

    const tools = await client.request('tools/list', {});
    const names = tools.result.tools.map((t: any) => t.name).sort();
    assert.deepEqual(names, ['memory_mutate', 'memory_search']);
    const searchTool = tools.result.tools.find((t: any) => t.name === 'memory_search');
    assert.deepEqual(searchTool.inputSchema.required, ['query']);
    assert.equal(searchTool.inputSchema.additionalProperties, false);

    // 1. empty → explicit empty result, zero LLM
    const e = await client.callTool('memory_search', { query: 'zzzqqq 不存在的内容', cwd: sb.projectDir });
    assert.equal(e.isError, false);
    assert.equal(e.payload.strategy, 'empty');
    assert.equal(e.payload.result_count, 0);
    assert.equal(e.payload.tokens.input, 0);

    // 2. single strong hit → short-circuit, zero LLM
    const s = await client.callTool('memory_search', { query: '禁止直接 delete key', cwd: sb.projectDir });
    assert.equal(s.isError, false);
    assert.equal(s.payload.strategy, 'short_circuit');
    assert.equal(s.payload.result_count, 1);
    assert.equal(s.payload.items[0].id, convId);
    assert.equal(s.payload.tokens.input, 0, 'short-circuit must be 0-LLM');
    assert.equal(s.payload.items[0].sources[0].source, 'bootstrap');
    assert.equal(s.payload.items[0].sources[0].session_id, 'sess-2');

    // 3. ambiguous candidates → judge rerank via LLM, weak candidates filtered
    const j = await client.callTool('memory_search', { query: '缓存 策略 淘汰 LRU 预热', cwd: sb.projectDir });
    assert.equal(j.isError, false);
    assert.equal(j.payload.strategy, 'judge');
    assert.ok(j.payload.tokens.input > 0, 'judge rerank should consume tokens');
    assert.ok(j.payload.result_count >= 1);
    assert.ok(j.payload.result_count <= 2, 'weak candidates below threshold must be filtered');
    assert.match(j.payload.items[0].title, /淘汰策略改为 LRU/);
    for (const it of j.payload.items) assert.ok(it.relevance >= 0.35);

    // 4. unknown tool → JSON-RPC error, unknown method → method-not-found
    const badTool = await client.request('tools/call', { name: 'memory_delete', arguments: {} });
    assert.equal(badTool.error.code, -32602);
    const badMethod = await client.request('no_such_method', {});
    assert.equal(badMethod.error.code, -32601);

    // 5. memory_mutate(update) by agent → protection 1 + markdown refreshed
    const mut = await client.callTool('memory_mutate', {
      item_id: convId,
      action: 'update',
      content: '（修正）缓存失效必须通过 version 字段校验后软删除，禁止物理 delete。',
      reason: '评审确认，旧结论会误删 KV',
      session_id: 'live-A',
    });
    assert.equal(mut.isError, false);
    assert.equal(mut.payload.protection, 1);
    assert.match(mut.payload.item.content, /^（修正）/);

    const shown = runCliJson(sb, ['show', convId]);
    assert.equal(shown.item.protection, 1);
    assert.equal(shown.item.version, 2);
    assert.equal(shown.revisions.length, 2);
    assert.equal(shown.revisions[1].action, 'agent_update');
    assert.equal(shown.revisions[1].source, 'agent');
    const convMd = fs.readFileSync(mut.payload.markdown_dir + '/02-conventions.md', 'utf8');
    assert.match(convMd, /（修正）缓存失效必须通过 version 字段校验后软删除/);
    assert.match(convMd, /"id":"itm_[a-z0-9]+","protection":1/);
  } finally {
    await client.close();
  }
});

test('E2E 09 anti-rollback (protected): later deposit cannot overwrite an agent-corrected item', async () => {
  const correctedContent = runCliJson(sb, ['show', convId]).item.content;
  const sess5 = writeSession(sb, {
    id: 'sess-5',
    cwd: sb.projectDir,
    user: '缓存层排查',
    assistant: '约定：缓存失效必须走 version 字段，禁止直接 delete key。\n涉及文件：无',
    commands: [],
    files: [],
  });
  runHook(sb, 'Stop', { session_id: 'sess-5', cwd: sb.projectDir, transcript_path: sess5 });
  await daemonCall(sb, 'drain', {}, 20_000);

  const jobs = latestJobs(1);
  assert.equal(jobs[0].payload.session_id, 'sess-5');
  assert.equal(jobs[0].status, 'done');
  const convCat = jobs[0].payload.result!.categories.find((c) => c.category === 'convention')!;
  assert.ok(convCat, 'convention category should run');
  assert.ok(
    convCat.guards.includes(`blocked_protected:${convId}`),
    `expected blocked_protected guard, got ${JSON.stringify(convCat.guards)}`,
  );
  assert.equal(convCat.applied.created, 0);
  const item = runCliJson(sb, ['show', convId]).item;
  assert.equal(item.content, correctedContent, 'agent correction must survive');
  assert.equal(item.protection, 1);
  assert.equal(item.version, 2);
  const activeConvs = runCliJson(sb, ['list', '--category', 'convention']).items;
  assert.equal(activeConvs.filter((i: any) => i.title === item.title).length, 1);
});

test('E2E 10 anti-rollback (invalidated): deposit cannot resurrect an invalidated pitfall', async () => {
  // agent invalidates the pitfall through MCP
  const client = new McpClient(sb);
  try {
    const r = await client.callTool('memory_mutate', {
      item_id: pitfallId,
      action: 'invalidate',
      reason: '导出逻辑已重构，断言不再存在',
      cwd: sb.projectDir,
    });
    assert.equal(r.isError, false);
    assert.equal(r.payload.item.status, 'invalidated');
    assert.equal(r.payload.protection, 1);
  } finally {
    await client.close();
  }
  const pitMd = fs.readFileSync(path.join(sb.home, 'projects', fs.readdirSync(path.join(sb.home, 'projects'))[0], '03-pitfalls.md'), 'utf8');
  assert.match(pitMd, /已作废（不再召回）/);
  assert.match(pitMd, /"status":"invalidated"/);

  const pitsBefore = runCliJson(sb, ['list', '--category', 'pitfall', '--all']).count;

  // a new session hits the exact same error again → counter create blocked
  const sess6 = writeSession(sb, {
    id: 'sess-6',
    cwd: sb.projectDir,
    user: '复现导出测试失败',
    assistant: '涉及文件：无',
    commands: [
      {
        cmd: 'npm test',
        output: `exit code: 1\n${BIG_NOISE}AssertionError: expect(exportOrder) toEqual expected\n${BIG_NOISE}`,
        exit: 1,
      },
    ],
    files: [],
  });
  runHook(sb, 'Stop', { session_id: 'sess-6', cwd: sb.projectDir, transcript_path: sess6 });
  await daemonCall(sb, 'drain', {}, 20_000);

  const jobs = latestJobs(1);
  assert.equal(jobs[0].payload.session_id, 'sess-6');
  const pitCat = jobs[0].payload.result!.categories.find((c) => c.category === 'pitfall')!;
  assert.ok(pitCat, 'pitfall category should run');
  assert.ok(
    pitCat.guards.includes(`blocked_resurrect:${pitfallId}`),
    `expected blocked_resurrect guard, got ${JSON.stringify(pitCat.guards)}`,
  );
  assert.equal(pitCat.applied.created, 0);
  assert.equal(runCliJson(sb, ['show', pitfallId]).item.status, 'invalidated');
  const pitsAfter = runCliJson(sb, ['list', '--category', 'pitfall', '--all']).count;
  assert.equal(pitsAfter, pitsBefore, 'no new pitfall item should be created from the same stale conclusion');
});

test('E2E 11 human Markdown edit: back-filled, locked at protection 2, and never rolled back by deposit', async () => {
  const mdDir = path.join(sb.home, 'projects', fs.readdirSync(path.join(sb.home, 'projects'))[0]);
  const navFile = path.join(mdDir, '01-navigation.md');
  const before = runCliJson(sb, ['show', navId]).item;
  const raw = fs.readFileSync(navFile, 'utf8');
  const blockRe = new RegExp(`(<!-- sm:item \\{[^\\n]*"id":"${navId}"[^\\n]*\\} -->[\\s\\S]*?)(\\n---\\n)`);
  assert.ok(blockRe.test(raw), 'nav block not found in markdown');
  fs.writeFileSync(
    navFile,
    raw.replace(blockRe, '$1\n（人工补充：缓存入口已迁移到 src/cache/store.ts，旧路径仅做转发）$2'),
  );

  // `status` runs the pre-write guard sync → back-fill into SQLite
  const status = runCliJson(sb, ['status']);
  assert.ok(status.metrics.markdown_human_edits >= 1);
  const after = runCliJson(sb, ['show', navId]);
  assert.equal(after.item.protection, 2);
  assert.match(after.item.content, /人工补充：缓存入口已迁移到 src\/cache\/store\.ts/);
  assert.notEqual(after.item.content, before.content);
  assert.ok(after.item.version > before.version, 'human edit bumps version');
  const lastRev = after.revisions[after.revisions.length - 1];
  assert.equal(lastRev.action, 'human_edit');
  assert.equal(lastRev.source, 'human_markdown');
  // canonical view rewritten with protection:2 meta
  assert.match(fs.readFileSync(navFile, 'utf8'), new RegExp(`"id":"${navId}","protection":2`));

  // a later deposit producing the same nav title cannot overwrite the human edit
  const sess7 = writeSession(sb, {
    id: 'sess-7',
    cwd: sb.projectDir,
    user: '调整缓存逻辑',
    assistant: '涉及文件：无',
    commands: [{ cmd: 'npm test', output: 'Tests: 12 passed' }],
    files: ['src/cache/store.ts'],
  });
  runHook(sb, 'Stop', { session_id: 'sess-7', cwd: sb.projectDir, transcript_path: sess7 });
  await daemonCall(sb, 'drain', {}, 20_000);
  const jobs = latestJobs(1);
  assert.equal(jobs[0].payload.session_id, 'sess-7');
  const navCat = jobs[0].payload.result!.categories.find((c) => c.category === 'nav')!;
  assert.ok(
    navCat.guards.includes(`blocked_protected:${navId}`),
    `expected blocked_protected guard, got ${JSON.stringify(navCat.guards)}`,
  );
  const still = runCliJson(sb, ['show', navId]).item;
  assert.equal(still.content, after.item.content);
  assert.equal(still.protection, 2);
  const activeNavs = runCliJson(sb, ['list', '--category', 'nav']).items;
  assert.equal(activeNavs.filter((i: any) => i.title === still.title).length, 1, 'no duplicate nav item');
});

test('E2E 12 disable / enable: hooks stay installed but go silent while disabled', async () => {
  runCliJson(sb, ['disable']);
  // disable requests daemon shutdown asynchronously; wait until it is really gone
  for (let i = 0; i < 40; i++) {
    try {
      await daemonCall(sb, 'ping', {}, 150);
      await sleep(50);
    } catch {
      break;
    }
  }
  const off = runHook(sb, 'SessionStart', { session_id: 'live-disabled', cwd: sb.projectDir });
  assert.equal(off.status, 0);
  assert.equal(off.stdout, '', 'disabled plugin must exit silently');
  // disabled flag also prevents lazy daemon start
  await sleep(300);
  let alive = true;
  try {
    await daemonCall(sb, 'ping', {}, 200);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'no daemon should be running while disabled');

  runCliJson(sb, ['enable']);
  // daemon was stopped by `disable`; the first hook after re-enable either restarts in time or
  // fails open silently and wakes the daemon in the background
  const on1 = runHook(sb, 'SessionStart', { session_id: 'live-enabled-1', cwd: sb.projectDir });
  assert.equal(on1.status, 0);
  let enabledDigest = on1.additionalContext;
  if (!enabledDigest) {
    assert.equal(await waitForDaemon(sb, 6000), true, 'daemon should lazily restart after enable');
    enabledDigest = runHook(sb, 'SessionStart', { session_id: 'live-enabled-2', cwd: sb.projectDir }).additionalContext;
  }
  assert.ok(enabledDigest && enabledDigest.includes('<smarter-memory'), 're-enabled hook should return the digest');
});

test('E2E 13 status metrics: metering covers LLM / hooks / searches / deposits / mutations / human edits', () => {
  const status = runCliJson(sb, ['status']);
  const m = status.metrics;
  assert.equal(status.llm.mode, 'mock');
  assert.ok(m.llm_calls >= 8, `llm_calls=${m.llm_calls}`);
  assert.ok(m.llm_tokens_in > 0 && m.llm_tokens_out > 0);
  assert.ok(m.hooks >= 10, `hooks=${m.hooks}`);
  assert.ok(m.hook_hits >= 3, `hook_hits=${m.hook_hits}`);
  assert.ok(m.searches >= 3, `searches=${m.searches}`);
  assert.ok(m.deposits >= 3, `deposits=${m.deposits}`);
  assert.equal(m.job_errors, 0, 'no async deposit job may fail');
  assert.ok(m.mutations >= 2, `mutations=${m.mutations}`);
  assert.ok(m.markdown_human_edits >= 1);
  const demo = status.projects.find((p: any) => p.name === 'demo-repo');
  assert.ok(demo);
  assert.ok(demo.counts.nav.active >= 1);
  assert.ok(demo.counts.convention.invalidated + demo.counts.convention.active >= 2);
  assert.ok(demo.markdown_files.length === 4);
});

test('E2E 14 uninstall: restores the exact original hooks.json / config.toml and hooks fail-open without daemon', async () => {
  const res = runCliJson(sb, ['uninstall']);
  assert.equal(res.hooksRemoved, 5);
  assert.equal(res.configBlockRemoved, true);
  assert.equal(res.hooksFileDeleted, false);
  assert.equal(res.configFileDeleted, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), ORIGINAL_HOOKS);
  assert.equal(fs.readFileSync(configPath, 'utf8').trimEnd(), ORIGINAL_CONFIG.trimEnd());
  assert.equal(fs.existsSync(path.join(sb.home, 'install-manifest.json')), false);

  // daemon is asked to stop; once gone, hook must fail-open (exit 0, silent, fast)
  for (let i = 0; i < 40; i++) {
    try {
      await daemonCall(sb, 'ping', {}, 150);
      await sleep(50);
    } catch {
      break;
    }
  }
  const r = runHook(sb, 'SessionStart', { session_id: 'after-uninstall', cwd: sb.projectDir });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.ok(r.elapsedMs < 1500, `fail-open hook took ${r.elapsedMs}ms`);
  // the hook may have lazily spawned a daemon again; shut it down cleanly
  await sleep(200);
  try {
    await daemonCall(sb, 'shutdown', {}, 800);
  } catch {
    /* ignore */
  }
});

test('E2E 15 idle auto-exit in an isolated sandbox: daemon exits after idle timeout and restarts lazily', async () => {
  const sb2: Sandbox = makeSandbox('e2e-idle');
  const shortEnv = { ...sb2.env, SMARTER_MEMORY_IDLE_TIMEOUT_MS: '300' };
  try {
    // first call starts the daemon lazily
    const st1 = runCliJson(sb2, ['status'], { env: shortEnv });
    assert.equal(st1.llm.mode, 'mock');
    assert.equal(await waitForDaemon(sb2, 3000), true);

    // no traffic for > idle timeout → daemon exits by itself (do NOT ping while waiting: ping resets the idle timer)
    await sleep(1200);
    let stillAlive = true;
    try {
      await daemonCall(sb2, 'ping', {}, 400);
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false, 'daemon should have exited after idle timeout');
    assert.equal(fs.existsSync(sb2.socketPath), false, 'socket file should be cleaned up on idle exit');
    assert.equal(fs.existsSync(path.join(sb2.home, 'daemon.pid')), false);

    // next request lazily restarts a fresh daemon
    const st2 = runCliJson(sb2, ['status'], { env: shortEnv });
    assert.equal(st2.daemon.pid > 0, true);
    assert.equal(await waitForDaemon(sb2, 3000), true);
    const pong = await daemonCall(sb2, 'ping', {}, 1000);
    assert.equal(pong.pong, true);
    // shut it down explicitly so the test leaves no process behind
    await daemonCall(sb2, 'shutdown', {}, 800);
    await sleep(200);
  } finally {
    cleanupSandbox(sb2);
  }
});