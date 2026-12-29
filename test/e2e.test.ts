import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  applySandboxEnv,
  BIG_NOISE,
  cleanupSandbox,
  CLI_JS,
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
import { isNamedPipe } from '../src/platform';
import { Store } from '../src/store/store';

// ---------------------------------------------------------------- setup
const sb = makeSandbox('e2e');
applySandboxEnv(sb);

const hooksPath = path.join(sb.codexHome, 'hooks.json');
const configPath = path.join(sb.codexHome, 'config.toml');
const projectMemoryDir = path.join(sb.projectDir, '.smemory');
const dbPath = path.join(projectMemoryDir, 'memory.db');
const projectConfigPath = path.join(projectMemoryDir, 'config.yaml');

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
// make mtime order deterministic: s2 newest, then s3, then s1
const now = Date.now();
fs.utimesSync(s1, new Date(now - 90_000), new Date(now - 90_000));
fs.utimesSync(s3, new Date(now - 60_000), new Date(now - 60_000));
fs.utimesSync(s2, new Date(now - 30_000), new Date(now - 30_000));

// shared state across the sequential E2E steps
let convId = '';
let pitfallId = '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface JobResult {
  session_id?: string;
  result?: {
    sessions_processed: number;
    totals: { created: number; updated: number; invalidated: number; skipped: number; guards: number };
    pages: Array<{
      page: string;
      signal: boolean;
      applied: { created: number; updated: number; invalidated: number; skipped: number };
      guards: string[];
    }>;
  };
}

function latestJobs(limit = 5): Array<{ id: number; kind: string; session_id: string | null; status: string; payload: JobResult }> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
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
test('E2E 01 install: registers only the SessionStart hook + MCP server incrementally and idempotently', () => {
  const res = runCliJson(sb, ['install']);
  assert.deepEqual(res.hooksAdded, ['SessionStart']);
  assert.equal(res.skillInstalled, true);
  assert.match(fs.readFileSync(res.skillPath, 'utf8'), /name: smarter-memory/);
  // One bundled Skill with nested references is installed.
  assert.deepEqual(res.skills.map((x: any) => x.name), ['smarter-memory']);
  assert.ok(res.skills.every((x: any) => x.installed));
  assert.ok(res.skills[0].files.some((p: string) => p.endsWith(path.join('references', 'onboarding.md'))));
  assert.match(fs.readFileSync(res.skills[0].path, 'utf8'), /references\/onboarding\.md/);
  assert.ok(
    fs.readFileSync(
      path.join(path.dirname(res.skills[0].path), 'references', 'troubleshooting.md'),
      'utf8',
    ).includes('uninstall'),
  );
  const hooksAfterFirst = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(hooksAfterFirst.customKey, 42);
  assert.deepEqual(hooksAfterFirst.hooks.PreToolUse, ORIGINAL_HOOKS.hooks.PreToolUse, 'user hooks untouched');
  assert.deepEqual(Object.keys(hooksAfterFirst.hooks).sort(), ['PreToolUse', 'SessionStart']);
  assert.equal(hooksAfterFirst.hooks.SessionStart.length, 1);
  assert.match(hooksAfterFirst.hooks.SessionStart[0].hooks[0].command, /dist[\\/]shell[\\/]hook\.js/);
  const cfgText = fs.readFileSync(configPath, 'utf8');
  assert.ok(cfgText.startsWith(ORIGINAL_CONFIG.trimEnd()));
  assert.ok(cfgText.includes('[mcp_servers.smarter-memory]'));
  assert.ok(cfgText.includes(JSON.stringify(CLI_JS.replace(/cli\.js$/, path.join('shell', 'mcp.js')))));

  runCliJson(sb, ['install']);
  const hooksAfterSecond = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(hooksAfterSecond.hooks.SessionStart.length, 1);
  assert.equal((fs.readFileSync(configPath, 'utf8').match(/\[mcp_servers\.smarter-memory\]/g) ?? []).length, 1);
});

test('E2E 02 init: writes the 9-page preset into <project>/.smemory/config.yaml', () => {
  assert.equal(fs.existsSync(projectConfigPath), false);
  const r = runCliJson(sb, ['init']);
  assert.equal(r.created, true);
  assert.equal(r.config_path, projectConfigPath);
  assert.deepEqual(r.pages, ['nav', 'convention', 'pitfall', 'recent', 'experience', 'preference', 'environment', 'pointer', 'term']);
  assert.ok(fs.existsSync(projectConfigPath));
  const again = runCliJson(sb, ['init']);
  assert.equal(again.created, false, 'init never overwrites existing project config');
});

