import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { getConfig } from '../src/config';
import { applyDreamGuards } from '../src/dream/guard';
import { runDream } from '../src/dream/engine';
import { sortItemsForDream } from '../src/dream/prompts';
import { MockRunner } from '../src/llm/mock-runner';
import { LLMRequest, LLMResult, LLMRunner } from '../src/llm/runner';
import { dreamLimits, normalizeMemoryConfig, defaultMemoryConfig } from '../src/memory-config';
import { resolveProject } from '../src/project-resolver';
import { Store } from '../src/store/store';
import { ItemRecord } from '../src/types';
import { cleanupSandbox, makeSandbox, runCliJson, stopDaemon } from './helpers';

function makeStaticRunner(output: { memory_md: string; cited_item_ids?: string[]; summary?: string }): LLMRunner & { calls: LLMRequest[] } {
  const calls: LLMRequest[] = [];
  return {
    name: 'static-test',
    calls,
    async run(req: LLMRequest): Promise<LLMResult> {
      calls.push(req);
      const json = {
        memory_md: output.memory_md,
        cited_item_ids: output.cited_item_ids ?? [],
        summary: output.summary ?? 'static summary',
      };
      return {
        json,
        raw: JSON.stringify(json),
        usage: { input_tokens: 120, output_tokens: 45 },
        model: 'static-v1',
        duration_ms: 5,
        channel: 'static-test',
      };
    },
  };
}

test('dream config: defaults and normalization clamps', () => {
  const base = defaultMemoryConfig();
  assert.deepEqual(dreamLimits(base), { max_lines: 120, max_chars: 6000 });

  const low = normalizeMemoryConfig({ pages: base.pages, dream: { max_lines: 5, max_chars: 100 } });
  assert.deepEqual(low?.dream, { max_lines: 30, max_chars: 1000 });

  const high = normalizeMemoryConfig({ pages: base.pages, dream: { max_lines: 999, max_chars: 99999 } });
  assert.deepEqual(high?.dream, { max_lines: 300, max_chars: 20000 });

  const omitted = normalizeMemoryConfig({ pages: base.pages });
  assert.equal(omitted?.dream, undefined);
  assert.deepEqual(dreamLimits(omitted), { max_lines: 120, max_chars: 6000 });
});

test('runDream: writes MEMORY.md, updates meta, records metric and job, cites active IDs', async () => {
  const sb = makeSandbox('dream-write');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  try {
    const conv = store.createItem({
      project_key: project.project_key,
      page: 'convention',
      title: '禁止直接修改数据库 schema',
      fields: { rule: '保持 SCHEMA_VERSION = 2，禁止新增迁移', scope: 'src/store' },
      protection: 2,
      source: 'human',
    });
    const nav = store.createItem({
      project_key: project.project_key,
      page: 'nav',
      title: '导航 · daemon',
      fields: { area: 'src/daemon', what: '单项目守护进程', entry: 'src/daemon/server.ts' },
      protection: 0,
      source: 'bootstrap',
    });
    store.markItemUsed(nav.id);
    store.markItemUsed(nav.id);

    const sorted = sortItemsForDream([nav, conv]);
    assert.equal(sorted[0].id, conv.id, 'protection=2 sorts ahead of protection=0');

    const res = await runDream({ cfg, store, runner: new MockRunner(), project });
    assert.equal(res.skipped, false);
    assert.equal(res.dry_run, false);
    assert.equal(res.written, true);
    assert.equal(res.memory_md_path, cfg.memoryMdPath);
    assert.ok(fs.existsSync(cfg.memoryMdPath));
    assert.ok(res.memory_md.includes(conv.id));
    assert.ok(res.memory_md.includes(nav.id));
    assert.ok(res.cited_item_ids.includes(conv.id));
    assert.equal(res.input_counts.active, 2);
    assert.equal(res.input_counts.protected_human, 1);
    assert.equal(res.guard.missing_protected_ids.length, 0);
    assert.equal(res.guard.appended_protected_fallback, false);

    // Meta updated
    assert.ok(store.getMeta('dream_last_run_at'));
    assert.equal(store.getMeta('dream_last_revision_id'), String(store.latestRevisionId(project.project_key)));
    assert.equal(store.getMeta('dream_last_pinned_hash'), '');
    assert.ok(store.getMeta('dream_last_summary'));

    // Metric and job recorded
    const metrics = store.summaryMetrics();
    assert.equal(metrics.by_kind.dream?.count, 1);
    const jobs = store.listRecentJobs(project.project_key, 5);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].kind, 'dream');
    assert.equal(jobs[0].status, 'done');
    const payload = JSON.parse(jobs[0].payload);
    assert.equal(payload.result.line_count, res.guard.line_count);
    assert.equal(payload.result.char_count, res.guard.char_count);
  } finally {
    store.close();
    cleanupSandbox(sb);
  }
});

