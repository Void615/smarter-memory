import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { MockRunner } from '../src/llm/mock-runner';
import { searchMemory } from '../src/consume/search';
import {
  handlePostToolUse,
  handlePreToolUse,
  handleSessionStart,
  handleUserPromptSubmit,
  buildSessionDigest,
} from '../src/consume/push';
import {
  commandMatches,
  errorFingerprintMatches,
  extractToolCommand,
  extractToolPaths,
  keywordMatches,
  pathMatches,
} from '../src/consume/matcher';
import { applyOps, validateOps } from '../src/deposit/stage2';
import { Store } from '../src/store/store';
import { normalizeErrorText } from '../src/util';
import { ItemRecord, ResolvedProject } from '../src/types';

function setupDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-consume-'));
  const cfg = getConfig({
    home: dir,
    dbPath: path.join(dir, 'memory.db'),
    projectsDir: path.join(dir, 'projects'),
    rerankMinRelevance: 0.35,
    searchDefaultLimit: 5,
    pushMaxItems: 2,
    digestMaxChars: 400,
  });
  const store = new Store(cfg.dbPath);
  const project: ResolvedProject = { project_key: 'p_demo', codex_project_id: 'proj', name: 'demo', roots: ['/repo/demo'] };
  store.upsertProject(project);
  return { dir, cfg, store, project };
}

test('matcher: path / command / keyword / error fingerprint matching', () => {
  assert.equal(pathMatches('src/order/export.ts', 'src/order/'), true);
  assert.equal(pathMatches('/repo/src/order/export.ts', 'src/order/export.ts'), true);
  assert.equal(pathMatches('src/order2/export.ts', 'src/order/'), false);
  assert.equal(pathMatches('src/anything/deep/file.ts', 'src/**/*.ts'), true);
  assert.equal(pathMatches('src/a/b.ts', 'src/**/*.ts'), true);
  assert.equal(pathMatches('lib/a.ts', 'src/**/*.ts'), false);

  assert.equal(commandMatches('npm test -- --watch', 'npm test'), true);
  assert.equal(commandMatches('pnpm test', 'npm test'), false);
  assert.equal(commandMatches(null, 'npm test'), false);

  assert.equal(keywordMatches('请问仓储层禁止直接调用外部 API 吗', '仓储层'), true);
  assert.equal(keywordMatches('abc', 'a'), false, 'single-char keywords are ignored');

  const fp = normalizeErrorText('AssertionError: expect(exportOrder) timeout');
  assert.equal(errorFingerprintMatches('xx\nAssertionError: expect(exportOrder) timeout at src/a.ts:12', fp), true);
  const fp2 = normalizeErrorText('TypeError: Cannot read properties of undefined at line 42');
  assert.equal(errorFingerprintMatches('TypeError: Cannot read properties of undefined at line 99', fp2), true, 'numbers are normalized away');
  assert.equal(errorFingerprintMatches('completely different output', fp2), false);

  assert.deepEqual(extractToolPaths({ file_path: 'src/a.ts' }), ['src/a.ts']);
  assert.deepEqual(extractToolPaths('*** Update File: src/b.ts\n*** Begin Patch'), ['src/b.ts']);
  assert.ok(extractToolPaths({ command: ['cat', 'src/c.ts'] }).includes('src/c.ts'));
  assert.equal(extractToolCommand({ command: ['npm', 'test'] }), 'npm test');
  assert.equal(extractToolCommand({ cmd: 'ls -la' }), 'ls -la');
});

