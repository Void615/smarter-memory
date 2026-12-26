import test from 'node:test';
import assert from 'node:assert/strict';
import { displayWidth, padEndWidth, sanitize, stripAnsi, truncateToWidth, wrapText } from '../src/tui/text';
import { initialState } from '../src/tui/types';
import { renderScreen } from '../src/tui/render';
import {
  buildNavRows,
  clampIndex,
  moveIndex,
  navIndexFor,
  pageCounts,
  protectionLabel,
  relativeTime,
  visibleItems,
} from '../src/tui/selectors';
import { TuiApp } from '../src/tui/app';

test('tui text: CJK width, truncation, padding, wrapping and sanitize', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('记忆系统'), 8);
  assert.equal(displayWidth('a记'), 3);
  assert.equal(truncateToWidth('记忆系统管理', 12), '记忆系统管理');
  assert.equal(truncateToWidth('记忆系统管理', 9), '记忆系统…');
  assert.equal(padEndWidth('记忆', 6), '记忆  ');
  assert.equal(wrapText('第一行\n第二行很长', 6).join('|'), '第一行|第二行|很长');
  // ASCII runs prefer to break at spaces instead of mid-word.
  const wrapped = wrapText('  provider=openai model=default base_url=https://api.openai.com/v1 wire_api=responses', 40);
  assert.ok(wrapped.every((l) => displayWidth(l) <= 40));
  assert.ok(wrapped.join('').replace(/\s+/g, '').includes('wire_api=responses'));
  assert.equal(sanitize('a\x1b[31mb\x1b[0m\tc'), 'ab\tc');
  assert.equal(stripAnsi('\x1b[1mhi\x1b[0m'), 'hi');
});

test('tui selectors: index clamping, nav tree, labels and relative time', () => {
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

  const s = initialState({ version: '0.2.2', cwd: '/tmp/demo/repo', color: false });
  s.catalog = [
    { page: 'nav', title: '导航', description: '', fields: [], count: 0 },
    { page: 'convention', title: '约定', description: '', fields: ['rule'], count: 1 },
  ];
  s.items = [
    { id: 'a', project_key: 'pk', page: 'convention', title: 't1', fields: { rule: 'x' }, status: 'active', protection: 2, version: 1, use_count: 0, last_used_at: null, created_at: 1, updated_at: 2, invalidated_at: null, invalidated_reason: null },
    { id: 'b', project_key: 'pk', page: 'convention', title: 't2', fields: { rule: 'y' }, status: 'invalidated', protection: 0, version: 1, use_count: 0, last_used_at: null, created_at: 1, updated_at: 2, invalidated_at: 3, invalidated_reason: 'stale' },
  ] as any;
  const rows = buildNavRows(s);
  assert.deepEqual(rows.map((r) => r.label), ['记忆 · 全部', '导航', '约定', '生成记录', '状态', '运维']);
  assert.equal(rows[0].header, true);
  assert.equal(rows[0].count, 1, '记忆 header counts active items only');
  assert.equal(rows[1].count, 0);
  assert.equal(rows[2].count, 1);
  // Selection is derived, not stored: page filter maps back to its tree row.
  s.pageFilter = 'convention';
  assert.equal(rows[navIndexFor(s)].label, '约定');
  s.memoryExpanded = false;
  assert.equal(buildNavRows(s).length, 4, 'collapsed 记忆 leaves 记忆 + 生成记录 + 状态 + 运维');
  assert.equal(buildNavRows(s)[navIndexFor(s)].label, '记忆 · 全部');
  s.memoryExpanded = true;
  s.pageFilter = 'all';
  s.section = 'ops';
  assert.equal(rows[navIndexFor(s)].section, 'ops');
  s.section = 'memory';
  assert.deepEqual(pageCounts(s.items), { convention: { active: 1, invalidated: 1 } });
  assert.equal(visibleItems(s).length, 1);
  s.showInvalidated = true;
  assert.equal(visibleItems(s).length, 2);
  s.pageFilter = 'nav';
  assert.equal(visibleItems(s).length, 0);
});

