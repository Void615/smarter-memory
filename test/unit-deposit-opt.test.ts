import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { depositSessions } from '../src/deposit/engine';
import { buildFactPack, compressOutput } from '../src/deposit/stage1';
import { applyOps, mergeFields } from '../src/deposit/stage2';
import { MockRunner } from '../src/llm/mock-runner';
import { buildBatchExtractPrompt, buildExtractPrompt, formatExistingItems } from '../src/llm/prompts';
import { LLMRequest, LLMRunner } from '../src/llm/runner';
import { defaultMemoryConfig } from '../src/memory-config';
import { resolveProject } from '../src/project-resolver';
import { TranscriptEvents } from '../src/session-reader';
import { Store } from '../src/store/store';
import { sessionKeyOf } from '../src/session-key';
import { ItemRecord, MemoryConfig } from '../src/types';
import { sha256 } from '../src/util';
import { cleanupSandbox, makeSandbox } from './helpers';

function makeAgyTranscript(file: string, user: string, assistant: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    { step_index: 0, type: 'USER_INPUT', content: `<USER_REQUEST>\n${user}\n</USER_REQUEST>` },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: assistant },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('stage1: skips Antigravity metadata headers and keeps real stdout/error lines', () => {
  const okOutput = [
    'Created At: 2026-12-28T19:00:00+08:00',
    'Command exited with code 0.',
    '',
    'Command output:',
    'All 42 tests passed in 1.3s',
    '',
  ].join('\n');
  const failOutput = [
    'Created At: 2026-12-28T19:01:00+08:00',
    'Command exited with code 1.',
    '',
    'Command output:',
    'AssertionError: expected 200 to equal 500',
  ].join('\n');

  const compressedOk = compressOutput(okOutput);
  assert.ok(!compressedOk.text.includes('Created At:'));
  assert.ok(!compressedOk.text.includes('Command exited'));
  assert.ok(!compressedOk.text.includes('Command output:'));
  assert.ok(compressedOk.text.includes('All 42 tests passed'));

  const events: TranscriptEvents = {
    users: ['run tests'],
    assistants: ['done'],
    commands: [
      { command: 'npm test -- ok', output: okOutput, exit: 0, failed: false },
      { command: 'npm test -- fail', output: failOutput, exit: 1, failed: true },
    ],
    orphan_outputs: [],
    files: ['src/a.ts'],
    original_chars: okOutput.length + failOutput.length + 50,
    lines: 10,
  };

  const pack = buildFactPack(events, 's-meta', '/repo');
  assert.match(pack.text, /`npm test -- ok` => OK :: All 42 tests passed in 1\.3s/);
  assert.match(pack.text, /`npm test -- fail` => FAILED \(exit=1\) :: AssertionError: expected 200 to equal 500/);
  assert.ok(!pack.text.includes('Created At:'));
});