test('runDream: dryRun previews without writing MEMORY.md or mutating meta/jobs', async () => {
  const sb = makeSandbox('dream-dryrun');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  try {
    const it = store.createItem({
      project_key: project.project_key,
      page: 'convention',
      title: '零运行时依赖',
      fields: { rule: '仅使用 Node.js 内置模块' },
      source: 'bootstrap',
    });

    const res = await runDream({ cfg, store, runner: new MockRunner(), project, dryRun: true });
    assert.equal(res.dry_run, true);
    assert.equal(res.skipped, false);
    assert.equal(res.written, false);
    assert.ok(res.memory_md.includes(it.id));
    assert.equal(fs.existsSync(cfg.memoryMdPath), false, 'MEMORY.md must not be written on dryRun');
    assert.equal(store.getMeta('dream_last_run_at'), null);
    assert.equal(store.getMeta('dream_last_revision_id'), null);
    assert.equal(store.listRecentJobs(project.project_key, 5).length, 0);
  } finally {
    store.close();
    cleanupSandbox(sb);
  }
});

test('runDream: skips no_items and up_to_date; force overrides up_to_date', async () => {
  const sb = makeSandbox('dream-skip');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  try {
    const runner = makeStaticRunner({ memory_md: '# Radar\n\n- ok' });
    // Empty project without PINNED.md
    const emptyRes = await runDream({ cfg, store, runner, project, force: true });
    assert.equal(emptyRes.skipped, true);
    assert.equal(emptyRes.skip_reason, 'no_items');
    assert.equal(runner.calls.length, 0);

    // Add item → first run writes
    const it = store.createItem({
      project_key: project.project_key,
      page: 'recent',
      title: '完成 Dream Phase 1',
      fields: { event: '实现 MEMORY.md 整合' },
      source: 'bootstrap',
    });
    const r1 = await runDream({ cfg, store, runner, project });
    assert.equal(r1.skipped, false);
    assert.equal(r1.written, true);
    assert.equal(runner.calls.length, 1);

    // Second run without changes → up_to_date skip
    const r2 = await runDream({ cfg, store, runner, project });
    assert.equal(r2.skipped, true);
    assert.equal(r2.skip_reason, 'up_to_date');
    assert.equal(r2.written, false);
    assert.equal(runner.calls.length, 1);
    assert.equal(r2.memory_md, r1.memory_md);

    // Force overrides up_to_date
    const r3 = await runDream({ cfg, store, runner, project, force: true });
    assert.equal(r3.skipped, false);
    assert.equal(r3.written, true);
    assert.equal(runner.calls.length, 2);

    // Updating item bumps revision → re-runs automatically
    store.updateItem(it.id, { fields: { event: '更新状态为待评审' }, source: 'human', action: 'human_edit', protection: 2 });
    const r4 = await runDream({ cfg, store, runner, project });
    assert.equal(r4.skipped, false);
    assert.equal(r4.written, true);
    assert.equal(runner.calls.length, 3);
  } finally {
    store.close();
    cleanupSandbox(sb);
  }
});

