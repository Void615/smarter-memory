import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Store } from '../src/store/store';
import {
  DEFAULT_PAGES,
  defaultMemoryConfig,
  ensureProjectConfig,
  loadMemoryConfig,
  memoryConfigPath,
} from '../src/memory-config';
import { editItem, listPageCatalog, searchPage, RecallError } from '../src/recall';
import { detectPageSignals } from '../src/signals';

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sm-recall-'));
}

test('memory-config: 9-page preset, builtin fallback, project config override and invalid fallback', () => {
  const root = tmpProject();
  const loaded0 = loadMemoryConfig(root);
  assert.equal(loaded0.source, 'default');
  assert.equal(loaded0.config.pages.length, 9);
  assert.deepEqual(
    loaded0.config.pages.map((p) => p.id),
    ['nav', 'convention', 'pitfall', 'recent', 'experience', 'preference', 'environment', 'pointer', 'term'],
  );
  for (const p of DEFAULT_PAGES) assert.ok(p.fields.length >= 2 && p.description.length > 0, `${p.id} has fields + description`);

  // ensureProjectConfig writes the preset once and never overwrites user edits
  assert.equal(ensureProjectConfig(root), true);
  const file = memoryConfigPath(root);
  assert.ok(fs.existsSync(file));
  assert.equal(ensureProjectConfig(root), false);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.pages.length, 9);

  const custom = {
    version: 1,
    limits: { title_max: 30 },
    pages: [
      { id: 'decision', title: '决策', description: '为什么这么定', fields: [{ name: 'choice', description: '选了什么' }, { name: 'why' }] },
      { id: 'bad id!', title: 'x', fields: ['a'] },
      { id: 'nofields', title: 'x', fields: [] },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(custom));
  const loaded1 = loadMemoryConfig(root);
  assert.equal(loaded1.source, 'project');
  assert.deepEqual(loaded1.config.pages.map((p) => p.id), ['decision']);
  assert.deepEqual(loaded1.config.pages[0].fields.map((f) => f.name), ['choice', 'why']);

  fs.writeFileSync(file, '{ not json');
  const loaded2 = loadMemoryConfig(root);
  assert.equal(loaded2.source, 'invalid_fallback');
  assert.equal(loaded2.config.pages.length, 9);
});

test('signals: regex gating per page; pages without signals always run', () => {
  const cfg = defaultMemoryConfig();
  const pack = '## User Requests\n- 约定：所有导出必须流式写入\n## Commands\n- `npm test` => FAILED (exit=1) :: AssertionError: boom\n';
  const sig = detectPageSignals(cfg.pages, pack);
  assert.equal(sig.convention.active, true);
  assert.equal(sig.pitfall.active, true);
  assert.equal(sig.nav.active, true);
  assert.equal(sig.term.active, false);
  assert.equal(sig.preference.active, false);

  const custom = [{ id: 'free', title: 'free', description: '', fields: [{ name: 'x' }] }];
  assert.equal(detectPageSignals(custom, 'nothing matches').free.active, true);
});