test('E2E 03 SessionStart hook before daemon exists: fail-open, silent, spools + lazily spawns daemon', async () => {
  // Exclude active sess-2 so catch-up deposits prior sessions (s1/s3) and leaves sess-2 for E2E 04 bootstrap.
  const r = runHook(sb, 'SessionStart', { session_id: 'sess-2', cwd: sb.projectDir });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'SessionStart hook must stay silent');
  assert.ok(r.elapsedMs < 2500, `hook took ${r.elapsedMs}ms`);
  assert.equal(await waitForDaemon(sb, 8000), true, 'daemon should have been spawned in background');
  // spooled SessionStart is re-enqueued on daemon startup and drained asynchronously
  let deposited = 0;
  for (let i = 0; i < 80; i++) {
    await sleep(100);
    try {
      await daemonCall(sb, 'drain', {}, 3000);
      deposited = runCliJson(sb, ['list']).count;
    } catch {
      /* daemon still warming up */
    }
    if (deposited >= 1) break;
  }
  assert.ok(deposited >= 1, 'spooled SessionStart catch-up should deposit prior sessions');
});

test('E2E 04 bootstrap: cold start generates structured items page by page from config and triggers auto-dream', async () => {
  const r = runCliJson(sb, ['bootstrap', '--k', '3']);
  assert.equal(r.project.name, path.basename(sb.projectDir));
  assert.equal(r.sessions_selected, 3);
  // sess-1 was already deposited through the spooled Stop; the remaining sessions are processed now
  assert.ok(r.sessions_processed >= 1, `processed=${r.sessions_processed}`);
  assert.equal(r.pages.length, 9, 'one trace per configured page');
  const byPage = Object.fromEntries(r.pages.map((p: any) => [p.page, p]));
  const activePages = r.pages.filter((p: any) => p.signal_active).map((p: any) => p.page);
  assert.ok(activePages.includes('convention') && activePages.includes('nav') && activePages.includes('recent'), activePages.join(','));
  assert.equal(byPage.term.signal_active, false, 'pages without evidence are gated off with 0 LLM');
  assert.ok(fs.existsSync(dbPath), 'SQLite lives in <project>/.smemory/memory.db');
  assert.equal(fs.existsSync(path.join(projectMemoryDir, 'runtime')), true);
  // no markdown projection anymore
  assert.equal(fs.existsSync(path.join(sb.home, 'projects')), false);

  // Wait for background auto-dream triggered by bootstrap
  await daemonCall(sb, 'drain', {}, 20_000);
  assert.equal(fs.existsSync(path.join(projectMemoryDir, 'MEMORY.md')), true, 'bootstrap should auto-trigger L3 MEMORY.md');
  assert.equal(
    fs.existsSync(path.join(projectMemoryDir, 'wiki', 'project-architecture.md')),
    true,
    'dense multi-page bootstrap should synthesize L2 wiki',
  );

  const list = runCliJson(sb, ['list']);
  const items = list.items as any[];
  assert.ok(items.length >= 4);
  const convs = items.filter((i) => i.page === 'convention');
  const pits = items.filter((i) => i.page === 'pitfall');
  const recents = items.filter((i) => i.page === 'recent');
  const navs = items.filter((i) => i.page === 'nav');
  assert.ok(convs.length >= 2 && pits.length >= 1 && recents.length >= 2 && navs.length >= 1);
  // business fields follow the page definition
  assert.ok(convs.every((i) => typeof i.fields.rule === 'string' && i.fields.rule.length > 0));
  assert.ok(pits.some((i) => /AssertionError: expect\(exportOrder\)/.test(i.fields.symptom ?? '')));
  assert.ok(pits.every((i) => 'cause' in i.fields || 'symptom' in i.fields));
  assert.ok(navs.every((i) => typeof i.fields.entry === 'string' && i.fields.entry.length > 0));
  // control fields
  for (const it of items) {
    assert.ok(it.id.startsWith('itm_'));
    assert.equal(it.status, 'active');
    assert.equal(it.protection, 0);
    assert.ok(it.version >= 1);
  }
  convId = convs[0].id;
  pitfallId = pits[0].id;

  // re-running bootstrap is a zero-LLM no-op
  const before = runCliJson(sb, ['status']).metrics;
  const again = runCliJson(sb, ['bootstrap', '--k', '3']);
  assert.equal(again.sessions_processed, 0);
  assert.ok(again.sessions_skipped.every((s: any) => s.reason === 'already_deposited'));
  assert.equal(again.totals.llm_calls, 0);
  const afterStatus = runCliJson(sb, ['status']).metrics;
  assert.equal(afterStatus.llm_calls, before.llm_calls, 'no extra LLM call on repeated bootstrap');
});