test('stage1: long session keeps failed + trailing commands, trailing files, and 1000-char assistants', () => {
  const commands = Array.from({ length: 18 }, (_, i) => ({
    command: `cmd-${i}`,
    output: i === 1 || i === 4 ? `AssertionError: boom at ${i}` : `ok-${i}`,
    exit: i === 1 || i === 4 ? 1 : 0,
    failed: i === 1 || i === 4,
  }));
  const files = Array.from({ length: 22 }, (_, i) => `src/file-${i}.ts`);
  const longAssistant = `${'结论前段。'.repeat(70)}关键结论在五百字之后。${'补充细节。'.repeat(60)}尾巴超出千字。${'X'.repeat(500)}`;

  const events: TranscriptEvents = {
    users: ['fix'],
    assistants: [longAssistant],
    commands,
    orphan_outputs: [],
    files,
    original_chars: 5000,
    lines: 40,
  };

  const pack = buildFactPack(events, 's-long', '/repo');

  // Commands: 2 early failures (1, 4) + trailing 10 (8..17) in original chronological order.
  const cmdMatches = Array.from(pack.text.matchAll(/`(cmd-\d+)`/g)).map((m) => m[1]);
  assert.deepEqual(cmdMatches, [
    'cmd-1',
    'cmd-4',
    'cmd-8',
    'cmd-9',
    'cmd-10',
    'cmd-11',
    'cmd-12',
    'cmd-13',
    'cmd-14',
    'cmd-15',
    'cmd-16',
    'cmd-17',
  ]);

  // Files: trailing 15 (file-7..file-21).
  const fileMatches = Array.from(pack.text.matchAll(/^- (src\/file-\d+\.ts)$/gm)).map((m) => m[1]);
  assert.equal(fileMatches.length, 15);
  assert.equal(fileMatches[0], 'src/file-7.ts');
  assert.equal(fileMatches[14], 'src/file-21.ts');

  // Assistant note: kept past 300 chars and capped at 1000 chars.
  const assistantLine = pack.text.match(/## Assistant Notes\n- (.+)/)?.[1] ?? '';
  assert.equal(assistantLine.length, 1000);
  assert.ok(assistantLine.includes('关键结论在五百字之后'));
});

test('stage1: optional pages param extracts Key Lines using page signals and favors tail + errors', () => {
  const customPages = [
    {
      id: 'sigpage',
      title: '信号页',
      description: 'test',
      fields: [{ name: 'note' }],
      signals: ['CUSTOM_MARKER'],
    },
  ];
  const assistantLines = Array.from({ length: 16 }, (_, i) => `CUSTOM_MARKER line-${i}`);
  const events: TranscriptEvents = {
    users: [],
    assistants: [assistantLines.join('\n')],
    commands: [
      { command: 'npm test', output: 'Created At: 2026-12-28\nAssertionError: tail failure', exit: 1, failed: true },
    ],
    orphan_outputs: [],
    files: [],
    original_chars: 1000,
    lines: 20,
  };

  // Without pages: falls back to default regexes (CUSTOM_MARKER not matched in Key Lines).
  const legacyPack = buildFactPack(events, 's-key', '/repo');
  const legacyKeySection = legacyPack.text.match(/## Key Lines\n([\s\S]*)$/)?.[1] ?? '';
  assert.ok(!legacyKeySection.includes('CUSTOM_MARKER line-15'));

  // With pages: uses page signals, keeps trailing lines + failed command error line (total <= 12).
  const pagePack = buildFactPack(events, 's-key', '/repo', customPages);
  const keySection = pagePack.text.match(/## Key Lines\n([\s\S]*)$/)?.[1] ?? '';
  const keyItems = keySection.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(keyItems.length, 12);
  assert.ok(!keySection.includes('CUSTOM_MARKER line-0'));
  assert.ok(keySection.includes('CUSTOM_MARKER line-15'));
  assert.ok(keySection.includes('AssertionError: tail failure'));
});

test('engine: normalizes transcript_full.jsonl to sibling transcript.jsonl to avoid double deposit', async () => {
  const sb = makeSandbox('deposit-opt-norm');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);

  const logsDir = path.join(sb.root, 'brain', 'conv-1', '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  makeAgyTranscript(compactPath, '约定：构建必须先运行 npm test', '已确认规范。');
  // Deliberately larger content in transcript_full.jsonl so hashes differ if not normalized.
  makeAgyTranscript(fullPath, '约定：构建必须先运行 npm test', '已确认规范。（全量工具输出附带更多字节）');

  const runner = new MockRunner();
  const first = await depositSessions(store, runner, cfg, {
    projectKey: project.project_key,
    sessions: [{ session_id: 'conv-1', transcript_path: fullPath, cwd: sb.projectDir }],
    kind: 'deposit',
  });
  assert.equal(first.sessions_processed, 1);
  assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'conv-1' }), sha256(fs.readFileSync(compactPath))), true);

  // Subsequent bootstrap scanning transcript.jsonl hits the exact same hash and skips.
  const second = await depositSessions(store, runner, cfg, {
    projectKey: project.project_key,
    sessions: [{ session_id: 'conv-1', transcript_path: compactPath, cwd: sb.projectDir }],
    kind: 'bootstrap',
  });
  assert.equal(second.sessions_processed, 0);
  assert.equal(second.sessions_skipped[0]?.reason, 'already_deposited');
  assert.equal(second.totals.llm_calls, 0);

  // Fallback when sibling transcript.jsonl does not exist.
  const soloFull = path.join(sb.root, 'brain', 'conv-2', '.system_generated', 'logs', 'transcript_full.jsonl');
  makeAgyTranscript(soloFull, '约定：仅 full 日志也要可沉淀', '明白。');
  const third = await depositSessions(store, runner, cfg, {
    projectKey: project.project_key,
    sessions: [{ session_id: 'conv-2', transcript_path: soloFull, cwd: sb.projectDir }],
    kind: 'deposit',
  });
  assert.equal(third.sessions_processed, 1);
  assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'conv-2' }), sha256(fs.readFileSync(soloFull))), true);

  store.close();
  cleanupSandbox(sb);
});

