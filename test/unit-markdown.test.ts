import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import {
  markdownPath,
  parseMarkdownBlocks,
  syncAllMarkdown,
  writeAllMarkdown,
} from '../src/markdown';
import { Store } from '../src/store/store';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-md-'));
  const cfg = getConfig({
    home: dir,
    projectsDir: path.join(dir, 'projects'),
    dbPath: path.join(dir, 'memory.db'),
  });
  const store = new Store(cfg.dbPath);
  store.upsertProject({ project_key: 'p_test', codex_project_id: 'proj', name: 'demo', roots: ['/repo/demo'] });
  return { dir, cfg, store };
}

test('markdown: render → parse roundtrip and unchanged sync is a no-op', () => {
  const { dir, cfg, store } = setup();
  const nav = store.createItem({
    project_key: 'p_test',
    category: 'nav',
    title: '代码导航 · src/order',
    content: '订单导出入口在 src/order/export.ts',
    triggers: { paths: ['src/order/'], commands: ['npm test'], keywords: ['订单导出'] },
    source: 'bootstrap',
    session_id: 's1',
  });
  const conv = store.createItem({
    project_key: 'p_test',
    category: 'convention',
    title: '约定 · 禁止直连外部 API',
    content: '仓储层必须通过 client 封装调用外部 API',
    triggers: { keywords: ['外部 API'] },
    source: 'bootstrap',
    session_id: 's1',
  });
  writeAllMarkdown(store, cfg, 'p_test');
  for (const cat of ['nav', 'convention', 'pitfall', 'recent'] as const) {
    assert.ok(fs.existsSync(markdownPath(cfg, 'p_test', cat)), `missing ${cat} markdown`);
  }
  const raw = fs.readFileSync(markdownPath(cfg, 'p_test', 'nav'), 'utf8');
  const blocks = parseMarkdownBlocks(raw);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].id, nav.id);
  assert.equal(blocks[0].title, nav.title);
  assert.equal(blocks[0].content, nav.content);
  assert.equal(blocks[0].status, 'active');

  const sync = syncAllMarkdown(store, cfg, 'p_test');
  assert.equal(sync.human_edits, 0);
  assert.equal(sync.human_created, 0);
  assert.equal(sync.human_deleted, 0);
  assert.equal(store.listRevisions(nav.id).length, 1, 'no-op sync must not add revisions');

  // all categories still intact
  const convBlocks = parseMarkdownBlocks(fs.readFileSync(markdownPath(cfg, 'p_test', 'convention'), 'utf8'));
  assert.equal(convBlocks[0].id, conv.id);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('markdown: human edits are back-filled, locked with protection=2, and canonicalized', () => {
  const { dir, cfg, store } = setup();
  const nav = store.createItem({
    project_key: 'p_test',
    category: 'nav',
    title: '代码导航 · config/loader.ts',
    content: '配置加载入口',
    triggers: { paths: ['config/loader.ts'] },
    source: 'bootstrap',
    session_id: 's1',
  });
  writeAllMarkdown(store, cfg, 'p_test');
  const file = markdownPath(cfg, 'p_test', 'nav');
  let raw = fs.readFileSync(file, 'utf8');
  raw = raw.replace('## 代码导航 · config/loader.ts', '## 代码导航 · config/loader.ts（手改）');
  raw = raw.replace('配置加载入口', '配置加载入口（人工补充：已迁移到 config/loader.ts）');
  fs.writeFileSync(file, raw);

  const sync = syncAllMarkdown(store, cfg, 'p_test');
  assert.equal(sync.human_edits, 1);
  const updated = store.getItem(nav.id)!;
  assert.equal(updated.title, '代码导航 · config/loader.ts（手改）');
  assert.match(updated.content, /人工补充/);
  assert.equal(updated.protection, 2);
  assert.equal(updated.version, 2);
  const revisions = store.listRevisions(nav.id);
  assert.equal(revisions.length, 2);
  assert.equal(revisions[1].action, 'human_edit');
  assert.equal(revisions[1].source, 'human_markdown');

  // canonical file is rewritten with protection=2 meta baked in
  const rewritten = fs.readFileSync(file, 'utf8');
  const blocks = parseMarkdownBlocks(rewritten);
  assert.equal(blocks[0].protection, 2);
  assert.match(rewritten, /人工补充/);

  // second sync is a no-op (hash stored after rewrite)
  const sync2 = syncAllMarkdown(store, cfg, 'p_test');
  assert.equal(sync2.human_edits, 0);
  assert.equal(store.listRevisions(nav.id).length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('markdown: deleting a block invalidates and adding a block creates a protected item', () => {
  const { dir, cfg, store } = setup();
  const nav = store.createItem({
    project_key: 'p_test',
    category: 'nav',
    title: '入口 A',
    content: '内容 A',
    source: 'bootstrap',
  });
  const nav2 = store.createItem({
    project_key: 'p_test',
    category: 'nav',
    title: '入口 B',
    content: '内容 B',
    source: 'bootstrap',
  });
  // create an unrelated category file so its md_files record exists too
  writeAllMarkdown(store, cfg, 'p_test');
  const file = markdownPath(cfg, 'p_test', 'nav');
  let raw = fs.readFileSync(file, 'utf8');
  // remove item B block
  const re = new RegExp(`<!-- sm:item \\{[^\\n]*"id":"${nav2.id}"[^\\n]*\\} -->[\\s\\S]*?<!-- /sm:item -->`);
  assert.ok(re.test(raw));
  raw = raw.replace(re, '');
  // append a brand new human block
  raw +=
    '\n<!-- sm:item {"id":"itm_manual001","protection":2,"status":"active"} -->\n## 人工新增入口\n人工添加的说明\n---\n<!-- /sm:item -->\n';
  fs.writeFileSync(file, raw);

  const sync = syncAllMarkdown(store, cfg, 'p_test');
  assert.equal(sync.human_deleted, 1);
  assert.equal(sync.human_created, 1);
  const a = store.getItem(nav.id)!;
  assert.equal(a.status, 'active');
  const b = store.getItem(nav2.id)!;
  assert.equal(b.status, 'invalidated');
  assert.equal(b.protection, 2);
  assert.equal(b.invalidated_reason, 'deleted in markdown');
  const added = store.getItem('itm_manual001')!;
  assert.equal(added.title, '人工新增入口');
  assert.equal(added.content, '人工添加的说明');
  assert.equal(added.protection, 2);
  assert.equal(added.status, 'active');

  // invalidated items are rendered into the "已作废" appendix and not returned by default list
  const rewritten = fs.readFileSync(file, 'utf8');
  assert.match(rewritten, /已作废/);
  assert.equal(store.listItems('p_test', { category: 'nav' }).length, 2);
  assert.equal(store.listItems('p_test', { category: 'nav', includeInvalidated: true }).length, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});