test('E2E 05 legacy hooks (incl. Stop) are silent no-ops; SessionStart enqueues → async catch-up → dedupe', async () => {
  for (const ev of ['Stop', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse']) {
    const r = runHook(sb, ev, { session_id: 'live-A', cwd: sb.projectDir, prompt: '缓存', tool_input: { command: ['cat', 'a'] } });
    assert.equal(r.status, 0, ev);
    assert.equal(r.stdout, '', `${ev} must not inject anything`);
  }

  writeSession(sb, {
    id: 'sess-4',
    cwd: sb.projectDir,
    user: '排查缓存读取慢的问题',
    assistant: '约定：缓存键必须包含租户 ID。\n决定：缓存预热任务延后到启动后执行。\n涉及文件：无',
    commands: [
      { cmd: 'npm test', output: "TypeError: Cannot read properties of undefined (reading 'version') at src/cache/store.ts:42" },
    ],
    files: ['src/cache/store.ts'],
  });
  const before = runCliJson(sb, ['status']);
  const itemsBefore = before.totals.active;
  const tokensBefore = before.metrics.llm_tokens_in;

  const start = runHook(sb, 'SessionStart', { session_id: 'sess-live-next', cwd: sb.projectDir });
  assert.equal(start.status, 0);
  assert.equal(start.stdout, '', 'SessionStart hook must not emit output');
  assert.ok(start.elapsedMs < 600, `SessionStart hook should return immediately, took ${start.elapsedMs}ms`);

  await daemonCall(sb, 'drain', {}, 30_000);
  const after = runCliJson(sb, ['status']);
  assert.ok(after.totals.active > itemsBefore, `expected new items after catchup (${itemsBefore} → ${after.totals.active})`);
  assert.equal(after.metrics.deposits > before.metrics.deposits, true);
  assert.ok(after.metrics.llm_tokens_in > tokensBefore, 'async catchup deposit should consume LLM tokens');
  assert.equal(after.metrics.job_errors, 0);

  // TUI 「生成记录」 RPC: recent jobs come back newest first with parsed result totals/pages.
  const recent = await daemonCall(sb, 'recent_jobs', { cwd: sb.projectDir, limit: 5 });
  assert.ok(recent.jobs.length >= 1);
  assert.equal(recent.jobs[0].kind, 'catchup');
  assert.equal(recent.jobs[0].status, 'done');
  assert.ok(recent.jobs[0].result?.totals, 'done job carries parsed totals');
  assert.ok(Array.isArray(recent.jobs[0].result?.pages));
  assert.ok(recent.jobs[0].result.pages.some((p: any) => p.signal === true));

  const active = runCliJson(sb, ['list']).items as any[];
  assert.ok(active.some((i) => i.page === 'convention' && /租户 ID/.test(i.fields.rule ?? '')));
  assert.ok(active.some((i) => i.page === 'recent' && /缓存预热任务延后/.test(i.fields.event ?? '')));
  assert.ok(active.some((i) => i.page === 'pitfall' && /TypeError: Cannot read/.test(i.fields.symptom ?? '')));
  // nav item with the same title as an existing one is merged (updated), not duplicated
  const navTitles = active.filter((i) => i.page === 'nav').map((i) => i.title);
  assert.equal(new Set(navTitles).size, navTitles.length, 'no duplicate nav titles');

  // repeat SessionStart when no new sessions changed → session hash already deposited, no new tokens
  const start2 = runHook(sb, 'SessionStart', { session_id: 'sess-live-next-2', cwd: sb.projectDir });
  assert.equal(start2.status, 0);
  await daemonCall(sb, 'drain', {}, 10_000);
  const after2 = runCliJson(sb, ['status']);
  assert.equal(after2.totals.active, after.totals.active);
  assert.equal(after2.metrics.deposits, after.metrics.deposits);
  const jobs = latestJobs(3);
  assert.equal(jobs[0].kind, 'catchup');
  if (jobs[0].status === 'done') assert.equal(jobs[0].payload.result?.sessions_processed, 0);
});

test('E2E 06 MCP bridge: memory_pages 目录 → memory_search 页内检索 → memory_edit 只编辑 / memory_add 只新增', async () => {
  const client = new McpClient(sb);
  try {
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, 'smarter-memory');
    assert.equal(typeof init.instructions, 'string');
    assert.ok(init.instructions.includes('memory_pages'));
    assert.ok(init.instructions.includes('memory_search'));
    assert.ok(init.instructions.includes('memory_add'));
    assert.ok(init.instructions.includes('memory_edit'));
    assert.ok(init.instructions.includes('.smemory/MEMORY.md'));
    assert.ok(init.instructions.includes('.smemory/wiki/*.md'));
    const tools = await client.request('tools/list', {});
    assert.deepEqual(tools.result.tools.map((t: any) => t.name).sort(), ['memory_add', 'memory_edit', 'memory_pages', 'memory_search']);
    const pagesTool = tools.result.tools.find((t: any) => t.name === 'memory_pages');
    assert.equal(pagesTool.annotations?.readOnlyHint, true);
    const searchTool = tools.result.tools.find((t: any) => t.name === 'memory_search');
    assert.deepEqual(searchTool.inputSchema.required, ['page']);
    assert.equal(searchTool.inputSchema.additionalProperties, false);
    assert.equal(searchTool.annotations?.readOnlyHint, true);
    const addTool = tools.result.tools.find((t: any) => t.name === 'memory_add');
    assert.deepEqual(addTool.inputSchema.required, ['page', 'title', 'fields']);
    assert.equal(addTool.inputSchema.additionalProperties, false);
    assert.equal(addTool.annotations?.readOnlyHint, false);
    assert.equal(addTool.annotations?.destructiveHint, false);
    const editTool = tools.result.tools.find((t: any) => t.name === 'memory_edit');
    assert.deepEqual(editTool.inputSchema.required, ['id']);
    assert.equal(editTool.inputSchema.additionalProperties, false);
    assert.equal(editTool.annotations?.readOnlyHint, false);
    assert.equal(editTool.annotations?.destructiveHint, false);

    // 1. page catalog first
    const pages = await client.callTool('memory_pages', {});
    assert.equal(pages.isError, false);
    assert.equal(pages.payload.project_key, runCliJson(sb, ['status']).project.project_key);
    assert.equal(pages.payload.config_source, 'project');
    assert.equal(pages.payload.pages.length, 9);
    const convEntry = pages.payload.pages.find((p: any) => p.page === 'convention');
    assert.deepEqual(convEntry.fields, ['rule', 'scope', 'why']);
    assert.ok(convEntry.count >= 2);
    assert.equal(pages.payload.pages.find((p: any) => p.page === 'term').count, 0);

    // 2. in-page search (0-LLM lexical)
    const s = await client.callTool('memory_search', { page: 'convention', query: 'delete key' });
    assert.equal(s.isError, false);
    assert.equal(s.payload.page, 'convention');
    assert.ok(s.payload.result_count >= 1);
    assert.ok(s.payload.items.some((it: any) => /delete key/.test(it.fields.rule ?? '')));
    assert.equal(s.payload.items[0].page, 'convention');
    // empty result is explicit
    const e = await client.callTool('memory_search', { page: 'convention', query: 'zzzqqq 不存在的内容' });
    assert.equal(e.isError, false);
    assert.equal(e.payload.result_count, 0);
    // wrong page → explicit error listing available pages
    const badPage = await client.callTool('memory_search', { page: 'nope', query: 'x' });
    assert.equal(badPage.isError, true);
    assert.match(badPage.text, /未知页面|nope/);
    // other page items are not returned
    const cross = await client.callTool('memory_search', { page: 'term', query: 'delete key' });
    assert.equal(cross.isError, false);
    assert.equal(cross.payload.result_count, 0);

    // 3. edit: agent edit → protection 1, revision trail, fields validated against page
    const target = s.payload.items.find((it: any) => /delete key/.test(it.fields.rule ?? '')) ?? s.payload.items[0];
    convId = target.id;
    const mut = await client.callTool('memory_edit', {
      id: convId,
      fields: { rule: '（修正）缓存失效必须通过 version 字段校验后软删除，禁止物理 delete。', scope: 'src/cache' },
      reason: '评审确认，旧结论会误删 KV',
    });
    assert.equal(mut.isError, false);
    assert.equal(mut.payload.protection, 1);
    assert.match(mut.payload.item.fields.rule, /^（修正）/);
    assert.equal(mut.payload.item.fields.scope, 'src/cache');
    assert.equal(mut.payload.item.version, 2);

    const shown = runCliJson(sb, ['show', convId]);
    assert.equal(shown.item.protection, 1);
    assert.equal(shown.revisions.length, 2);
    assert.equal(shown.revisions[1].action, 'agent_edit');
    assert.equal(shown.revisions[1].source, 'agent');
    assert.deepEqual(shown.page.fields.map((f: any) => f.name), ['rule', 'scope', 'why']);

    // unknown field / empty edit / nonexistent id rejected
    const badField = await client.callTool('memory_edit', { id: convId, fields: { bogus: 'x' } });
    assert.equal(badField.isError, true);
    assert.match(badField.text, /unknown_field|不存在字段/);
    const noArgs = await client.callTool('memory_edit', { id: convId });
    assert.equal(noArgs.isError, true);
    const missing = await client.callTool('memory_edit', { id: 'itm_missing', title: 'x' });
    assert.equal(missing.isError, true);

    // 3b. add: explicit memory_add creates a protected item immediately queryable from another host
    const added = await client.callTool('memory_add', {
      page: 'convention',
      title: '主动记忆测试约定',
      fields: { rule: '用户明确要求记住时用 memory_add 新增受保护条目', scope: 'MCP', why: '用户确认' },
      reason: '用户明确要求记住',
    });
    assert.equal(added.isError, false);
    assert.equal(added.payload.protection, 1);
    assert.equal(added.payload.item.page, 'convention');
    assert.equal(added.payload.item.title, '主动记忆测试约定');
    assert.equal(added.payload.item.protection, 1);
    assert.equal(added.payload.item.version, 1);
    const addedShown = runCliJson(sb, ['show', added.payload.item.id]);
    assert.equal(addedShown.revisions.length, 1);
    assert.equal(addedShown.revisions[0].action, 'create');
    assert.equal(addedShown.revisions[0].source, 'agent');
    assert.equal(addedShown.latest_source.source, 'agent');
    // duplicate request: conflict with existing id, no silent overwrite or second item
    const duplicate = await client.callTool('memory_add', {
      page: 'convention',
      title: '主动记忆测试约定',
      fields: { rule: '重复写入' },
    });
    assert.equal(duplicate.isError, true);
    assert.match(duplicate.text, /conflict|已存在/);
    assert.ok(duplicate.text.includes(added.payload.item.id));
    // unknown page / unknown field rejected with page config validation
    const badAddPage = await client.callTool('memory_add', { page: 'nope', title: 'x', fields: { rule: 'x' } });
    assert.equal(badAddPage.isError, true);
    assert.match(badAddPage.text, /未知页面|nope/);
    const badAddField = await client.callTool('memory_add', {
      page: 'convention',
      title: '另一个约定',
      fields: { bogus: 'x' },
    });
    assert.equal(badAddField.isError, true);
    assert.match(badAddField.text, /unknown_field|不存在字段/);
    // another host (separate MCP process) sees the new item immediately without waiting for generation
    const otherHost = new McpClient(sb);
    try {
      await otherHost.initialize();
      const otherFound = await otherHost.callTool('memory_search', { page: 'convention', query: '主动记忆测试约定' });
      assert.equal(otherFound.isError, false);
      assert.ok(otherFound.payload.items.some((it: any) => it.id === added.payload.item.id));
    } finally {
      await otherHost.close();
    }

    // 4. JSON-RPC errors
    const badTool = await client.request('tools/call', { name: 'memory_delete', arguments: {} });
    assert.equal(badTool.error.code, -32602);
    const badMethod = await client.request('no_such_method', {});
    assert.equal(badMethod.error.code, -32601);
  } finally {
    await client.close();
  }
});

