import test from 'node:test';
import assert from 'node:assert/strict';
import { getConfig } from '../src/config';
import { runDream } from '../src/dream/engine';
import { applyDreamGuards, applyWikiGuards } from '../src/dream/guard';
import { buildDreamPrompt, DREAM_MAX_WIKI_EXCERPT_TOTAL_CHARS } from '../src/dream/prompts';
import { LLMRequest, LLMResult, LLMRunner } from '../src/llm/runner';
import { MockRunner } from '../src/llm/mock-runner';
import { resolveProject } from '../src/project-resolver';
import { Store } from '../src/store/store';
import { ItemRecord } from '../src/types';
import { defaultMemoryConfig } from '../src/memory-config';
import { cleanupSandbox, makeSandbox, writeResolvedConfig } from './helpers';

function makeItem(overrides: Partial<ItemRecord> & { id: string; title: string }): ItemRecord {
  return {
    project_key: 'p_test',
    page: 'convention',
    fields: { rule: '默认规则' },
    status: 'active',
    protection: 0,
    version: 1,
    use_count: 0,
    last_used_at: null,
    created_at: 1000,
    updated_at: 1000,
    invalidated_at: null,
    invalidated_reason: null,
    ...overrides,
  };
}

function countBacktickFences(md: string): number {
  let count = 0;
  for (const line of md.split('\n')) {
    if (/^\s{0,3}`{3,}/.test(line)) count++;
  }
  return count;
}

function makeStaticRunner(output: {
  memory_md: string;
  wiki_ops?: Array<{
    slug: string;
    action: 'upsert' | 'archive';
    title: string;
    summary: string;
    content: string;
    cited_item_ids?: string[];
  }>;
  cited_item_ids?: string[];
  summary?: string;
}): LLMRunner & { calls: LLMRequest[] } {
  const calls: LLMRequest[] = [];
  return {
    name: 'static-guards-test',
    calls,
    async run(req: LLMRequest): Promise<LLMResult> {
      calls.push(req);
      const json = {
        memory_md: output.memory_md,
        wiki_ops: output.wiki_ops ?? [],
        cited_item_ids: output.cited_item_ids ?? [],
        summary: output.summary ?? 'guards test summary',
      };
      return {
        json,
        raw: JSON.stringify(json),
        usage: { input_tokens: 100, output_tokens: 50 },
        model: 'static-v1',
        duration_ms: 5,
        channel: 'static-guards-test',
      };
    },
  };
}

test('buildDreamPrompt: raises wiki excerpt total budget to 16000 and L1 field cap to 240 with anti-degradation rules', () => {
  assert.equal(DREAM_MAX_WIKI_EXCERPT_TOTAL_CHARS, 16000);

  const pages6 = Array.from({ length: 6 }, (_, i) => {
    const marker = `WIKI_END_MARKER_${i}`;
    const body = `# 专题 ${i}\n` + '详'.repeat(2440) + `\n${marker}`;
    assert.ok(body.length >= 2450 && body.length <= 2600, `body length=${body.length}`);
    return {
      slug: `topic-${i}`,
      title: `专题 ${i}`,
      line_count: 3,
      char_count: body.length,
      excerpt: body,
    };
  });

  const field220 = '因'.repeat(210) + 'TAIL_220_OK';
  assert.equal(field220.length, 221);
  const field300 = '解'.repeat(290) + 'SHOULD_CLIP';
  const item = makeItem({
    id: 'itm_long0001',
    page: 'pitfall',
    title: '复杂根因排查',
    fields: { root_cause: field220, fix: field300 },
    protection: 1,
  });

  const { prompt } = buildDreamPrompt({
    projectName: 'demo',
    projectKey: 'p_demo',
    activeItems: [item],
    invalidatedItems: [],
    catalog: [
      { page: 'pitfall', title: '避坑', description: '坑点', fields: ['root_cause', 'fix'], count: 1 },
    ],
    pinnedMd: '',
    previousMemoryMd: '',
    existingWikiPages: pages6,
    dream: defaultMemoryConfig().dream,
  });

  // All 6 pages (~2500 chars each) fit inside 16000 total budget (perPageBudget = 2666) without losing tail markers.
  for (let i = 0; i < 6; i++) {
    assert.ok(prompt.includes(`WIKI_END_MARKER_${i}`), `expected full excerpt marker for topic-${i}`);
  }

  // L1 field cap is 240 chars (not 120).
  assert.ok(prompt.includes('TAIL_220_OK'), '221-char field value must not be clipped');
  assert.equal(prompt.includes('SHOULD_CLIP'), false, '301-char field value should still be clipped at 240');
  assert.ok(prompt.includes(`fix=${'解'.repeat(239)}…`), '301-char field clipped to 240 chars with ellipsis');

  // Rules explicitly guide filtering global preferences/transient states and preserving L2 depth.
  assert.match(prompt, /过滤无关全局偏好与瞬时过程状态/);
  assert.match(prompt, /已启动后台任务待验收/);
  assert.match(prompt, /多轮增量保真/);
  assert.equal(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/.test(prompt), false, 'no unresolved prompt placeholders');
});

