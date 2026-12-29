import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { rawRequest } from '../src/daemon/client';
import { DaemonServer } from '../src/daemon/server';
import { applyOps } from '../src/deposit/stage2';
import { MockRunner } from '../src/llm/mock-runner';
import { loadMemoryConfig } from '../src/memory-config';
import { cleanupIpcPath } from '../src/platform';
import { resolveProject } from '../src/project-resolver';
import { addItem, editItem, RecallError, searchPage } from '../src/recall';
import { Store } from '../src/store/store';
import { ItemRecord } from '../src/types';
import { cleanupSandbox, makeSandbox } from './helpers';

async function startInProcessDaemon(sb: ReturnType<typeof makeSandbox>) {
  const cfg = getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    socketPath: sb.socketPath,
    debounceMs: 20,
    idleTimeoutMs: 60_000,
    dreamAuto: false,
  });
  const store = new Store(cfg.dbPath);
  const server = new DaemonServer(cfg, store, new MockRunner());
  (server as any).shutdown = async () => {
    if ((server as any).shuttingDown) return;
    (server as any).shuttingDown = true;
    if ((server as any).idleTimer) clearTimeout((server as any).idleTimer);
    try {
      (server as any).server?.close();
    } catch {
      /* ignore */
    }
    cleanupIpcPath(cfg.socketPath);
    try {
      store.close();
    } catch {
      /* ignore */
    }
  };
  const ok = await server.listen();
  assert.equal(ok, true, 'in-process daemon should bind socket');
  await server.startBackgroundWork();
  return {
    cfg,
    store,
    close: async () => {
      await (server as any).shutdown();
    },
  };
}

function writeConfig(root: string): void {
  const file = path.join(root, '.smemory', 'config.yaml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      'version: 1',
      'limits:',
      '  title_max: 12',
      '  field_max: 20',
      'pages:',
      '  decision:',
      '    title: 决策',
      '    description: 为什么这么定',
      '    fields:',
      '      choice: 选了什么',
      '      why: 取舍',
      '  note:',
      '    title: 备忘',
      '    description: 杂项',
      '    fields:',
      '      text: 文本',
      '',
    ].join('\n'),
  );
}