test('E2E 07 anti-rollback (protected): later deposit cannot overwrite an agent-edited item', async () => {
  const corrected = runCliJson(sb, ['show', convId]).item;
  const sess5 = writeSession(sb, {
    id: 'sess-5',
    cwd: sb.projectDir,
    user: '缓存层排查',
    assistant: '约定：缓存失效必须走 version 字段，禁止直接 delete key。\n涉及文件：无',
    commands: [],
    files: [],
  });
  runHook(sb, 'SessionStart', { session_id: 'sess-5-next', cwd: sb.projectDir });
  await daemonCall(sb, 'drain', {}, 20_000);

  const catchupJob = latestJobs(5).find((j) => j.kind === 'catchup');
  assert.ok(catchupJob, 'expected a catchup job');
  assert.equal(catchupJob.status, 'done');
  const convPage = catchupJob.payload.result!.pages.find((p) => p.page === 'convention')!;
  assert.ok(convPage, 'convention page should run');
  assert.ok(
    convPage.guards.includes(`blocked_protected:${convId}`),
    `expected blocked_protected guard, got ${JSON.stringify(convPage.guards)}`,
  );
  assert.equal(convPage.applied.created, 0);
  const item = runCliJson(sb, ['show', convId]).item;
  assert.equal(item.fields.rule, corrected.fields.rule, 'agent correction must survive');
  assert.equal(item.protection, 1);
  assert.equal(item.version, corrected.version);
  const activeConvs = runCliJson(sb, ['list', '--page', 'convention']).items as any[];
  assert.equal(activeConvs.filter((i) => i.title === item.title).length, 1);
});