test('runDream: PINNED.md included, hash change invalidates up_to_date, deleteProjectData clears dream meta', async () => {
  const sb = makeSandbox('dream-pinned');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  try {
    fs.mkdirSync(cfg.projectDir, { recursive: true });
    fs.writeFileSync(cfg.pinnedMdPath, '# 永久红线\n- 所有 PR 必须通过 npm.cmd test\n', 'utf8');

    const r1 = await runDream({ cfg, store, runner: new MockRunner(), project });
    assert.equal(r1.skipped, false);
    assert.equal(r1.written, true);
    assert.equal(r1.input_counts.has_pinned, true);
    assert.match(r1.memory_md, /所有 PR 必须通过 npm\.cmd test/);

    // Same PINNED.md → skipped
    const r2 = await runDream({ cfg, store, runner: new MockRunner(), project });
    assert.equal(r2.skipped, true);
    assert.equal(r2.skip_reason, 'up_to_date');

    // Modify PINNED.md → hash changes → regenerates
    fs.writeFileSync(cfg.pinnedMdPath, '# 永久红线\n- 严禁修改 package.json 版本号\n', 'utf8');
    const r3 = await runDream({ cfg, store, runner: new MockRunner(), project });
    assert.equal(r3.skipped, false);
    assert.equal(r3.written, true);
    assert.match(r3.memory_md, /严禁修改 package\.json 版本号/);

    // deleteProjectData clears dream_* meta keys
    store.deleteProjectData(project.project_key);
    assert.equal(store.getMeta('dream_last_run_at'), null);
    assert.equal(store.getMeta('dream_last_revision_id'), null);
    assert.equal(store.getMeta('dream_last_pinned_hash'), null);
    assert.equal(store.getMeta('dream_last_summary'), null);
  } finally {
    store.close();
    cleanupSandbox(sb);
  }
});

test('applyDreamGuards: appends missing protection=2 items deterministically', () => {
  const locked: ItemRecord = {
    id: 'itm_aaaa1111',
    project_key: 'p_test',
    page: 'convention',
    title: '禁止物理删除缓存键',
    fields: { rule: '必须通过 version 软删除', scope: 'src/cache' },
    status: 'active',
    protection: 2,
    version: 2,
    use_count: 3,
    last_used_at: null,
    created_at: 1000,
    updated_at: 2000,
    invalidated_at: null,
    invalidated_reason: null,
  };
  const covered: ItemRecord = {
    ...locked,
    id: 'itm_bbbb2222',
    title: 'Windows 使用 Named Pipe',
    fields: { rule: 'IPC 路径必须是 pipe' },
  };

  const out = applyDreamGuards('# MEMORY\n\n- Windows 使用 Named Pipe 通信\n', {
    protectedHumanItems: [locked, covered],
    invalidatedItems: [],
    maxLines: 120,
    maxChars: 6000,
  });

  assert.deepEqual(out.report.missing_protected_ids, ['itm_aaaa1111']);
  assert.equal(out.report.appended_protected_fallback, true);
  assert.ok(out.markdown.includes('## 人工锁定红线（系统护栏兜底）'));
  assert.ok(out.markdown.includes('[itm_aaaa1111] 禁止物理删除缓存键：必须通过 version 软删除；src/cache'));
  assert.ok(out.report.warnings.length >= 1);
});