test('memory_add: validates page/title/fields against the page, enforces limits and conflicts without overwriting or resurrecting', () => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sm-memory-add-'));
  writeConfig(root);
  const loaded = loadMemoryConfig(root);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const config = loaded.config;
  const store = new Store(path.join(root, '.smemory', 'memory.db'));
  try {
    const pk = resolveProject({ cwd: root }).project_key;
    const added = addItem(store, config, pk, {
      page: 'decision',
      title: '  导出改流式  ',
      fields: { choice: ' 分块流式写入 ', why: '避免大文件 OOM' },
      reason: '用户明确要求记住',
    });
    assert.equal(added.protection, 1);
    assert.equal(added.status, 'active');
    assert.equal(added.version, 1);
    assert.equal(added.title, '导出改流式');
    assert.equal(added.fields.choice, '分块流式写入');
    assert.equal(added.fields.why, '避免大文件 OOM');

    const revisions = store.listRevisions(added.id);
    assert.equal(revisions.length, 1);
    assert.equal(revisions[0].action, 'create');
    assert.equal(revisions[0].source, 'agent');
    assert.equal(revisions[0].session_id, null);
    assert.equal(revisions[0].reason, '用户明确要求记住');
    assert.equal(store.latestSource(added.id).source, 'agent');
    assert.equal(store.summaryMetrics().mutations, 1, 'add records a mutation metric');

    // Limits reuse config limits (title/field truncation, trim).
    const limited = addItem(store, config, pk, {
      page: 'decision',
      title: 'long-title-abcdefghij',
      fields: { choice: '0123456789ABCDEFGHIJKLMNO' },
    });
    assert.equal(limited.title, 'long-title-a');
    assert.equal(limited.fields.choice, '0123456789ABCDEFGHIJ');
    assert.equal(limited.protection, 1);

    // Unknown page / unknown field / bad field / empty inputs are rejected.
    assert.throws(
      () => addItem(store, config, pk, { page: 'nope', title: 't', fields: { choice: 'x' } }),
      (e: any) => e instanceof RecallError && e.code === 'unknown_page',
    );
    assert.throws(
      () => addItem(store, config, pk, { page: 'decision', title: 't', fields: { bogus: 'x' } }),
      (e: any) => e instanceof RecallError && e.code === 'unknown_field' && /choice/.test(e.message),
    );
    assert.throws(
      () => addItem(store, config, pk, { page: 'decision', title: 't', fields: { choice: 123 as any } }),
      (e: any) => e instanceof RecallError && e.code === 'bad_field',
    );
    assert.throws(
      () => addItem(store, config, pk, { page: 'decision', title: '   ', fields: { choice: 'x' } }),
      (e: any) => e instanceof RecallError && e.code === 'empty_title',
    );
    assert.throws(
      () => addItem(store, config, pk, { page: 'decision', title: '新标题', fields: {} }),
      (e: any) => e instanceof RecallError && e.code === 'empty_fields',
    );

    // Duplicate request on the same page (normalized same title) returns conflict with the existing id.
    const beforeDupCount = store.listItems(pk, { page: 'decision', includeInvalidated: true }).length;
    assert.throws(
      () => addItem(store, config, pk, { page: 'decision', title: '导出 改流式！', fields: { choice: '重复' } }),
      (e: any) => e instanceof RecallError && e.code === 'conflict' && String(e.message).includes(added.id),
    );
    assert.equal(store.listItems(pk, { page: 'decision', includeInvalidated: true }).length, beforeDupCount);

    // Same title on a different page is allowed (conflict is per page).
    const otherPage = addItem(store, config, pk, {
      page: 'note',
      title: '导出改流式',
      fields: { text: '备忘' },
    });
    assert.equal(otherPage.page, 'note');
    assert.equal(otherPage.protection, 1);

    // Invalidated same-title item: conflict with its id, no resurrection.
    const old = store.createItem({
      project_key: pk,
      page: 'decision',
      title: '旧约定',
      fields: { choice: '旧值' },
      source: 'test',
    });
    store.updateItem(old.id, { status: 'invalidated', source: 'test', action: 'invalidate', reason: '过期' });
    assert.throws(
      () => addItem(store, config, pk, { page: 'decision', title: '旧约定', fields: { choice: '新值' } }),
      (e: any) => e instanceof RecallError && e.code === 'conflict' && String(e.message).includes(old.id),
    );
    const oldAfter = store.getItem(old.id)!;
    assert.equal(oldAfter.status, 'invalidated');
    assert.equal(oldAfter.fields.choice, '旧值');
    assert.equal(store.listItems(pk, { page: 'decision', includeInvalidated: false }).some((it) => it.title === '旧约定'), false);

    // Human-protected same-title item: conflict with its id and protection never downgrades to 1.
    const human = store.createItem({
      project_key: pk,
      page: 'decision',
      title: '人工锁定约定',
      fields: { choice: '人工值' },
      protection: 2,
      source: 'human',
    });
    assert.throws(
      () => addItem(store, config, pk, { page: 'decision', title: '人工锁定约定', fields: { choice: '自动值' } }),
      (e: any) => e instanceof RecallError && e.code === 'conflict' && String(e.message).includes(human.id),
    );
    const humanAfter = store.getItem(human.id)!;
    assert.equal(humanAfter.protection, 2);
    assert.equal(humanAfter.fields.choice, '人工值');

    // Different project keys (different project directories) stay isolated.
    const otherProject = addItem(store, config, 'p_other', {
      page: 'decision',
      title: '导出改流式',
      fields: { choice: '其他项目' },
    });
    assert.equal(otherProject.project_key, 'p_other');
    assert.equal(searchPage(store, config, pk, 'decision', '导出改流式').items.some((it) => it.id === otherProject.id), false);
    assert.equal(searchPage(store, config, 'p_other', 'decision', '导出改流式').items[0].id, otherProject.id);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('memory_add: added item is immediately searchable from another host and survives automatic create/update/invalidate; explicit correction still works', async () => {
  const sb = makeSandbox('memory-add-guard');
  const d = await startInProcessDaemon(sb);
  const loaded = loadMemoryConfig(d.cfg.projectRoot);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const page = loaded.config.pages.find((p) => p.id === 'convention')!;
  let otherStore: Store | null = null;
  try {
    const added = await rawRequest<{ item: ItemRecord; protection: number }>(
      d.cfg.socketPath,
      'memory_add',
      {
        page: 'convention',
        title: '测试命令约定',
        fields: { rule: '用 pnpm 跑测试', scope: '全项目', why: '用户明确要求' },
        reason: '用户要求记住',
        cwd: sb.projectDir,
      },
      5_000,
    );
    assert.equal(added.protection, 1);
    assert.equal(added.item.protection, 1);
    assert.equal(added.item.version, 1);
    const pk = added.item.project_key;

    const opts = {
      source: 'deposit',
      sessionKeys: ['["codex","/repo"]::sess-auto'],
      reason: '自动沉淀',
      field_max: loaded.config.limits.field_max,
    };
    // Automatic same-title create: blocked, no merge.
    const createStats = applyOps(
      d.store,
      pk,
      page,
      [{ op: 'create', title: added.item.title, fields: { rule: '自动覆盖', scope: 'x', why: 'y' } }],
      opts,
    );
    assert.deepEqual(createStats.guards, [`blocked_protected:${added.item.id}`]);
    assert.equal(createStats.created, 0);
    assert.equal(createStats.updated, 0);
    assert.equal(createStats.skipped, 1);

    // Automatic update: blocked.
    const updateStats = applyOps(
      d.store,
      pk,
      page,
      [{ op: 'update', item_id: added.item.id, fields: { rule: '自动更新' } }],
      opts,
    );
    assert.deepEqual(updateStats.guards, [`blocked_protected:${added.item.id}`]);
    assert.equal(updateStats.updated, 0);

    // Automatic invalidate: blocked.
    const invalidateStats = applyOps(
      d.store,
      pk,
      page,
      [{ op: 'invalidate', item_id: added.item.id, reason: '自动作废' }],
      opts,
    );
    assert.deepEqual(invalidateStats.guards, [`blocked_protected:${added.item.id}`]);
    assert.equal(invalidateStats.invalidated, 0);

    const afterDeposit = d.store.getItem(added.item.id)!;
    assert.equal(afterDeposit.status, 'active');
    assert.equal(afterDeposit.fields.rule, '用 pnpm 跑测试');
    assert.equal(afterDeposit.protection, 1);

    // Another host (separate Store connection on the same project DB) can query it immediately.
    otherStore = new Store(d.cfg.dbPath);
    const found = searchPage(otherStore, loaded.config, pk, 'convention', 'pnpm');
    assert.equal(added.protection, 1);
    assert.equal(afterDeposit.version, added.item.version);
    assert.equal(found.items[0].id, added.item.id);

    // Explicit correction via memory_edit still works and stays protected.
    const corrected = editItem(
      d.store,
      loaded.config,
      pk,
      added.item.id,
      { fields: { rule: '用 pnpm 跑测试（已确认）' }, reason: '用户复核' },
      'agent',
    );
    assert.equal(corrected.version, added.item.version + 1);
    assert.equal(corrected.protection, 1);
    assert.equal(d.store.listRevisions(added.item.id).at(-1)!.action, 'agent_edit');

    // Subsequent automatic deposit still cannot overwrite the corrected version.
    const afterEditStats = applyOps(
      d.store,
      pk,
      page,
      [{ op: 'update', item_id: added.item.id, fields: { rule: '再次自动覆盖' } }],
      opts,
    );
    assert.deepEqual(afterEditStats.guards, [`blocked_protected:${added.item.id}`]);
    assert.equal(d.store.getItem(added.item.id)!.fields.rule, '用 pnpm 跑测试（已确认）');
    assert.equal(d.store.getItem(added.item.id)!.version, corrected.version);

    // Human edit raises protection to 2 and later agent edits / repeated adds never lower it.
    const humanEdited = editItem(
      d.store,
      loaded.config,
      pk,
      added.item.id,
      { fields: { rule: '人工确认的测试约定' } },
      'human',
    );
    assert.equal(humanEdited.protection, 2);
    assert.throws(
      () => addItem(d.store, loaded.config, pk, { page: 'convention', title: added.item.title, fields: { rule: '重复' } }),
      (e: any) => e instanceof RecallError && e.code === 'conflict' && String(e.message).includes(added.item.id),
    );
    assert.equal(d.store.getItem(added.item.id)!.protection, 2);
    const agentAfterHuman = editItem(d.store, loaded.config, pk, added.item.id, { title: '人工锁定后的标题' }, 'agent');
    assert.equal(agentAfterHuman.protection, 2, 'human protection never downgrades');
  } finally {
    otherStore?.close();
    await d.close();
    cleanupSandbox(sb);
  }
});

test('memory_add daemon workspace isolation: cwd selects project, source is fixed to agent, duplicates return conflict with id', async () => {
  const sb = makeSandbox('memory-add-cwd');
  const projectB = path.join(sb.root, 'repo-b');
  fs.mkdirSync(projectB, { recursive: true });
  const d = await startInProcessDaemon(sb);
  try {
    const added = await rawRequest<{ item: ItemRecord; protection: number }>(
      d.cfg.socketPath,
      'memory_add',
      {
        page: 'convention',
        title: '隔离测试约定',
        fields: { rule: '目录隔离', scope: '当前目录', why: '测试' },
        reason: 'add',
        actor: 'human',
        source: 'human',
        cwd: sb.projectDir,
      },
      5_000,
    );
    assert.equal(added.protection, 1);
    assert.equal(added.item.protection, 1);
    const shown = await rawRequest<any>(d.cfg.socketPath, 'show_item', { item_id: added.item.id }, 5_000);
    assert.equal(shown.latest_source.source, 'agent');
    assert.equal(shown.latest_source.action, 'create');
    assert.equal(shown.item.protection, 1);

    // Duplicate request returns conflict and the existing item id, without creating another item.
    await assert.rejects(
      () =>
        rawRequest(d.cfg.socketPath, 'memory_add', {
          page: 'convention',
          title: '隔离测试约定',
          fields: { rule: '重复' },
          cwd: sb.projectDir,
        }, 5_000),
      (e: any) => e.code === 'conflict' && String(e.message).includes(added.item.id),
    );
    await assert.rejects(
      () =>
        rawRequest(d.cfg.socketPath, 'memory_add', {
          page: 'nope',
          title: '未知页',
          fields: { rule: 'x' },
          cwd: sb.projectDir,
        }, 5_000),
      (e: any) => e.code === 'unknown_page',
    );
    await assert.rejects(
      () =>
        rawRequest(d.cfg.socketPath, 'memory_add', {
          page: 'convention',
          title: '未知字段',
          fields: { bogus: 'x' },
          cwd: sb.projectDir,
        }, 5_000),
      (e: any) => e.code === 'unknown_field',
    );

    // Same page/title in a different directory is a separate project — no cross-directory conflict or visibility.
    const other = await rawRequest<{ item: ItemRecord; protection: number }>(
      d.cfg.socketPath,
      'memory_add',
      {
        page: 'convention',
        title: '隔离测试约定',
        fields: { rule: '目录隔离 B', scope: '当前目录', why: '测试' },
        cwd: projectB,
      },
      5_000,
    );
    assert.equal(other.protection, 1);
    assert.notEqual(other.item.project_key, added.item.project_key);
    assert.notEqual(other.item.id, added.item.id);

    const foundA = await rawRequest<any>(
      d.cfg.socketPath,
      'memory_search',
      { page: 'convention', query: '隔离测试约定', cwd: sb.projectDir },
      5_000,
    );
    const foundB = await rawRequest<any>(
      d.cfg.socketPath,
      'memory_search',
      { page: 'convention', query: '隔离测试约定', cwd: projectB },
      5_000,
    );
    assert.deepEqual(foundA.items.map((i: any) => i.id), [added.item.id]);
    assert.deepEqual(foundB.items.map((i: any) => i.id), [other.item.id]);
  } finally {
    await d.close();
    cleanupSandbox(sb);
  }
});