test('E2E 08 anti-rollback (invalidated): deposit cannot resurrect an invalidated item; edits refused', async () => {
  const store = new Store(dbPath);
  let invId = '';
  try {
    // Invalidation only happens through generation in v0.2; seed an invalidated pitfall with the exact title the mock will produce.
    const existing = store.listItems(runCliJson(sb, ['status']).project.project_key, { page: 'pitfall' });
    const victim = existing.find((i) => i.id === pitfallId) ?? existing[0];
    assert.ok(victim);
    pitfallId = victim.id;
    store.updateItem(victim.id, { status: 'invalidated', source: 'bootstrap', action: 'invalidate', reason: '导出逻辑已重构' });
    invId = victim.id;
    assert.equal(store.getItem(invId)!.status, 'invalidated');
  } finally {
    store.close();
  }

  const pitsBefore = runCliJson(sb, ['list', '--page', 'pitfall', '--all']).count;

  // agent tries to edit the invalidated item → refused
  const client = new McpClient(sb);
  try {
    const r = await client.callTool('memory_edit', { id: invId, title: '复活一下' });
    assert.equal(r.isError, true);
    assert.match(r.text, /invalidated|已作废/);
  } finally {
    await client.close();
  }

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
  runHook(sb, 'SessionStart', { session_id: 'sess-6-next', cwd: sb.projectDir });
  await daemonCall(sb, 'drain', {}, 20_000);

  const catchupJob = latestJobs(5).find((j) => j.kind === 'catchup');
  assert.ok(catchupJob, 'expected a catchup job');
  const pitPage = catchupJob.payload.result!.pages.find((p) => p.page === 'pitfall')!;
  assert.ok(pitPage, 'pitfall page should run');
  assert.ok(
    pitPage.guards.includes(`blocked_resurrect:${invId}`),
    `expected blocked_resurrect guard, got ${JSON.stringify(catchupJob.payload)}`,
  );
  assert.equal(pitPage.applied.created, 0);
  assert.equal(runCliJson(sb, ['show', invId]).item.status, 'invalidated');
  const pitsAfter = runCliJson(sb, ['list', '--page', 'pitfall', '--all']).count;
  assert.equal(pitsAfter, pitsBefore, 'no new pitfall item should be created from the same stale conclusion');
});