test('dream structure: configured L3 sections and wiki_index heading flow through prompt, guard and mock', async () => {
  const base = defaultMemoryConfig();
  const dream = {
    ...base.dream,
    l3: {
      sections: base.dream.l3.sections.map((s) =>
        s.kind === 'wiki_index' ? { ...s, heading: '专题索引' } : s,
      ),
    },
  };
  const item = makeItem({
    id: 'itm_custom01',
    page: 'nav',
    title: '入口说明',
    fields: { area: 'src', what: '模块' },
  });
  const items = [
    item,
    makeItem({ id: 'itm_custom02', page: 'nav', title: '另一入口', fields: { area: 'src/app', what: '应用' } }),
    makeItem({ id: 'itm_custom03', page: 'convention', title: '流式写入约定', fields: { rule: '必须流式', scope: '导出' } }),
    makeItem({ id: 'itm_custom04', page: 'pitfall', title: 'OOM 坑点', fields: { symptom: '大文件 OOM', cause: '整读', fix: '分块' } }),
  ];
  const catalog = [
    { page: 'nav', title: '导航', description: '入口', fields: ['area', 'what'], count: 2 },
    { page: 'convention', title: '约定', description: '规则', fields: ['rule', 'scope'], count: 1 },
    { page: 'pitfall', title: '避坑', description: '坑', fields: ['symptom', 'cause', 'fix'], count: 1 },
  ];

  const { prompt } = buildDreamPrompt({
    projectName: 'demo',
    projectKey: 'p_demo',
    activeItems: items,
    invalidatedItems: [],
    catalog,
    pinnedMd: '',
    previousMemoryMd: '',
    dream,
    disallowedWikiSlugs: ['nav', 'convention', 'pitfall'],
  });
  assert.match(prompt, /## 专题索引/);
  assert.equal(prompt.includes('## L2 专题文档'), false);

  const guarded = applyDreamGuards('# MEMORY\n- 正文', {
    protectedHumanItems: [],
    invalidatedItems: [],
    activeWikiPages: [{ slug: 'ipc-daemon', title: 'IPC 守护进程' }],
    wikiIndexHeading: '专题索引',
    maxLines: 40,
    maxChars: 4000,
  });
  assert.match(guarded.markdown, /## 专题索引\n- \.smemory\/wiki\/ipc-daemon\.md/);
  assert.equal(guarded.markdown.includes('## L2 专题文档'), false);

  const mock = new MockRunner();
  const res = await mock.run({
    purpose: 'dream_l3',
    system: 's',
    prompt: 'p',
    outputSchema: {},
    context: {
      kind: 'dream',
      projectName: 'demo',
      projectKey: 'p_demo',
      activeItems: items,
      invalidatedItems: [],
      catalog,
      pinnedMd: '',
      previousMemoryMd: '',
      existingWikiPages: [],
      sections: dream.l3.sections,
      wikiIndexHeading: '专题索引',
      maxLines: 120,
      maxChars: 6000,
      maxWikiPages: 6,
      wikiMaxLines: 160,
      wikiMaxChars: 8000,
      disallowedWikiSlugs: ['nav', 'convention', 'pitfall'],
    },
  });
  assert.match((res.json as any).memory_md, /## 专题索引/);
});

test('applyDreamGuards: preserves existing L2 wiki pointer section and protection=2 fallback on truncation', () => {
  const locked = makeItem({
    id: 'itm_hum00001',
    title: '严禁修改版本号',
    fields: { rule: '仅发版时改动 package.json' },
    protection: 2,
  });

  const bodyLines = [
    '# MEMORY',
    ...Array.from({ length: 40 }, (_, i) => `- 背景明细第 ${i + 1} 行：${'说明'.repeat(12)}`),
    '',
    '## L2 专题文档',
    '- .smemory/wiki/ipc-daemon.md — IPC 守护进程协议',
    '- .smemory/wiki/dream-engine.md — Dreaming 整合引擎',
  ].join('\n');

  const out = applyDreamGuards(bodyLines, {
    protectedHumanItems: [locked],
    invalidatedItems: [],
    activeWikiPages: [
      { slug: 'ipc-daemon', title: 'IPC 守护进程' },
      { slug: 'dream-engine', title: 'Dreaming 整合引擎' },
    ],
    maxLines: 16,
    maxChars: 420,
  });

  assert.equal(out.report.truncated_lines, true);
  assert.equal(out.report.truncated_chars, true);
  assert.ok(out.report.line_count <= 16, `line_count=${out.report.line_count}`);
  assert.ok(out.report.char_count <= 420, `char_count=${out.report.char_count}`);
  assert.equal(out.report.appended_wiki_index, false, 'existing L2 section covered all active pages');
  assert.ok(out.markdown.includes('## L2 专题文档'), 'existing L2 heading must survive tail truncation');
  assert.ok(out.markdown.includes('.smemory/wiki/ipc-daemon.md — IPC 守护进程协议'));
  assert.ok(out.markdown.includes('.smemory/wiki/dream-engine.md — Dreaming 整合引擎'));
  assert.ok(out.markdown.includes('itm_hum00001'), 'protection=2 fallback must survive truncation');
  assert.deepEqual(out.report.missing_protected_ids, ['itm_hum00001']);
  assert.equal(out.report.appended_protected_fallback, true);
});

test('applyDreamGuards: closes or drops unclosed fenced code blocks on line-boundary truncation', () => {
  const md = [
    '# MEMORY',
    '- 概览条目 1',
    '- 概览条目 2',
    '```ts',
    'const step1 = 1;',
    'const step2 = 2;',
    'const step3 = 3;',
    'const step4 = 4;',
    'const step5 = 5;',
    '```',
  ].join('\n');

  // Cuts inside the fenced code block without fallback blocks.
  const noFallback = applyDreamGuards(md, {
    protectedHumanItems: [],
    invalidatedItems: [],
    maxLines: 6,
    maxChars: 500,
  });
  assert.equal(noFallback.report.truncated_lines, true);
  assert.ok(noFallback.report.line_count <= 6);
  assert.equal(countBacktickFences(noFallback.markdown) % 2, 0, `unbalanced fences:\n${noFallback.markdown}`);

  // Cuts inside the fenced code block while also preserving L2 wiki pointers.
  const withWiki = applyDreamGuards(
    `${md}\n\n## L2 专题文档\n- .smemory/wiki/core.md — 核心架构`,
    {
      protectedHumanItems: [],
      invalidatedItems: [],
      activeWikiPages: [{ slug: 'core', title: '核心架构' }],
      maxLines: 9,
      maxChars: 600,
    },
  );
  assert.ok(withWiki.report.line_count <= 9);
  assert.equal(countBacktickFences(withWiki.markdown) % 2, 0, `unbalanced fences:\n${withWiki.markdown}`);
  assert.ok(withWiki.markdown.includes('.smemory/wiki/core.md'));

  // Opening fence lands right at the exact cut edge (4th line with maxLines=4): must not stay unclosed.
  const edgeFence = applyDreamGuards('# MEMORY\n- 行1\n- 行2\n```bash\necho hi\n```', {
    protectedHumanItems: [],
    invalidatedItems: [],
    maxLines: 4,
    maxChars: 500,
  });
  assert.ok(edgeFence.report.line_count <= 4);
  assert.equal(countBacktickFences(edgeFence.markdown) % 2, 0, `unbalanced fences:\n${edgeFence.markdown}`);
});

test('applyDreamGuards: checks and falls back missing protection=1 items without crowding out protection=2', () => {
  const human = makeItem({
    id: 'itm_hum00002',
    title: '人工最高红线',
    fields: { rule: '不可违背' },
    protection: 2,
  });
  const agentMissing = makeItem({
    id: 'itm_agt00001',
    title: 'Agent 纠偏构建命令',
    fields: { rule: 'Windows 使用 npm.cmd test' },
    protection: 1,
  });
  const agentCovered = makeItem({
    id: 'itm_agt00002',
    title: '已体现的纠偏标题',
    fields: { rule: '已提及' },
    protection: 1,
  });

  // Enough budget: missing protection=1 gets fallback block + warning; covered one does not.
  const roomy = applyDreamGuards('# MEMORY\n\n- 记住已体现的纠偏标题。\n- [itm_hum00002] 人工最高红线\n', {
    protectedHumanItems: [human],
    protectedAgentItems: [agentMissing, agentCovered],
    invalidatedItems: [],
    maxLines: 120,
    maxChars: 6000,
  });
  assert.deepEqual(roomy.report.missing_protected_ids, []);
  assert.equal(roomy.report.appended_protected_fallback, false);
  assert.ok(roomy.markdown.includes('## Agent 纠偏规则（系统护栏兜底）'));
  assert.ok(roomy.markdown.includes('[itm_agt00001] Agent 纠偏构建命令'));
  assert.equal(roomy.markdown.includes('itm_agt00002'), false);
  assert.ok(roomy.report.warnings.some((w) => w.includes('protection=1') && w.includes('itm_agt00001')));

  // Tight budget: protection=2 + L2 wiki take priority; protection=1 cannot crowd them out.
  const tight = applyDreamGuards('# MEMORY\n- 普通正文\n', {
    protectedHumanItems: [human],
    protectedAgentItems: [agentMissing],
    invalidatedItems: [],
    activeWikiPages: [{ slug: 'core-arch', title: '核心架构' }],
    maxLines: 5,
    maxChars: 220,
  });
  assert.ok(tight.report.line_count <= 5);
  assert.ok(tight.report.char_count <= 220);
  assert.ok(tight.markdown.includes('itm_hum00002'), 'protection=2 must stay intact');
  assert.ok(tight.markdown.includes('.smemory/wiki/core-arch.md'), 'L2 pointer must stay intact');
  assert.equal(tight.markdown.includes('itm_agt00001'), false, 'protection=1 must yield under tight budget');
  assert.ok(
    tight.report.warnings.some((w) => w.includes('protection=1') && w.includes('itm_agt00001') && w.includes('未能追加')),
    `expected priority-drop warning, got: ${JSON.stringify(tight.report.warnings)}`,
  );
});

test('applyWikiGuards: filters fabricated and invalidated cited_item_ids with warnings', () => {
  const active = makeItem({ id: 'itm_act00001', title: '活跃事实' });
  const invalidated = makeItem({
    id: 'itm_dead0001',
    title: '已作废旧方案',
    status: 'invalidated',
    invalidated_at: 2000,
    invalidated_reason: '已废弃',
  });

  const res = applyWikiGuards(
    [
      {
        slug: 'dream-guards',
        action: 'upsert',
        title: '护栏专题',
        summary: '校验引用',
        content: `# 护栏专题\n- [${active.id}] 有效说明`,
        cited_item_ids: [` ${active.id} `, active.id, invalidated.id, 'itm_fake9999', ''],
      },
    ],
    {
      existingPages: [],
      disallowedSlugs: new Set(['nav', 'convention']),
      invalidatedItems: [invalidated],
      activeItemIds: new Set([active.id]),
      maxWikiPages: 6,
      wikiMaxLines: 160,
      wikiMaxChars: 8000,
    },
  );

  assert.equal(res.upserts.length, 1);
  assert.deepEqual(res.upserts[0].cited_item_ids, [active.id]);
  assert.deepEqual(res.resurrectedInvalidatedIds, [invalidated.id]);
  assert.ok(res.warnings.some((w) => w.includes('已作废') && w.includes(invalidated.id)));
  assert.ok(res.warnings.some((w) => w.includes('不存在或非活跃') && w.includes('itm_fake9999')));
});

test('runDream: wires protectedAgentItems and activeItemIds into guards end-to-end', async () => {
  const sb = makeSandbox('dream-guards-e2e');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  try {
    const active = store.createItem({
      project_key: project.project_key,
      page: 'nav',
      title: '入口模块',
      fields: { area: 'src/dream', what: 'Dream 引擎' },
      protection: 0,
      source: 'bootstrap',
    });
    const agent = store.createItem({
      project_key: project.project_key,
      page: 'convention',
      title: '禁止在无证据时修改配置',
      fields: { rule: '必须先核对源码' },
      protection: 1,
      source: 'agent_edit',
    });
    const dead = store.createItem({
      project_key: project.project_key,
      page: 'pitfall',
      title: '已失效的历史坑点',
      fields: { symptom: 'old bug' },
      protection: 0,
      source: 'bootstrap',
    });
    store.updateItem(dead.id, { status: 'invalidated', invalidated_reason: '已修复', source: 'human', action: 'invalidate' });

    const runner = makeStaticRunner({
      memory_md: `# MEMORY\n- [${active.id}] 入口模块\n`,
      wiki_ops: [
        {
          slug: 'dream-pipeline',
          action: 'upsert',
          title: 'Dream 管线',
          summary: '测试 cite 校验',
          content: `# Dream 管线\n- [${active.id}] 核心流程`,
          cited_item_ids: [active.id, dead.id, 'itm_ghost001'],
        },
      ],
      cited_item_ids: [active.id, 'itm_ghost002'],
    });

    const res = await runDream({ cfg, store, runner, project, dryRun: true });
    assert.equal(res.skipped, false);
    assert.ok(res.memory_md.includes(agent.id), 'missing protection=1 item must be guarded by runDream');
    assert.deepEqual(res.cited_item_ids, [active.id]);
    assert.deepEqual(res.guard.resurrected_invalidated_ids, [dead.id]);
    assert.ok(res.guard.warnings.some((w) => w.includes('protection=1') && w.includes(agent.id)));
    assert.ok(res.guard.warnings.some((w) => w.includes('已作废') && w.includes(dead.id)));
    assert.ok(res.guard.warnings.some((w) => w.includes('itm_ghost001')));
  } finally {
    store.close();
    cleanupSandbox(sb);
  }
});
