import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { DaemonServer } from '../src/daemon/server';
import { applyDreamGuards, applyWikiGuards, isValidWikiSlug } from '../src/dream/guard';
import { listWikiPages, runDream } from '../src/dream/engine';
import { sortItemsForDream } from '../src/dream/prompts';
import { MockRunner } from '../src/llm/mock-runner';
import { LLMRequest, LLMResult, LLMRunner } from '../src/llm/runner';
import { dreamLimits, resolveMemoryConfig, defaultMemoryConfig } from '../src/memory-config';
import { resolveProject } from '../src/project-resolver';
import { RECALL_INSTRUCTIONS } from '../src/recall-instructions';
import { Store } from '../src/store/store';
import { ItemRecord } from '../src/types';
import { cleanupSandbox, makeSandbox, runCliJson, stopDaemon, writeResolvedConfig } from './helpers';

function makeStaticRunner(output: {
  memory_md: string;
  wiki_ops?: Array<{ slug: string; action: 'upsert' | 'archive'; title: string; summary: string; content: string; cited_item_ids?: string[] }>;
  cited_item_ids?: string[];
  summary?: string;
}): LLMRunner & { calls: LLMRequest[] } {
  const calls: LLMRequest[] = [];
  return {
    name: 'static-test',
    calls,
    async run(req: LLMRequest): Promise<LLMResult> {
      calls.push(req);
      const json = {
        memory_md: output.memory_md,
        wiki_ops: output.wiki_ops ?? [],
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
  assert.deepEqual(dreamLimits(base), {
    enabled: true,
    min_changes: 5,
    max_lines: 120,
    max_chars: 6000,
    max_wiki_pages: 6,
    wiki_max_lines: 160,
    wiki_max_chars: 8000,
  });

  const low = resolveMemoryConfig({
    pages: {
      nav: { fields: { area: '模块' } },
    },
    dream: {
      enabled: false,
      min_changes: 0,
      max_lines: 5,
      max_chars: 100,
      max_wiki_pages: -2,
      wiki_max_lines: 2,
      wiki_max_chars: 50,
    },
  });
  assert.ok(low.config);
  assert.deepEqual(dreamLimits(low.config), {
    enabled: false,
    min_changes: 1,
    max_lines: 30,
    max_chars: 1000,
    max_wiki_pages: 0,
    wiki_max_lines: 30,
    wiki_max_chars: 1000,
  });
  assert.ok(low.issues.some((i) => i.level === 'warning' && i.path === 'dream.max_lines'));

  const high = resolveMemoryConfig({
    pages: { nav: { fields: { area: '模块' } } },
    dream: {
      enabled: true,
      min_changes: 999,
      max_lines: 999,
      max_chars: 99999,
      max_wiki_pages: 99,
      wiki_max_lines: 999,
      wiki_max_chars: 99999,
    },
  });
  assert.ok(high.config);
  assert.deepEqual(dreamLimits(high.config), {
    enabled: true,
    min_changes: 100,
    max_lines: 300,
    max_chars: 20000,
    max_wiki_pages: 20,
    wiki_max_lines: 400,
    wiki_max_chars: 30000,
  });

  const omitted = resolveMemoryConfig({ pages: { nav: { fields: { area: '模块' } } } });
  assert.ok(omitted.config);
  assert.deepEqual(dreamLimits(omitted.config), {
    enabled: true,
    min_changes: 5,
    max_lines: 120,
    max_chars: 6000,
    max_wiki_pages: 6,
    wiki_max_lines: 160,
    wiki_max_chars: 8000,
  });
  assert.equal(omitted.config.dream.l3.sections.length, 6);
  assert.equal(omitted.config.dream.l3.sections.filter((s) => s.kind === 'wiki_index').length, 1);
  assert.ok(omitted.config.dream.l2.guidance.length >= 5);

  assert.match(RECALL_INSTRUCTIONS, /\.smemory\/MEMORY\.md/);
  assert.match(RECALL_INSTRUCTIONS, /\.smemory\/wiki\/\*\.md/);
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

test('clear_project via CLI/Daemon unlinks MEMORY.md and wiki/*.md while preserving PINNED.md', async () => {
  const sb = makeSandbox('dream-clear');
  try {
    const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
    fs.mkdirSync(cfg.wikiDir, { recursive: true });
    fs.writeFileSync(cfg.pinnedMdPath, '# Keep me\n- human-authored rule\n', 'utf8');
    fs.writeFileSync(path.join(cfg.wikiDir, 'ipc-daemon.md'), '# IPC Daemon\n- pipe transport\n', 'utf8');

    const dreamRes = runCliJson(sb, ['dream']);
    assert.equal(dreamRes.written, true);
    assert.equal(fs.existsSync(cfg.memoryMdPath), true);
    assert.equal(fs.existsSync(cfg.pinnedMdPath), true);
    assert.equal(fs.existsSync(path.join(cfg.wikiDir, 'ipc-daemon.md')), true);

    runCliJson(sb, ['clear', '--yes']);
    assert.equal(fs.existsSync(cfg.memoryMdPath), false, 'MEMORY.md must be deleted on clear_project');
    assert.equal(fs.existsSync(cfg.wikiDir), false, 'empty wikiDir must be removed on clear_project');
    assert.equal(fs.existsSync(cfg.pinnedMdPath), true, 'PINNED.md must NEVER be deleted on clear_project');
    assert.match(fs.readFileSync(cfg.pinnedMdPath, 'utf8'), /human-authored rule/);

    const status = runCliJson(sb, ['status']);
    assert.equal(status.dream.memory_md_exists, false);
    assert.equal(status.dream.pinned_md_exists, true);
    assert.deepEqual(status.dream.wiki_pages, []);
    assert.equal(status.dream.last_run_at, null);
    assert.equal(status.dream.last_revision_id, null);
  } finally {
    await stopDaemon(sb);
    cleanupSandbox(sb);
  }
});

test('isValidWikiSlug and applyWikiGuards: enforce slug, L1 non-mirror, caps, blacklist, and archive guards', () => {
  const disallowed = new Set(['nav', 'convention', 'pitfall', 'recent', 'experience', 'preference', 'environment', 'pointer', 'term']);
  assert.equal(isValidWikiSlug('windows-support', disallowed), true);
  assert.equal(isValidWikiSlug('ipc-daemon', disallowed), true);
  assert.equal(isValidWikiSlug('nav', disallowed), false);
  assert.equal(isValidWikiSlug('convention', disallowed), false);
  assert.equal(isValidWikiSlug('../escape', disallowed), false);
  assert.equal(isValidWikiSlug('foo/bar', disallowed), false);
  assert.equal(isValidWikiSlug('UpperCase', disallowed), false);
  assert.equal(isValidWikiSlug('-leading', disallowed), false);
  assert.equal(isValidWikiSlug('', disallowed), false);

  const inv: ItemRecord = {
    id: 'itm_dead9999',
    project_key: 'p_test',
    page: 'pitfall',
    title: '废弃方案',
    fields: { symptom: 'old' },
    status: 'invalidated',
    protection: 0,
    version: 2,
    use_count: 0,
    last_used_at: null,
    created_at: 1000,
    updated_at: 2000,
    invalidated_at: 2000,
    invalidated_reason: 'deprecated',
  };

  const res = applyWikiGuards(
    [
      // Invalid slugs
      { slug: '../evil', action: 'upsert', title: 'Evil', summary: '', content: '# Evil' },
      { slug: 'convention', action: 'upsert', title: 'Mirror', summary: '', content: '# Mirror' },
      // Archive existing & nonexistent
      { slug: 'old-topic', action: 'archive', title: 'Old', summary: 'obsolete', content: '' },
      { slug: 'ghost-topic', action: 'archive', title: 'Ghost', summary: '', content: '' },
      // Dedupe last-op-wins (upsert overridden by archive)
      { slug: 'keep-me', action: 'upsert', title: 'Keep', summary: 'v1', content: '# Keep v1' },
      { slug: 'keep-me', action: 'upsert', title: 'Keep v2', summary: 'v2', content: '# Keep v2\n- [itm_dead9999] stale\n- valid line' },
      // Content becomes empty after stripping invalidated ID
      { slug: 'only-dead', action: 'upsert', title: 'Dead', summary: '', content: '- [itm_dead9999] only stale' },
      // Budget truncation
      {
        slug: 'long-doc',
        action: 'upsert',
        title: 'Long',
        summary: 'big',
        content: Array.from({ length: 40 }, (_, i) => `- line ${i + 1}: ${'x'.repeat(20)}`).join('\n'),
      },
      // Exceeds maxWikiPages=2 (existing keep-me stays + long-doc takes slot 2 -> extra-topic dropped)
      { slug: 'extra-topic', action: 'upsert', title: 'Extra', summary: '', content: '# Extra' },
    ],
    {
      existingPages: [
        { slug: 'old-topic', title: 'Old' },
        { slug: 'keep-me', title: 'Keep' },
      ],
      disallowedSlugs: disallowed,
      invalidatedItems: [inv],
      maxWikiPages: 2,
      wikiMaxLines: 10,
      wikiMaxChars: 200,
    },
  );

  assert.deepEqual(res.archives.map((a) => a.slug), ['old-topic']);
  assert.deepEqual(res.upserts.map((u) => u.slug), ['keep-me', 'long-doc']);
  assert.deepEqual(res.resurrectedInvalidatedIds, ['itm_dead9999']);
  assert.equal(res.upserts[0].content.includes('itm_dead9999'), false);
  assert.ok(res.upserts[0].content.includes('valid line'));
  assert.ok(res.upserts[1].line_count <= 10);
  assert.ok(res.upserts[1].char_count <= 200);
  assert.deepEqual(res.finalActivePages.map((p) => p.slug), ['keep-me', 'long-doc']);
  assert.ok(res.droppedWikiOps.some((d) => d.startsWith('../evil:')));
  assert.ok(res.droppedWikiOps.some((d) => d.startsWith('convention:')));
  assert.ok(res.droppedWikiOps.some((d) => d.startsWith('ghost-topic:')));
  assert.ok(res.droppedWikiOps.some((d) => d.startsWith('only-dead:')));
  assert.ok(res.droppedWikiOps.some((d) => d.startsWith('extra-topic:')));

  // maxWikiPages = 0 blocks upserts
  const zeroRes = applyWikiGuards(
    [{ slug: 'new-topic', action: 'upsert', title: 'New', summary: '', content: '# New' }],
    {
      existingPages: [],
      disallowedSlugs: disallowed,
      invalidatedItems: [],
      maxWikiPages: 0,
      wikiMaxLines: 100,
      wikiMaxChars: 5000,
    },
  );
  assert.equal(zeroRes.upserts.length, 0);
  assert.ok(zeroRes.droppedWikiOps.some((d) => d.includes('max_wiki_pages=0')));
});

test('applyDreamGuards: appends missing L2 wiki downward pointers deterministically', () => {
  const out = applyDreamGuards('# MEMORY\n\n- 已经提及 ipc-daemon。\n', {
    protectedHumanItems: [],
    invalidatedItems: [],
    activeWikiPages: [
      { slug: 'ipc-daemon', title: 'IPC 守护进程' },
      { slug: 'windows-support', title: 'Windows 适配' },
    ],
    maxLines: 120,
    maxChars: 6000,
  });
  assert.equal(out.report.appended_wiki_index, true);
  assert.ok(out.markdown.includes('## L2 专题文档'));
  assert.ok(out.markdown.includes('.smemory/wiki/windows-support.md — Windows 适配'));
  assert.equal(out.markdown.includes('.smemory/wiki/ipc-daemon.md'), false, 'already mentioned slug should not be duplicated');
});

test('runDream: creates and archives L2 wiki pages, dry-run previews, and tracks wiki state hash', async () => {
  const sb = makeSandbox('dream-wiki');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  try {
    const it1 = store.createItem({ project_key: project.project_key, page: 'nav', title: '入口 A', fields: { area: 'src/a', what: 'A' }, source: 'bootstrap' });
    const it2 = store.createItem({ project_key: project.project_key, page: 'convention', title: '规则 B', fields: { rule: 'B' }, source: 'bootstrap' });
    const it3 = store.createItem({ project_key: project.project_key, page: 'pitfall', title: '坑点 C', fields: { symptom: 'C' }, source: 'bootstrap' });
    const it4 = store.createItem({ project_key: project.project_key, page: 'recent', title: '动态 D', fields: { event: 'D' }, source: 'bootstrap' });

    // Dry run with MockRunner (>=4 items, >=2 pages) previews wiki without writing
    const dry = await runDream({ cfg, store, runner: new MockRunner(), project, dryRun: true });
    assert.equal(dry.wiki_ops.length, 1);
    assert.equal(dry.wiki_ops[0].slug, 'project-architecture');
    assert.equal(dry.wiki_ops[0].applied, false);
    assert.ok(dry.wiki_ops[0].content?.includes(it1.id));
    assert.equal(fs.existsSync(cfg.wikiDir), false);

    // Real run writes wiki/project-architecture.md and MEMORY.md
    const r1 = await runDream({ cfg, store, runner: new MockRunner(), project });
    assert.equal(r1.written, true);
    assert.equal(r1.wiki_ops[0].applied, true);
    assert.equal(r1.active_wiki_pages.length, 1);
    const wikiPath = path.join(cfg.wikiDir, 'project-architecture.md');
    assert.equal(fs.existsSync(wikiPath), true);
    assert.deepEqual(listWikiPages(cfg.wikiDir).map((w) => w.slug), ['project-architecture']);

    // Immediate re-run is up_to_date
    const r2 = await runDream({ cfg, store, runner: new MockRunner(), project });
    assert.equal(r2.skipped, true);
    assert.equal(r2.skip_reason, 'up_to_date');

    // Manual edit to wiki file invalidates up_to_date
    fs.appendFileSync(wikiPath, '\n- manual note\n', 'utf8');
    const runner = makeStaticRunner({
      memory_md: '# MEMORY\n- updated\n',
      wiki_ops: [
        { slug: 'project-architecture', action: 'archive', title: '项目架构与工程约束', summary: 'merged', content: '' },
        { slug: 'core-flow', action: 'upsert', title: '核心链路', summary: 'new', content: `# 核心链路\n- [${it2.id}] [${it3.id}] [${it4.id}]`, cited_item_ids: [it2.id, it3.id, it4.id] },
      ],
    });
    const r3 = await runDream({ cfg, store, runner, project });
    assert.equal(r3.skipped, false);
    assert.equal(r3.guard.appended_wiki_index, true, 'missing wiki link auto-appended to MEMORY.md');
    assert.ok(r3.memory_md.includes('.smemory/wiki/core-flow.md'));
    assert.equal(fs.existsSync(wikiPath), false, 'archived wiki file removed');
    assert.equal(fs.existsSync(path.join(cfg.wikiDir, 'core-flow.md')), true);
  } finally {
    store.close();
    cleanupSandbox(sb);
  }
});

test('Store.enqueueJob deduplicates NULL session_id jobs and DaemonServer enforces auto-dream guards', async () => {
  const sb = makeSandbox('dream-auto');
  const cfg = getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    debounceMs: 10,
    dreamAuto: true,
  });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  let server: DaemonServer | null = null;
  let disabledServer: DaemonServer | null = null;
  try {
    // NULL session_id deduplication in SQLite
    const j1 = store.enqueueJob('dream', project.project_key, null, { trigger: 'bootstrap' });
    assert.ok(j1);
    const j2 = store.enqueueJob('dream', project.project_key, null, { trigger: 'deposit' });
    assert.equal(j2, null, 'duplicate queued dream job with NULL session_id must be deduped');
    const jOther = store.enqueueJob('dream', 'other_proj', null, { trigger: 'bootstrap' });
    assert.ok(jOther, 'different project_key should not collide');
    store.updateJob(j1.id, { status: 'running' });
    const j3 = store.enqueueJob('dream', project.project_key, null, { trigger: 'deposit' });
    assert.equal(j3, null, 'duplicate running dream job must be deduped');
    store.updateJob(j1.id, { status: 'done', finished_at: Date.now() });
    store.updateJob(jOther.id, { status: 'done', finished_at: Date.now() });
    const j4 = store.enqueueJob('dream', project.project_key, null, { trigger: 'deposit' });
    assert.ok(j4, 'once done, a new dream job can be enqueued');
    store.updateJob(j4.id, { status: 'done', finished_at: Date.now() });

    // Seed items & configure low min_changes
    fs.mkdirSync(cfg.projectDir, { recursive: true });
    const withDream = (patch: Record<string, unknown>) => {
      const c = defaultMemoryConfig();
      c.dream = { ...c.dream, ...patch };
      return c;
    };
    writeResolvedConfig(cfg.projectRoot, withDream({ enabled: true, min_changes: 3 }));
    server = new DaemonServer(cfg, store, new MockRunner());
    store.createItem({ project_key: project.project_key, page: 'nav', title: 'Item 1', fields: { area: 'a', what: '1' }, source: 'test' });
    store.createItem({ project_key: project.project_key, page: 'convention', title: 'Item 2', fields: { rule: '2' }, source: 'test' });

    // Below min_changes=3 -> skipped
    assert.equal(server.maybeEnqueueAutoDream(project.project_key, 'deposit', 2), false);

    // Reach min_changes=3 -> enqueues and drains without duplicate job row
    store.createItem({ project_key: project.project_key, page: 'pitfall', title: 'Item 3', fields: { symptom: '3' }, source: 'test' });
    assert.equal(server.maybeEnqueueAutoDream(project.project_key, 'deposit', 1), true);
    // Second call while queued is deduped
    assert.equal(server.maybeEnqueueAutoDream(project.project_key, 'bootstrap', 1), false);
    await (server as any).drain();
    assert.equal(fs.existsSync(cfg.memoryMdPath), true);
    const dreamJobs = store.listRecentJobs(project.project_key, 20).filter((j) => j.kind === 'dream');
    // 2 pre-existing done jobs (j1, j4) + 1 auto-triggered job (no duplicate recorded)
    assert.equal(dreamJobs.length, 3);
    assert.equal(dreamJobs[0].status, 'done');

    // Once min_changes is reached again immediately after a prior dream, auto-dream enqueues without artificial cooldown
    writeResolvedConfig(cfg.projectRoot, withDream({ enabled: true, min_changes: 1 }));
    store.createItem({ project_key: project.project_key, page: 'recent', title: 'Item 4', fields: { event: '4' }, source: 'test' });
    assert.equal(server.maybeEnqueueAutoDream(project.project_key, 'deposit', 1), true, 'auto-dream triggers immediately when min_changes is met');
    await (server as any).drain();

    // dream.enabled=false disables auto-trigger (even bootstrap)
    writeResolvedConfig(cfg.projectRoot, withDream({ enabled: false, min_changes: 1 }));
    assert.equal(server.maybeEnqueueAutoDream(project.project_key, 'bootstrap', 1), false);

    // SMARTER_MEMORY_DREAM_AUTO=0 (cfg.dreamAuto=false) disables auto-trigger
    writeResolvedConfig(cfg.projectRoot, withDream({ enabled: true, min_changes: 1 }));
    disabledServer = new DaemonServer({ ...cfg, dreamAuto: false }, store, new MockRunner());
    assert.equal(disabledServer.maybeEnqueueAutoDream(project.project_key, 'bootstrap', 1), false);
  } finally {
    for (const s of [server, disabledServer]) {
      if (!s) continue;
      (s as any).shuttingDown = true;
      const timer = (s as any).idleTimer;
      if (timer) clearTimeout(timer);
    }
    store.close();
    cleanupSandbox(sb);
  }
});