test('E2E 09 project config drives structure: new page with its own fields + custom prompt', async () => {
  const raw = parseYaml(fs.readFileSync(projectConfigPath, 'utf8')) as any;
  raw.pages.decision = {
    title: '决策',
    description: '关键取舍',
    fields: { choice: '选了什么', why: '为什么' },
    signals: ['决定'],
  };
  fs.writeFileSync(projectConfigPath, stringifyYaml(raw, { lineWidth: 0 }));

  const pages = runCliJson(sb, ['pages']);
  assert.match(pages.config_source, /project/);
  const dec = pages.pages.find((p: any) => p.page === 'decision');
  assert.ok(dec, 'new page shows up in catalog');
  assert.deepEqual(dec.fields, ['choice', 'why']);

  const sess7 = writeSession(sb, {
    id: 'sess-7',
    cwd: sb.projectDir,
    user: '定一下包管理器',
    assistant: '决定：包管理器切换为 pnpm。\n涉及文件：无',
    commands: [],
    files: [],
  });
  runHook(sb, 'SessionStart', { session_id: 'sess-7-next', cwd: sb.projectDir });
  await daemonCall(sb, 'drain', {}, 20_000);
  const items = runCliJson(sb, ['list', '--page', 'decision']).items as any[];
  assert.equal(items.length, 1, `jobs=${JSON.stringify(latestJobs(2).map((j) => ({ status: j.status, payload: j.payload })))}`);
  assert.match(items[0].title, /^decision ·/);
  assert.ok(items[0].fields.choice && items[0].fields.why !== undefined);

  // MCP searches respect page field definitions from the updated config
  const client = new McpClient(sb);
  try {
    const r = await client.callTool('memory_search', { page: 'decision', query: 'pnpm' });
    assert.equal(r.isError, false);
    assert.equal(r.payload.result_count, 1);
    const edit = await client.callTool('memory_edit', { id: items[0].id, fields: { why: '统一锁文件' } });
    assert.equal(edit.isError, false);
    assert.equal(edit.payload.item.fields.why, '统一锁文件');
  } finally {
    await client.close();
  }
});

test('E2E 10 CLI edit (human) → protection=2; unknown page/field rejected', () => {
  const r = runCliJson(sb, ['edit', convId, '--title', '约定 · 缓存失效走 version（人工确认）', '--fields', '{"rule":"人工确认：缓存失效必须通过 version 字段校验后软删除。"}', '--reason', '人工复核']);
  assert.equal(r.protection, 2);
  assert.equal(r.item.title, '约定 · 缓存失效走 version（人工确认）');
  const shown = runCliJson(sb, ['show', convId]);
  const last = shown.revisions[shown.revisions.length - 1];
  assert.equal(last.action, 'human_edit');
  assert.equal(last.source, 'human');

  const bad = runCli(sb, ['edit', convId, '--fields', '{"nope":"x"}']);
  assert.notEqual(bad.status, 0);
  const badList = runCli(sb, ['list', '--page', 'nope']);
  assert.notEqual(badList.status, 0);
});