test('stage2 guards: anti-rollback blocks protected updates and invalidated resurrection', () => {
  const { dir, store } = setupDb();
  const source = { source: 'bootstrap', sessionIds: ['s1'] };

  // create
  const s1 = applyOps(
    store,
    'p_demo',
    'convention',
    [{ op: 'create', title: '禁止直连外部 API', content: '必须经 client 封装', triggers: { keywords: ['外部 API'] } }],
    source,
  );
  assert.equal(s1.created, 1);

  // duplicate create on an unprotected active item degrades into merge (update)
  const s2 = applyOps(
    store,
    'p_demo',
    'convention',
    [{ op: 'create', title: '禁止直连外部 API', content: '补充：走 ClientGateway', triggers: { keywords: ['ClientGateway'] } }],
    source,
  );
  assert.equal(s2.updated, 1);
  assert.equal(s2.created, 0);
  const items = store.listItems('p_demo', { category: 'convention' });
  assert.equal(items.length, 1);
  const id = items[0].id;
  assert.match(items[0].content, /ClientGateway/);
  assert.deepEqual(items[0].triggers.keywords, ['外部 API', 'ClientGateway']);

  // agent corrects the item → protection = 1
  store.updateItem(id, { content: '（修正）必须经 ClientGateway 封装', protection: 1, source: 'agent', action: 'agent_update', reason: 'test' });

  // deposit tries update + invalidate + create with same title → all blocked
  const s3 = applyOps(
    store,
    'p_demo',
    'convention',
    [
      { op: 'update', item_id: id, content: 'old stale fact' },
      { op: 'invalidate', item_id: id, reason: 'stale' },
      { op: 'create', title: '禁止直连外部 API', content: 'old stale fact' },
    ],
    { source: 'deposit', sessionIds: ['s2'] },
  );
  assert.equal(s3.updated, 0);
  assert.equal(s3.invalidated, 0);
  assert.equal(s3.created, 0);
  assert.equal(s3.skipped, 3);
  assert.ok(s3.guards.some((g) => g.startsWith('blocked_protected:')));
  const after = store.getItem(id)!;
  assert.equal(after.content, '（修正）必须经 ClientGateway 封装');
  assert.equal(after.status, 'active');
  assert.equal(after.protection, 1);

  // invalidated item can never be resurrected by a later create with the same title
  const p1 = applyOps(
    store,
    'p_demo',
    'pitfall',
    [{ op: 'create', title: '避坑 · 导出超时', content: '旧结论：加 sleep' }],
    source,
  );
  assert.equal(p1.created, 1);
  const pit = store.listItems('p_demo', { category: 'pitfall' })[0];
  store.updateItem(pit.id, { status: 'invalidated', protection: 1, source: 'agent', action: 'agent_invalidate', reason: '已修复' });
  const p2 = applyOps(
    store,
    'p_demo',
    'pitfall',
    [{ op: 'create', title: '避坑 · 导出超时', content: '旧结论：加 sleep' }],
    { source: 'deposit', sessionIds: ['s3'] },
  );
  assert.equal(p2.created, 0);
  assert.equal(p2.skipped, 1);
  assert.ok(p2.guards.some((g) => g.startsWith('blocked_resurrect:')));
  assert.equal(store.getItem(pit.id)!.status, 'invalidated');

  // validateOps drops malformed / wrong-category ops
  const ops = validateOps(
    {
      operations: [
        { op: 'create', category: 'pitfall', title: 'x', content: 'y' }, // wrong category for nav
        { op: 'create', title: 'ok', content: 'ok', category: 'nav' },
        { op: 'update', item_id: '' },
        { op: 'delete', item_id: 'itm_1' },
        { op: 'update', item_id: 'itm_1', content: 'fine' },
        'garbage',
      ],
    },
    'nav',
  );
  assert.equal(ops.length, 2);
  assert.equal(ops[0].op, 'create');
  assert.equal(ops[1].op, 'update');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('search: empty query → empty (no LLM); single hit → short-circuit; ambiguous → judge rerank; weak → filtered out', async () => {
  const { dir, cfg, store } = setupDb();
  const runner = new MockRunner();
  const mk = (category: any, title: string, content: string, triggers: any = {}) =>
    store.createItem({ project_key: 'p_demo', category, title, content, triggers, source: 'bootstrap', session_id: 's1' });

  const conv = mk('convention', '约定 · 禁止直连数据库', '数据访问必须经过 Repository 层封装', {
    keywords: ['Repository', '直连数据库', '数据访问'],
  });
  mk('nav', '代码导航 · src/api/user.ts', '用户接口入口', { paths: ['src/api/user.ts'], keywords: ['user'] });
  mk('pitfall', '避坑 · 缓存穿透', '缓存穿透要在布隆过滤器层拦截', { keywords: ['缓存穿透', '布隆过滤器'] });
  mk('recent', '近期动态 · 缓存策略调整', '决定：缓存策略改为 LRU + TTL', { keywords: ['缓存策略', 'LRU'] });
  mk('recent', '近期动态 · 缓存策略回滚预案', '决定：缓存策略保留回滚开关', { keywords: ['缓存策略'] });
  // two equally-matching items to force the judge, with low overlap for the weak query
  mk('recent', '近期动态 · 监控告警配置', '监控告警通知配置', { keywords: ['监控'] });
  mk('recent', '近期动态 · 监控告警规则', '监控告警规则说明', { keywords: ['监控'] });

  const r0 = await searchMemory(store, runner, cfg, { projectKey: 'p_demo', query: 'zzzqqq yyyy' });
  assert.equal(r0.strategy, 'empty');
  assert.equal(r0.result_count, 0);
  assert.equal(r0.tokens.input, 0);

  const r1 = await searchMemory(store, runner, cfg, { projectKey: 'p_demo', query: 'Repository 数据访问' });
  assert.equal(r1.strategy, 'short_circuit');
  assert.equal(r1.result_count, 1);
  assert.equal(r1.items[0].id, conv.id);
  assert.equal(r1.tokens.input, 0, 'short-circuit must not call the LLM');
  assert.equal(r1.items[0].sources[0].source, 'bootstrap');
  assert.equal(r1.items[0].sources[0].session_id, 's1');
  assert.equal(store.getItem(conv.id)!.use_count, 1);

  const r2 = await searchMemory(store, runner, cfg, { projectKey: 'p_demo', query: '缓存策略' });
  assert.equal(r2.strategy, 'judge');
  assert.equal(r2.reranked, true);
  assert.ok(r2.tokens.input > 0);
  // the two "缓存策略" items both survive; the weakly-related pitfall is filtered out by relevance
  assert.equal(r2.result_count, 2);
  const titles = r2.items.map((i) => i.title).join(' | ');
  assert.match(titles, /缓存策略调整/);
  assert.match(titles, /缓存策略回滚预案/);
  assert.ok(r2.items.every((i) => (i.relevance ?? 0) >= 0.35));

  // weak matches: judge scores them below threshold → explicit empty result (never stuffs noise)
  const r3 = await searchMemory(store, runner, cfg, {
    projectKey: 'p_demo',
    query: '监控 数据库 接口 部署 日志 告警 测试 缓存策略',
  });
  assert.equal(r3.strategy, 'judge');
  assert.equal(r3.result_count, 0);
  assert.ok(r3.tokens.input > 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('push: session digest is stable and bounded; light push dedupes per session', () => {
  const { dir, cfg, store, project } = setupDb();
  const conv = store.createItem({
    project_key: 'p_demo',
    category: 'convention',
    title: '约定 · 禁止直连外部 API',
    content: '仓储层必须通过 client 封装调用外部 API',
    triggers: { keywords: ['直连外部', '外部 API'] },
    source: 'bootstrap',
  });
  const nav = store.createItem({
    project_key: 'p_demo',
    category: 'nav',
    title: '代码导航 · src/api/user.ts',
    content: '用户接口入口',
    triggers: { paths: ['src/api/user.ts'] },
    source: 'bootstrap',
  });
  const pit = store.createItem({
    project_key: 'p_demo',
    category: 'pitfall',
    title: '避坑 · 导出断言失败',
    content: '命令 npm test 失败：AssertionError: expect(exportOrder) timeout',
    triggers: { error_fingerprints: [normalizeErrorText('AssertionError: expect(exportOrder) timeout')] },
    source: 'bootstrap',
  });

  const d1 = buildSessionDigest(project, store.listItems('p_demo'), cfg.digestMaxChars);
  const d2 = buildSessionDigest(project, store.listItems('p_demo'), cfg.digestMaxChars);
  assert.ok(d1);
  assert.equal(d1, d2, 'digest must be deterministic (prompt-cache friendly)');
  assert.ok(d1!.length <= cfg.digestMaxChars);
  assert.match(d1!, /^<smarter-memory project="demo">/);
  assert.match(d1!, /导航: 代码导航 · src\/api\/user\.ts/);
  assert.match(d1!, /约定\(1\)/);
  assert.match(d1!, /避坑\(1\)/);

  const s1 = handleSessionStart(store, cfg, project, 'sess-x');
  assert.equal(s1.hit, true);
  assert.equal(s1.additionalContext, d1);

  // UserPromptSubmit: keyword hit → hint; same session again → deduped
  const u1 = handleUserPromptSubmit(store, cfg, project, 'sess-x', '请问仓储层能直连外部 API 吗？');
  assert.equal(u1.hit, true);
  assert.match(u1.additionalContext!, /\[约定\]/);
  assert.equal(u1.items?.[0], conv.id);
  const u2 = handleUserPromptSubmit(store, cfg, project, 'sess-x', '请问仓储层能直连外部 API 吗？');
  assert.equal(u2.hit, false);
  assert.equal(u2.note, 'deduped');
  const u3 = handleUserPromptSubmit(store, cfg, project, 'sess-y', '请问仓储层能直连外部 API 吗？');
  assert.equal(u3.hit, true, 'dedupe is scoped per session');

  // PreToolUse: path trigger → hint; second time deduped
  const p1 = handlePreToolUse(store, cfg, project, 'sess-x', 'shell', { command: ['cat', 'src/api/user.ts'] });
  assert.equal(p1.hit, true);
  assert.match(p1.additionalContext!, /\[导航\]/);
  assert.equal(p1.items?.[0], nav.id);
  const p2 = handlePreToolUse(store, cfg, project, 'sess-x', 'shell', { file_path: 'src/api/user.ts' });
  assert.equal(p2.hit, false);

  // PostToolUse: error fingerprint → hint
  const o1 = handlePostToolUse(store, cfg, project, 'sess-x', 'shell', {
    output: 'running...\nAssertionError: expect(exportOrder) timeout\n    at src/a.ts:12',
  });
  assert.equal(o1.hit, true);
  assert.match(o1.additionalContext!, /\[避坑\]/);
  assert.equal(o1.items?.[0], pit.id);
  const o2 = handlePostToolUse(store, cfg, project, 'sess-x', 'shell', { output: 'AssertionError: expect(exportOrder) timeout' });
  assert.equal(o2.hit, false, 'same session → deduped');
  const o3 = handlePostToolUse(store, cfg, project, 'sess-z', 'shell', { output: 'nothing relevant here at all' });
  assert.equal(o3.hit, false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('digest: never exceeds maxChars even with many items', () => {
  const items: ItemRecord[] = [];
  for (let i = 0; i < 30; i++) {
    items.push({
      id: `itm_${String(i).padStart(3, '0')}`,
      project_key: 'p',
      category: i % 2 === 0 ? 'nav' : 'convention',
      title: `一个非常非常长的标题用来测试摘要长度限制是否会超限 ${i}`,
      content: 'x'.repeat(200),
      triggers: {},
      status: 'active',
      protection: 0,
      version: 1,
      use_count: 0,
      last_used_at: null,
      created_at: 1,
      updated_at: 1,
      invalidated_at: null,
      invalidated_reason: null,
    });
  }
  const digest = buildSessionDigest({ name: 'big' }, items, 200)!;
  assert.ok(digest.length <= 200, `digest length ${digest.length}`);
  assert.ok(digest.startsWith('<smarter-memory project="big">'));
  assert.ok(digest.endsWith('</smarter-memory>'));
});