test('recall + store: page catalog, in-page search ranking, edit guards, merge and anti-rollback', () => {
  const root = tmpProject();
  const cfgFile = path.join(root, '.smarter-memory', 'config.json');
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      pages: [
        { id: 'decision', title: '决策', description: '为什么这么定', fields: [{ name: 'choice' }, { name: 'why' }] },
        { id: 'note', title: '备忘', description: '杂项', fields: [{ name: 'text' }] },
      ],
    }),
  );
  const config = loadMemoryConfig(root).config;
  const store = new Store(path.join(root, '.smarter-memory', 'memory.db'));
  try {
    const pk = 'p_test';
    const a = store.createItem({ project_key: pk, page: 'decision', title: '导出改流式', fields: { choice: '分块流式写入', why: '避免大文件 OOM' }, source: 'test' });
    const b = store.createItem({ project_key: pk, page: 'decision', title: '缓存淘汰策略', fields: { choice: 'LRU 淘汰', why: '命中率' }, source: 'test' });
    store.createItem({ project_key: pk, page: 'note', title: '日志目录', fields: { text: 'logs/' }, source: 'test' });

    // page catalog: only configured pages, with active counts and declared field names
    const cat = listPageCatalog(store, config, pk);
    assert.deepEqual(cat.map((c) => [c.page, c.count]), [['decision', 2], ['note', 1]]);
    assert.deepEqual(cat[0].fields, ['choice', 'why']);

    // in-page search: only active items of that page; title match ranks above field-only match
    const r = searchPage(store, config, pk, 'decision', '流式', 5);
    assert.equal(r.page, 'decision');
    assert.equal(r.candidate_count, 2);
    assert.equal(r.result_count, 1);
    assert.equal(r.items[0].id, a.id);
    assert.equal(store.getItem(a.id)!.use_count, 1, 'search marks items used');
    const r2 = searchPage(store, config, pk, 'decision', 'LRU', 5);
    assert.equal(r2.items[0].id, b.id);
    assert.equal(searchPage(store, config, pk, 'decision', 'zzzqqq', 5).result_count, 0);
    assert.throws(() => searchPage(store, config, pk, 'nope', 'x', 5), (e: any) => e instanceof RecallError && e.code === 'unknown_page');

    // edit: title + fields, bumps version, protection 1 for agent, 2 for human
    const edited = editItem(store, config, pk, a.id, { title: '导出改流式（修正）', fields: { why: '避免大文件 OOM，且更快' }, reason: 'review' }, 'agent');
    assert.equal(edited.title, '导出改流式（修正）');
    assert.equal(edited.fields.why, '避免大文件 OOM，且更快');
    assert.equal(edited.fields.choice, '分块流式写入', 'untouched fields kept');
    assert.equal(edited.protection, 1);
    assert.equal(edited.version, 2);
    const human = editItem(store, config, pk, a.id, { fields: { choice: '流式' } }, 'human');
    assert.equal(human.protection, 2);
    assert.equal(human.version, 3);
    // unknown field rejected
    assert.throws(() => editItem(store, config, pk, a.id, { fields: { bogus: 'x' } }, 'agent'), (e: any) => e.code === 'unknown_field');
    // empty edit rejected
    assert.throws(() => editItem(store, config, pk, a.id, {}, 'agent'), (e: any) => e.code === 'empty_edit');
    // cross-project item not found
    assert.throws(() => editItem(store, config, 'p_other', a.id, { title: 'x' }, 'agent'), (e: any) => e.code === 'not_found');

    // invalidated items: excluded from search and cannot be edited
    const inv = store.updateItem(b.id, { status: 'invalidated', source: 'test', action: 'invalidate', reason: 'obsolete' })!;
    assert.equal(inv.status, 'invalidated');
    assert.equal(searchPage(store, config, pk, 'decision', 'LRU', 5).result_count, 0);
    assert.throws(() => editItem(store, config, pk, b.id, { title: '复活' }, 'agent'), (e: any) => e.code === 'invalidated');
    assert.equal(listPageCatalog(store, config, pk)[0].count, 1);

    // provenance: revision trail records create/agent_edit/human_edit
    const revs = store.listRevisions(a.id);
    assert.deepEqual(revs.map((x) => x.action), ['create', 'agent_edit', 'human_edit']);
    assert.equal(store.latestSource(a.id).source, 'human');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store: schema v1 databases are migrated aside and v2 tables are created', () => {
  const root = tmpProject();
  const dbFile = path.join(root, 'memory.db');
  const old = new DatabaseSync(dbFile);
  old.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES('schema_version','1');
    CREATE TABLE items(id TEXT PRIMARY KEY, project_key TEXT, category TEXT, title TEXT, content TEXT, triggers TEXT);`);
  old.close();

  const store = new Store(dbFile);
  try {
    assert.equal(store.getMeta('schema_version'), '2');
    const item = store.createItem({ project_key: 'pk', page: 'nav', title: 't', fields: { area: 'a' }, source: 'test' });
    assert.equal(item.page, 'nav');
    assert.deepEqual(item.fields, { area: 'a' });
    const tables = store.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);
    assert.ok(names.includes('legacy_v1_items'), 'old table preserved under legacy name');
    assert.ok(!names.includes('pushes') && !names.includes('md_files'), 'markdown/projection tables are gone');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