test('E2E 11 disable / enable: SessionStart hook stays silent while disabled and works after enable', async () => {
  runCliJson(sb, ['disable']);
  for (let i = 0; i < 40; i++) {
    try {
      await daemonCall(sb, 'ping', {}, 150);
      await sleep(50);
    } catch {
      break;
    }
  }
  writeSession(sb, {
    id: 'sess-8',
    cwd: sb.projectDir,
    user: '禁用期间',
    assistant: '约定：不会沉淀',
    commands: [],
    files: [],
  });
  const off = runHook(sb, 'SessionStart', { session_id: 'sess-8-next', cwd: sb.projectDir });
  assert.equal(off.status, 0);
  assert.equal(off.stdout, '', 'disabled plugin must exit silently');
  await sleep(300);
  let alive = true;
  try {
    await daemonCall(sb, 'ping', {}, 200);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'no daemon should be running while disabled');

  runCliJson(sb, ['enable']);
  const on1 = runHook(sb, 'SessionStart', { session_id: 'sess-9', cwd: sb.projectDir });
  assert.equal(on1.status, 0);
  assert.equal(on1.stdout, '');
  const up = await waitForDaemon(sb, 6000);
  if (!up) {
    // hook may have failed open before the daemon was ready; a second SessionStart wakes it
    runHook(sb, 'SessionStart', { session_id: 'sess-9', cwd: sb.projectDir });
    assert.equal(await waitForDaemon(sb, 6000), true);
  }
});

test('E2E 12 status metrics & pages: counts by page, metering, config source', () => {
  const status = runCliJson(sb, ['status']);
  const m = status.metrics;
  assert.equal(status.llm.mode, 'mock');
  assert.equal(status.config_source, 'project');
  assert.equal(status.catalog.length, 10, '9 preset pages + custom decision page');
  assert.ok(m.llm_calls >= 4, `llm_calls=${m.llm_calls}`);
  assert.ok(m.llm_tokens_in > 0 && m.llm_tokens_out > 0);
  assert.ok(m.hooks >= 5, `hooks=${m.hooks}`);
  assert.ok(m.searches >= 4, `searches=${m.searches}`);
  assert.ok(m.deposits >= 3, `deposits=${m.deposits}`);
  assert.equal(m.job_errors, 0, 'no async deposit job may fail');
  assert.ok(m.mutations >= 3, `mutations=${m.mutations}`);
  assert.equal(m.markdown_human_edits, 0, 'markdown layer removed');
  const proj = status.project;
  assert.equal(proj.name, path.basename(sb.projectDir));
  assert.ok(proj.counts.nav.active >= 1);
  assert.ok(proj.counts.convention.active >= 1);
  assert.ok(proj.counts.pitfall.invalidated >= 1, 'invalidated item is counted separately');
  assert.equal(proj.roots[0], sb.projectDir);
  assert.ok(proj.active >= 4 && proj.invalidated >= 1);
  assert.equal(status.dream.auto_enabled, true);
  assert.equal(status.dream.memory_md_exists, true);
  assert.ok(status.dream.wiki_pages.some((w: any) => w.slug === 'project-architecture'));
});