function demoState() {
  const s = initialState({ version: '0.2.2', cwd: '/tmp/demo/repo', color: false });
  s.catalog = [
    { page: 'nav', title: '导航', description: '模块在哪里', fields: ['module', 'path'], count: 0 },
    { page: 'convention', title: '约定', description: '明说或隐性的规矩', fields: ['rule', 'scope', 'why'], count: 1 },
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
      updated_at: Date.now() - 2000,
      invalidated_at: null,
      invalidated_reason: null,
    },
  ] as any;
  s.jobs = [
    {
      id: 7,
      kind: 'deposit',
      session_id: 'sess-1',
      status: 'done',
      created_at: Date.now() - 5000,
      finished_at: Date.now() - 4000,
      error: null,
      result: {
        sessions_processed: 1,
        sessions_skipped: [],
        totals: { created: 1, updated: 0, invalidated: 0, skipped: 2, guards: 0, llm_calls: 1, tokens_in: 10, tokens_out: 5 },
        pages: [
          { page: 'convention', signal: true, applied: { created: 1, updated: 0, invalidated: 0, skipped: 0 }, guards: ['protected:itm_1'] },
          { page: 'nav', signal: false, applied: { created: 0, updated: 0, invalidated: 0, skipped: 0 }, guards: [] },
        ],
      },
    },
  ];
  s.jobsLoaded = true;
  s.itemsLoaded = true;
  return s;
}

test('tui onboarding screens: welcome, project picker, running, result', () => {
  const s = initialState({ version: '0.2.2', cwd: '/tmp/demo/repo', color: false });
  const welcome = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(welcome, /Smarter Memory/);
  assert.match(welcome, /首次引导/);
  assert.match(welcome, /欢迎/);
  assert.match(welcome, /经验/);
  assert.match(welcome, /偏好/);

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
  const project = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(project, /demo-repo/);
  assert.match(project, /s1/);
  assert.match(project, /已沉淀/);
  assert.match(project, /冷启会话数 5/);

  s.onboarding.step = 'running';
  s.onboarding.spinner = 3;
  const running = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(running, /正在冷启/);
  assert.match(running, /最近 5 个/);

  s.onboarding.step = 'result';
  s.onboarding.result = {
    project: { project_key: 'pk', name: 'demo-repo', roots: ['/tmp/demo/repo'] },
    sessions_selected: 5,
    sessions_processed: 1,
    sessions_skipped: [],
    totals: { created: 1, updated: 0, invalidated: 0, skipped: 0, guards: 0, llm_calls: 1, tokens_in: 10, tokens_out: 5 },
    pages: [{ page: 'convention', signal_active: true, evidence_count: 2, nodes: [], applied: { created: 1, updated: 0, invalidated: 0, skipped: 0 }, guards: [] }],
    note: null,
  } as any;
  const result = stripAnsi(renderScreen(s, 90, 30).join('\n'));
  assert.match(result, /冷启完成/);
  assert.match(result, /convention/);
  assert.match(result, /Enter 进入主界面/);
});