test('mergeFields: replaces on update, deduplicates/avoids mechanical stacking on merge', () => {
  // Explicit update replaces old value cleanly instead of stacking with newline.
  assert.deepEqual(
    mergeFields({ status: '进行中：待实现' }, { status: '已完成并合入 main' }, 400, 'update'),
    { status: '已完成并合入 main' },
  );

  // Merge where incoming contains old value adopts incoming.
  assert.deepEqual(
    mergeFields({ rule: '禁止直接 push main' }, { rule: '禁止直接 push main，必须提 PR' }, 400, 'merge'),
    { rule: '禁止直接 push main，必须提 PR' },
  );

  // Merge skips exact / punctuation-normalized duplicate.
  assert.deepEqual(
    mergeFields({ rule: '禁止直接 push main' }, { rule: '禁止直接push main。' }, 400, 'merge'),
    { rule: '禁止直接 push main' },
  );

  // Merge skips near-duplicate paraphrase instead of stacking.
  const mergedNear = mergeFields(
    { rule: '仓储层禁止直接调用外部 API，必须通过 ClientGateway 封装' },
    { rule: '仓储层禁止直接调用外部 API，必须经 ClientGateway 封装' },
    400,
    'merge',
  );
  assert.equal(mergedNear.rule.includes('\n'), false);

  // Merge respects fieldMax and avoids garbled overflow concatenation.
  assert.deepEqual(
    mergeFields({ note: 'AAAAAAAA' }, { note: 'BBBBBBBB' }, 12, 'merge'),
    { note: 'AAAAAAAA' },
  );

  // Merge combines genuinely distinct complementary facts when within fieldMax.
  assert.deepEqual(
    mergeFields({ note: 'npm test 失败' }, { note: 'pnpm build 需加 --filter' }, 200, 'merge'),
    { note: 'npm test 失败\npnpm build 需加 --filter' },
  );

  // Verify applyOps passes mode='update' vs mode='merge'.
  const sb = makeSandbox('deposit-opt-apply');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  const page = defaultMemoryConfig().pages.find((p) => p.id === 'recent')!;
  const created = store.createItem({
    project_key: project.project_key,
    page: page.id,
    title: '迁移进展',
    fields: { event: '开始重构', status: '进行中' },
    protection: 0,
    source: 'deposit',
  });
  applyOps(
    store,
    project.project_key,
    page,
    [{ op: 'update', item_id: created.id, fields: { status: '已完成' } }],
    { source: 'deposit', sessionKeys: [sessionKeyOf({ session_id: 's1' })], sessionId: 's1', field_max: 400 },
  );
  assert.equal(store.getItem(created.id)?.fields.status, '已完成');
  store.close();
  cleanupSandbox(sb);
});

test('config & mock-runner: hardcoded lark-cli removed from default environment signal', () => {
  const envPage = defaultMemoryConfig().pages.find((p) => p.id === 'environment')!;
  assert.ok(!(envPage.signals ?? []).join(' ').includes('lark-cli'));
  const mockSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'llm', 'mock-runner.ts'), 'utf8');
  assert.ok(!mockSrc.includes('lark-cli'));
});