test('E2E 12b dream: CLI dry-run previews L2+L3, PINNED.md triggers regen, status & up_to_date work', async () => {
  const memoryMdPath = path.join(projectMemoryDir, 'MEMORY.md');
  const wikiPath = path.join(projectMemoryDir, 'wiki', 'project-architecture.md');
  const pinnedMdPath = path.join(projectMemoryDir, 'PINNED.md');
  fs.writeFileSync(pinnedMdPath, '# 置顶规则\n- 严禁绕过确定性护栏\n', 'utf8');

  // dry-run previews both MEMORY.md and L2 wiki without overwriting disk with PINNED content
  const dry = runCliJson(sb, ['dream', '--dry-run']);
  assert.equal(dry.dry_run, true);
  assert.equal(dry.written, false);
  assert.equal(dry.skipped, false);
  assert.equal(dry.input_counts.has_pinned, true);
  assert.ok(dry.memory_md.includes(convId), 'human-locked item should appear in preview');
  assert.ok(dry.wiki_ops.some((o: any) => o.slug === 'project-architecture' && o.action === 'upsert' && o.content));
  assert.equal(fs.readFileSync(memoryMdPath, 'utf8').includes('严禁绕过确定性护栏'), false);

  // human-readable dry-run shows preview blocks
  const dryText = runCli(sb, ['dream', '--dry-run']);
  assert.equal(dryText.status, 0);
  assert.match(dryText.stdout, /--- MEMORY\.md preview ---/);
  assert.match(dryText.stdout, /--- wiki\/project-architecture\.md preview ---/);

  // real dream regenerates MEMORY.md + L2 wiki and updates status
  const real = runCliJson(sb, ['dream']);
  assert.equal(real.dry_run, false);
  assert.equal(real.written, true);
  assert.equal(real.skipped, false);
  assert.ok(fs.existsSync(memoryMdPath));
  assert.ok(fs.existsSync(wikiPath));
  const disk = fs.readFileSync(memoryMdPath, 'utf8');
  assert.ok(disk.includes('严禁绕过确定性护栏'));
  assert.ok(disk.includes(convId));
  assert.ok(disk.includes('.smemory/wiki/project-architecture.md'));

  const status = runCliJson(sb, ['status']);
  assert.equal(status.dream.auto_enabled, true);
  assert.equal(status.dream.memory_md_exists, true);
  assert.equal(status.dream.pinned_md_exists, true);
  assert.ok(status.dream.wiki_pages.some((w: any) => w.slug === 'project-architecture'));
  assert.ok(status.dream.last_run_at);
  assert.ok(typeof status.dream.last_revision_id === 'number' && status.dream.last_revision_id > 0);

  // second run is skipped as up_to_date
  const again = runCliJson(sb, ['dream']);
  assert.equal(again.skipped, true);
  assert.equal(again.skip_reason, 'up_to_date');

  // Daemon RPC clear_project behavior is covered in unit test; here just verify recent_jobs includes dream
  const recent = await daemonCall(sb, 'recent_jobs', { cwd: sb.projectDir, limit: 15 });
  assert.ok(recent.jobs.some((j: any) => j.kind === 'dream' && j.status === 'done'));
});

test('E2E 13 doctor: reports project config and SessionStart-only hooks', () => {
  const res = runCliJson(sb, ['doctor']);
  const byName = Object.fromEntries(res.checks.map((c: any) => [c.name, c]));
  assert.equal(byName.memory_config.status, 'PASS');
  assert.match(byName.memory_config.detail, /10 pages/);
  assert.equal(byName.memory_dir.status, 'PASS');
  assert.equal(byName.hooks.status, 'PASS');
  assert.match(byName.hooks.detail, /1 events \(SessionStart\)/);
  assert.equal(byName.mcp.status, 'PASS');
});

test('E2E 14 uninstall: restores the exact original hooks.json / config.toml and hook fails-open without daemon', async () => {
  const res = runCliJson(sb, ['uninstall']);
  assert.equal(res.hooksRemoved, 1);
  assert.equal(res.configBlockRemoved, true);
  assert.equal(res.hooksFileDeleted, false);
  assert.equal(res.configFileDeleted, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), ORIGINAL_HOOKS);
  assert.equal(fs.readFileSync(configPath, 'utf8').trimEnd(), ORIGINAL_CONFIG.trimEnd());
  assert.equal(fs.existsSync(path.join(sb.home, 'install-manifest.json')), false);
  assert.deepEqual(res.skills.map((x: any) => x.name), ['smarter-memory']);
  assert.ok(res.skills.every((x: any) => x.removed));
  assert.equal(fs.existsSync(path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md')), false);
  assert.equal(
    fs.existsSync(path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'references', 'onboarding.md')),
    false,
  );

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
    const st1 = runCliJson(sb2, ['status'], { env: shortEnv });
    assert.equal(st1.llm.mode, 'mock');
    assert.equal(await waitForDaemon(sb2, 3000), true);
    assert.ok(fs.existsSync(path.join(sb2.projectDir, '.smemory', 'runtime', 'daemon.pid')));

    await sleep(1200);
    let stillAlive = true;
    try {
      await daemonCall(sb2, 'ping', {}, 400);
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false, 'daemon should have exited after idle timeout');
    if (!isNamedPipe(sb2.socketPath)) {
      assert.equal(fs.existsSync(sb2.socketPath), false, 'socket file should be cleaned up on idle exit');
    }
    assert.equal(fs.existsSync(path.join(sb2.projectDir, '.smemory', 'runtime', 'daemon.pid')), false);

    const st2 = runCliJson(sb2, ['status'], { env: shortEnv });
    assert.equal(st2.daemon.pid > 0, true);
    assert.equal(await waitForDaemon(sb2, 3000), true);
    const pong = await daemonCall(sb2, 'ping', {}, 1000);
    assert.equal(pong.pong, true);
    await daemonCall(sb2, 'shutdown', {}, 800);
    await sleep(200);
  } finally {
    cleanupSandbox(sb2);
  }
});