test('tui main screens: memory list, detail, inline edit, deposits, status, ops, help', () => {
  const s = demoState();
  s.screen = 'main';

  const list = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(list, /Smarter Memory v0\.2\.2/);
  assert.match(list, /项目 demo-repo/);
  assert.match(list, /记忆 · 全部/);
  assert.match(list, /仓储层禁止直接调外部 API/);
  assert.match(list, /人工/);
  assert.match(list, /生成记录/);
  assert.match(list, /状态/);
  assert.match(list, /运维/);

  s.focus = 'main';
  s.detail = {
    item: s.items[0],
    page: { id: 'convention', title: '约定', fields: [{ name: 'rule', description: '规则本身' }, { name: 'scope', description: '适用范围' }, { name: 'why', description: '为什么' }] },
    revisions: [
      { id: 1, item_id: 'itm_1', project_key: 'pk', action: 'edited', before_json: null, after_json: null, reason: '人工纠偏', session_id: null, source: 'human', created_at: Date.now() - 3000 },
    ] as any,
  };
  const detail = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(detail, /\[约定\] 仓储层禁止直接调外部 API/);
  assert.match(detail, /保护 人工锁定/);
  assert.match(detail, /rule · 规则本身/);
  assert.match(detail, /必须走 ClientGateway/);
  assert.match(detail, /溯源 · 1 条修订/);
  assert.match(detail, /人工纠偏/);
  assert.match(detail, /e 编辑/);

  s.edit = {
    itemId: 'itm_1',
    fields: ['rule', 'scope', 'why'],
    values: { title: '仓储层禁止直接调外部 API', rule: '必须走 ClientGateway', scope: 'src/repo', why: '' },
    original: {},
    reason: '',
    row: 2,
    editing: false,
    buffer: '',
    cursor: 0,
  };
  const edit = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(edit, /编辑/);
  assert.match(edit, /标题: 仓储层禁止直接调外部 API/);
  assert.match(edit, /▸ scope · 适用范围: src\/repo/);
  assert.match(edit, /why · 为什么: （空）/);
  assert.match(edit, /Ctrl\+S 保存/);
  s.edit = null;
  s.detail = null;

  s.section = 'deposits';
  s.focus = 'main';
  const deposits = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(deposits, /#7 deposit/);
  assert.match(deposits, /新建 1 更新 0/);

  s.jobDetail = s.jobs[0];
  const job = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(job, /生成 #7 · deposit · 完成/);
  assert.match(job, /逐页/);
  assert.match(job, /\[convention\] 有信号/);
  assert.match(job, /\[nav\] 无信号/);
  assert.match(job, /guard: protected:itm_1/);
  s.jobDetail = null;

  s.section = 'status';
  s.checks = [{ name: 'node_version', status: 'PASS', detail: 'node v22' }];
  s.checksLoaded = true;
  const status = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(status, /守护进程/);
  assert.match(status, /LLM 通道/);
  assert.match(status, /\[PASS\] node_version/);
  assert.match(status, /pid 123/);

  s.section = 'ops';
  const ops = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(ops, /写出 \/ 修复项目配置/);
  assert.match(ops, /清空当前项目记忆/);
  assert.match(ops, /停用 \/ 启用插件/);

  s.section = 'memory';
  s.pageFilter = 'all';
  s.focus = 'main';
  s.filter = 'Gateway';
  s.searchResult = {
    project_key: 'pk',
    page: 'all',
    query: 'Gateway',
    candidate_count: 4,
    result_count: 1,
    latency_ms: 2,
    items: [{ id: 'itm_1', page: 'convention', title: '仓储层禁止直接调外部 API', fields: { rule: '必须走 ClientGateway' }, score: 9.5, updated_at: Date.now() - 2000 }],
  };
  const search = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(search, /检索「Gateway」· 跨页汇总/);
  assert.match(search, /命中 1 \/ 候选 4/);
  assert.match(search, /\[约定\] score 9\.5/);
  s.filter = '';
  s.searchResult = null;

  s.showHelp = true;
  const help = stripAnsi(renderScreen(s, 100, 30).join('\n'));
  assert.match(help, /帮助 · 怎么操作/);
  assert.match(help, /Tab/);
  assert.match(help, /跨页汇总/);

  const tiny = stripAnsi(renderScreen(s, 30, 8).join('\n'));
  assert.match(tiny, /终端窗口太小|30×8/);
});

test('tui app key model: tree navigation, focus toggle, help and filter input', () => {
  const cfg = {
    projectRoot: '/tmp/demo/repo',
    configPath: '/tmp/demo/repo/.smarter-memory/config.json',
    disableFlagPath: '/tmp/demo/repo/.smarter-memory/disabled',
    codexHome: '/tmp/codex',
    daemonStartWaitMs: 10,
  } as any;
  const app = new TuiApp({ cfg, cwd: '/tmp/demo/repo', version: '0.2.2', color: false });
  const st = app.state;
  st.screen = 'main';
  st.catalog = [
    { page: 'nav', title: '导航', description: '', fields: [], count: 0 },
    { page: 'convention', title: '约定', description: '', fields: [], count: 0 },
  ];
  st.items = [];
  st.itemsLoaded = true;
  st.jobsLoaded = true;
  const press = (name: string, str?: string) => (app as any).onKeypress(str ?? name, { name });

  // Moving in the tree switches the memory page filter, selection stays on nav.
  press('down');
  assert.equal(st.section, 'memory');
  assert.equal(st.pageFilter, 'nav');
  press('up');
  assert.equal(st.pageFilter, 'all');
  // Tab flips focus; '?' opens help and any key closes it.
  press('tab');
  assert.equal(st.focus, 'main');
  (press as any)('?', '?');
  assert.equal(st.showHelp, true);
  press('escape');
  assert.equal(st.showHelp, false);
  // '/' opens the filter input; typing then Esc cancels without running a search.
  press('/', '/');
  assert.equal(st.input?.mode, 'filter');
  press('a', 'a');
  press('c', 'c');
  assert.equal(st.input?.value, 'ac');
  press('escape');
  assert.equal(st.input, null);
  assert.equal(st.filter, '');
  // Esc from the list pane returns focus to nav, second Esc quits.
  press('escape');
  assert.equal(st.focus, 'nav');
  // Collapse the memory subtree with ←, expand with →.
  press('left');
  assert.equal(st.memoryExpanded, false);
  press('right');
  assert.equal(st.memoryExpanded, true);
});