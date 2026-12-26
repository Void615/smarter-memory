import test from 'node:test';
import assert from 'node:assert/strict';
import { displayWidth, padEndWidth, sanitize, stripAnsi, truncateToWidth, wrapText } from '../src/tui/text';
import { initialState } from '../src/tui/types';
import { renderScreen } from '../src/tui/render';
import { clampIndex, moveIndex, protectionLabel, relativeTime } from '../src/tui/selectors';

test('tui text: CJK width, truncation, padding, wrapping and sanitize', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('记忆系统'), 8);
  assert.equal(displayWidth('a记'), 3);
  assert.equal(truncateToWidth('记忆系统管理', 12), '记忆系统管理');
  assert.equal(truncateToWidth('记忆系统管理', 9), '记忆系统…');
  assert.equal(padEndWidth('记忆', 6), '记忆  ');
  assert.equal(wrapText('第一行\n第二行很长', 6).join('|'), '第一行|第二行|很长');
  assert.equal(sanitize('a\x1b[31mb\x1b[0m\tc'), 'ab\tc');
  assert.equal(stripAnsi('\x1b[1mhi\x1b[0m'), 'hi');
});

test('tui selectors: index clamping, labels and relative time', () => {
  assert.equal(clampIndex(5, 3), 2);
  assert.equal(clampIndex(-1, 3), 0);
  assert.equal(clampIndex(0, 0), 0);
  assert.equal(moveIndex(2, 1, 3), 0, 'wraps to start');
  assert.equal(moveIndex(0, -1, 3), 2, 'wraps to end');
  assert.equal(moveIndex(1, 10, 3), 2);
  assert.equal(protectionLabel(2), '人工锁定');
  assert.equal(protectionLabel(1), 'agent 纠偏');
  assert.equal(protectionLabel(0), '自动');
  assert.match(relativeTime(Date.now() - 5000), /刚刚|分钟前/);
});

test('tui onboarding & main screens render for small and normal terminals', () => {
  const s = initialState({ version: '0.1.0', cwd: '/tmp/demo/repo', color: false });
  const welcome = stripAnsi(renderScreen(s, 80, 30).join('\n'));
  assert.match(welcome, /Smarter Memory/);
  assert.match(welcome, /引导|开始/);

  s.onboarding.step = 'project';
  s.onboarding.plan = {
    project: { project_key: 'pk', name: 'demo-repo', roots: ['/tmp/demo/repo'] },
    sessions: [
      { session_id: 's1', cwd: '/tmp/demo/repo', transcript_path: '/tmp/s1.jsonl', recency: 1, already_deposited: false },
      { session_id: 's2', cwd: '/tmp/demo/repo', transcript_path: '/tmp/s2.jsonl', recency: 2, already_deposited: true },
    ],
    existing_active: 2,
    existing_invalidated: 1,
    k: 5,
  };
  const project = stripAnsi(renderScreen(s, 80, 30).join('\n'));
  assert.match(project, /demo-repo/);
  assert.match(project, /s1/);
  assert.match(project, /已沉淀/);

  s.screen = 'main';
  s.catalog = [
    { page: 'convention', title: '约定', description: '项目里明说或隐性的规矩', fields: ['rule', 'scope', 'why'], count: 1 },
  ];
  s.status = {
    daemon: { pid: 123, uptime_ms: 10000, idle_timeout_ms: 60000, queued_jobs: 0, running: false },
    project: { project_key: 'pk', name: 'demo-repo', roots: ['/tmp/demo/repo'], counts: { convention: { active: 1, invalidated: 0 } }, active: 1, invalidated: 0 },
    projects: [],
    catalog: s.catalog,
    config_source: 'default',
    totals: { active: 1, invalidated: 0, revisions: 2 },
    metrics: { llm_calls: 0, llm_tokens_in: 0, llm_tokens_out: 0, hooks: 0, hook_hits: 0, searches: 0, deposits: 0, deposit_skipped: 0, job_errors: 0, markdown_human_edits: 0, mutations: 0, by_kind: {} },
    llm: { mode: 'codex', codex_home: '/tmp/codex', codex_bin: 'codex' },
    onboarding: { completed: true, version: '1', completed_at: '2026-12-25T00:00:00.000Z', project_key: 'pk', summary: { skipped: false } },
  } as any;
  const overview = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(overview, /概览/);
  assert.match(overview, /页目录/);
  assert.match(overview, /convention/);

  s.tab = 'memory';
  s.items = [
    {
      id: 'itm_1',
      project_key: 'pk',
      page: 'convention',
      title: '仓储层禁止直接调外部 API',
      fields: { rule: '必须走 ClientGateway', scope: 'src/repo' },
      status: 'active',
      protection: 2,
      version: 2,
      use_count: 0,
      last_used_at: null,
      created_at: 1,
      updated_at: 2,
      invalidated_at: null,
      invalidated_reason: null,
    },
  ] as any;
  const memory = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(memory, /仓储层禁止直接调外部 API/);
  assert.match(memory, /人工锁定|约定/);

  s.tab = 'search';
  const search = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(search, /页内检索/);
  assert.match(search, /convention/);

  s.showHelp = true;
  const help = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(help, /帮助/);
  assert.match(help, /Esc/);

  const tiny = stripAnsi(renderScreen(s, 30, 8).join('\n'));
  assert.match(tiny, /终端窗口太小|30×8/);
});