test('batch extract: merges all signaled pages into 1 call, meters accurately, and fails atomically', async () => {
  const sb = makeSandbox('deposit-opt-batch');
  const cfg = getConfig({ cwd: sb.projectDir, home: sb.home });
  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);

  const sessionPath = path.join(sb.root, 'brain', 'batch-1', '.system_generated', 'logs', 'transcript.jsonl');
  makeAgyTranscript(
    sessionPath,
    '约定：所有接口禁止直接返回裸数组。\n决定：迁移到新的缓存结构。\n注意：CUSTOM_SOLO_TRIGGER 命中自定义页。',
    '已确认规范与决策。涉及文件: src/api/handler.ts',
  );

  // 1) Multiple signaled pages (including custom pages) merge into 1 batch extract call.
  const baseCfg = defaultMemoryConfig();
  const customCfg: MemoryConfig = {
    ...baseCfg,
    pages: [
      ...baseCfg.pages,
      {
        id: 'custom_batch',
        title: '自定义批量页',
        description: '自定义页同样参与批量提取',
        fields: [{ name: 'note', description: '记录' }],
        signals: ['CUSTOM_SOLO_TRIGGER'],
      },
    ],
  };

  const mock = new MockRunner();
  const seenExtractPrompts: string[] = [];
  let fixedIn = 123;
  let fixedOut = 45;
  const spyRunner: LLMRunner = {
    name: 'spy',
    async run(req: LLMRequest) {
      if (req.purpose === 'deposit_extract') seenExtractPrompts.push(req.prompt);
      const res = await mock.run(req);
      return { ...res, usage: { input_tokens: fixedIn, output_tokens: fixedOut } };
    },
  };

  const summary = await depositSessions(store, spyRunner, cfg, {
    projectKey: project.project_key,
    sessions: [{ session_id: 'batch-1', transcript_path: sessionPath, cwd: sb.projectDir }],
    kind: 'deposit',
    config: customCfg,
  });

  const batchPrompts = seenExtractPrompts.filter((p) => p.startsWith('PAGES: '));
  const soloPrompts = seenExtractPrompts.filter((p) => p.startsWith('PAGE: '));
  assert.equal(batchPrompts.length, 1, 'all signaled pages should merge into 1 batch extract');
  assert.equal(soloPrompts.length, 0, 'custom pages without prompt overrides must join the batch');
  assert.ok(batchPrompts[0].includes('custom_batch'));
  assert.equal(summary.totals.llm_calls, seenExtractPrompts.length);

  // Exact token accounting: no double counting across PageTrace and totals.
  const expectedIn = fixedIn * summary.totals.llm_calls;
  const expectedOut = fixedOut * summary.totals.llm_calls;
  assert.equal(summary.totals.tokens_in, expectedIn);
  assert.equal(summary.totals.tokens_out, expectedOut);
  assert.equal(summary.pages.reduce((s, p) => s + p.tokens_in, 0), expectedIn);
  assert.equal(summary.pages.reduce((s, p) => s + p.tokens_out, 0), expectedOut);
  assert.ok(summary.totals.created >= 3, `expected items created across merged & solo pages, got ${summary.totals.created}`);

  // 2) Batch extract failure marks all participating pages failed and does not record session hash.
  const sessionPath2 = path.join(sb.root, 'brain', 'batch-fail', '.system_generated', 'logs', 'transcript.jsonl');
  makeAgyTranscript(
    sessionPath2,
    '约定：禁止忽略错误。\n决定：启用严格检查。',
    '涉及文件: src/strict.ts',
  );
  const failingRunner: LLMRunner = {
    name: 'fail',
    async run() {
      throw new Error('rate limit 429');
    },
  };
  const failed = await depositSessions(store, failingRunner, cfg, {
    projectKey: project.project_key,
    sessions: [{ session_id: 'batch-fail', transcript_path: sessionPath2, cwd: sb.projectDir }],
    kind: 'deposit',
    config: baseCfg,
  });
  const signaled = failed.pages.filter((p) => p.signal_active);
  assert.ok(signaled.length >= 2);
  assert.equal(failed.totals.errors, signaled.length);
  assert.equal(failed.note, 'all_pages_failed');
  assert.ok(signaled.every((p) => p.error?.includes('rate limit 429')));
  assert.equal(store.hasSessionHash(sessionKeyOf({ session_id: 'batch-fail' }), sha256(fs.readFileSync(sessionPath2))), false);

  store.close();
  cleanupSandbox(sb);
});

test('prompts: scope/transient/recent constraints and formatExistingItems 160-char / 40-item cap', () => {
  const cfg = defaultMemoryConfig();
  const page = cfg.pages[0];
  const single = buildExtractPrompt({ page, existing: [], factPack: 'pack', config: cfg });
  const batch = buildBatchExtractPrompt({
    pages: cfg.pages.slice(0, 2),
    existingByPage: {},
    factPack: 'pack',
    config: cfg,
  });
  for (const p of [single, batch]) {
    assert.ok(p.includes('当前项目特有'));
    assert.ok(p.includes('瞬时过程状态'));
    assert.ok(p.includes('invalidate'));
    assert.equal(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/.test(p), false, 'no unresolved prompt placeholders');
  }

  const longVal = '字'.repeat(220);
  const items: ItemRecord[] = Array.from({ length: 45 }, (_, i) => ({
    id: `itm_${i}`,
    project_key: 'p',
    page: 'nav',
    title: `t-${i}`,
    fields: { what: i === 0 ? longVal : `v-${i}` },
    status: 'active',
    protection: i === 0 ? 2 : 0,
    version: 1,
    use_count: 0,
    last_used_at: null,
    created_at: i,
    updated_at: i,
    invalidated_at: null,
    invalidated_reason: null,
  }));
  const formatted = formatExistingItems(items);
  assert.ok(formatted.includes('itm_0'), 'protected item must be prioritized');
  assert.ok(formatted.includes('itm_44'), 'newest item must be included');
  assert.ok(formatted.includes('共 45 条'));
  assert.ok(formatted.includes('字'.repeat(159) + '…'));
});