test('applyDreamGuards: detects resurrected invalidated IDs/titles and strips direct ID lines', () => {
  const invById: ItemRecord = {
    id: 'itm_dead0001',
    project_key: 'p_test',
    page: 'pitfall',
    title: '旧的失效导出方案',
    fields: { symptom: '已作废' },
    status: 'invalidated',
    protection: 0,
    version: 2,
    use_count: 0,
    last_used_at: null,
    created_at: 1000,
    updated_at: 2000,
    invalidated_at: 2000,
    invalidated_reason: '已重构',
  };
  const invByTitle: ItemRecord = {
    ...invById,
    id: 'itm_dead0002',
    title: '直接修改全局配置表',
  };

  const raw = [
    '# MEMORY',
    '- [itm_dead0001] 使用旧的导出方式',
    '- 注意不要直接修改全局配置表',
    '- [itm_good0001] 保留的正常条目',
  ].join('\r\n');

  const out = applyDreamGuards(raw, {
    protectedHumanItems: [],
    invalidatedItems: [invById, invByTitle],
    maxLines: 120,
    maxChars: 6000,
  });

  assert.deepEqual(out.report.resurrected_invalidated_ids.sort(), ['itm_dead0001', 'itm_dead0002']);
  assert.equal(out.markdown.includes('itm_dead0001'), false, 'direct invalidated ID line should be removed');
  assert.equal(out.markdown.includes('\r'), false, 'CRLF normalized to LF');
  assert.ok(out.markdown.includes('itm_good0001'));
  assert.ok(out.report.warnings.length >= 2);
});

test('applyDreamGuards: enforces hard max_lines and max_chars while preserving protected fallback', () => {
  const locked: ItemRecord = {
    id: 'itm_lock9999',
    project_key: 'p_test',
    page: 'convention',
    title: '关键红线不可丢失',
    fields: { rule: '必须保留' },
    status: 'active',
    protection: 2,
    version: 1,
    use_count: 0,
    last_used_at: null,
    created_at: 1000,
    updated_at: 1000,
    invalidated_at: null,
    invalidated_reason: null,
  };

  const longLines = Array.from({ length: 60 }, (_, i) => `- 第 ${i + 1} 行：${'内容'.repeat(20)}`).join('\n');
  const out = applyDreamGuards(longLines, {
    protectedHumanItems: [locked],
    invalidatedItems: [],
    maxLines: 15,
    maxChars: 350,
  });

  assert.equal(out.report.truncated_lines, true);
  assert.equal(out.report.truncated_chars, true);
  assert.ok(out.report.line_count <= 15, `line_count=${out.report.line_count}`);
  assert.ok(out.report.char_count <= 350, `char_count=${out.report.char_count}`);
  assert.ok(out.markdown.includes('itm_lock9999'), 'protected fallback should survive budget truncation');
});

test('clear_project via CLI/Daemon unlinks MEMORY.md while preserving PINNED.md', async () => {
  const sb = makeSandbox('dream-clear');
  try {
    const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
    fs.mkdirSync(cfg.projectDir, { recursive: true });
    fs.writeFileSync(cfg.pinnedMdPath, '# Keep me\n- human-authored rule\n', 'utf8');

    const dreamRes = runCliJson(sb, ['dream']);
    assert.equal(dreamRes.written, true);
    assert.equal(fs.existsSync(cfg.memoryMdPath), true);
    assert.equal(fs.existsSync(cfg.pinnedMdPath), true);

    runCliJson(sb, ['clear', '--yes']);
    assert.equal(fs.existsSync(cfg.memoryMdPath), false, 'MEMORY.md must be deleted on clear_project');
    assert.equal(fs.existsSync(cfg.pinnedMdPath), true, 'PINNED.md must NEVER be deleted on clear_project');
    assert.match(fs.readFileSync(cfg.pinnedMdPath, 'utf8'), /human-authored rule/);

    const status = runCliJson(sb, ['status']);
    assert.equal(status.dream.memory_md_exists, false);
    assert.equal(status.dream.pinned_md_exists, true);
    assert.equal(status.dream.last_run_at, null);
    assert.equal(status.dream.last_revision_id, null);
  } finally {
    await stopDaemon(sb);
    cleanupSandbox(sb);
  }
});
