import { describeCodexProvider } from '../codex-config';
import type { DoctorCheck } from '../doctor';
import { CATEGORIES, CATEGORY_META, Category, ItemRecord, RevisionRecord } from '../types';
import {
  categoryCounts,
  clampIndex,
  itemTitleLine,
  protectionLabel,
  relativeTime,
  visibleMemoryItems,
} from './selectors';
import {
  CODES,
  displayWidth,
  padEndWidth,
  padStartWidth,
  paint,
  sanitize,
  truncateToWidth,
  wrapText,
} from './text';
import { MAINTENANCE_ACTIONS, TAB_LABELS, UiState, Tab } from './types';

type Tone = 'normal' | 'dim' | 'bold' | 'cyan' | 'green' | 'yellow' | 'red' | 'magenta' | 'inverse' | 'boldCyan' | 'boldGreen';

interface Line {
  text: string;
  tone?: Tone;
}

const TONE_CODES: Record<Tone, string> = {
  normal: '',
  dim: CODES.dim,
  bold: CODES.bold,
  cyan: CODES.cyan,
  green: CODES.green,
  yellow: CODES.yellow,
  red: CODES.red,
  magenta: CODES.magenta,
  inverse: CODES.inverse,
  boldCyan: `${CODES.bold};${CODES.cyan}`,
  boldGreen: `${CODES.bold};${CODES.green}`,
};

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function fitLine(line: Line, width: number): string {
  const clean = sanitize(line.text).replace(/\t/g, '  ').replace(/\n/g, ' ');
  const truncated = truncateToWidth(clean, width);
  const padded = padEndWidth(truncated, width);
  return paint(padded, TONE_CODES[line.tone ?? 'normal'], true);
}

function applyColor(state: UiState, lines: string[]): string[] {
  if (state.color) return lines;
  // strip ANSI emitted by paint(true)
  return lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
}

function compose(state: UiState, header: Line[], body: Line[], footer: Line[], width: number, height: number): string[] {
  const bodyRows = Math.max(1, height - header.length - footer.length);
  const bodyTrim = body.slice(0, bodyRows);
  while (bodyTrim.length < bodyRows) bodyTrim.push({ text: '' });
  const all = [...header, ...bodyTrim, ...footer].slice(0, height);
  while (all.length < height) all.push({ text: '' });
  return applyColor(state, all.map((l) => fitLine(l, width)));
}

function inputValue(value: string, cursor: number): string {
  const c = Math.max(0, Math.min(value.length, cursor));
  return `${value.slice(0, c)}▏${value.slice(c)}`;
}

function wrapLines(text: string, width: number, prefix = '', tone?: Tone): Line[] {
  const prefixW = displayWidth(prefix);
  const wrapped = wrapText(text, Math.max(8, width - prefixW));
  return wrapped.map((l, i) => ({ text: (i === 0 ? prefix : ' '.repeat(prefixW)) + l, tone }));
}

function truncateOne(text: string, width: number): string {
  return truncateToWidth(text.replace(/\n/g, ' '), width);
}

function projectLabel(state: UiState): string {
  const matched = state.status?.projects.find((p) => p.roots.some((r) => state.cwd === r || state.cwd.startsWith(r.replace(/\/$/, '') + '/')));
  if (matched) return matched.name;
  if (state.onboarding.plan?.project.name) return state.onboarding.plan.project.name;
  if (state.onboarding.status?.current_project?.name) return state.onboarding.status.current_project.name;
  const parts = state.cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] || state.cwd;
}

function currentStatusProject(state: UiState) {
  return state.status?.projects.find(
    (p) => p.roots.some((r) => state.cwd === r || state.cwd.startsWith(r.replace(/\/$/, '') + '/')) || p.name === projectLabel(state),
  );
}

function footerHints(state: UiState, hints: string): Line[] {
  const toast: Line = state.toast
    ? {
        text: state.toast.text,
        tone:
          state.toast.level === 'error'
            ? 'red'
            : state.toast.level === 'warn'
              ? 'yellow'
              : state.toast.level === 'ok'
                ? 'green'
                : 'cyan',
      }
    : { text: '' };
  return [toast, { text: ` ${hints}`, tone: 'dim' }];
}

// ------------------------------------------------------------------ main

function tabLine(state: UiState): string {
  return TAB_LABELS.map((t) => (state.tab === t.id ? `▸[${t.key} ${t.label}]` : ` [${t.key} ${t.label}]`)).join(' ');
}

function currentTab(state: UiState): Tab {
  return state.tab;
}

export function renderScreen(state: UiState, cols: number, rows: number): string[] {
  const width = Math.max(20, cols);
  const height = Math.max(6, rows);
  if (cols < 50 || rows < 14) {
    const msg = [
      '终端窗口太小，请放大窗口（建议至少 80×24）。',
      `当前：${cols}×${rows}`,
      '按 q 退出。',
    ];
    return msg.slice(0, height).map((m) => padEndWidth(truncateToWidth(m, width), width));
  }
  if (state.screen === 'onboarding') return renderOnboarding(state, width, height);
  return renderMain(state, width, height);
}

function renderMain(state: UiState, width: number, height: number): string[] {
  const daemonText = state.status ? `running(pid ${state.status.daemon.pid})` : 'lazy / offline';
  const llmText = state.status?.llm?.provider
    ? `${state.status.llm.mode} · ${state.status.llm.provider.providerId}`
    : state.status?.llm?.mode || 'codex';
  const header: Line[] = [
    {
      text: `◆ Smarter Memory v${state.version}  │ 项目 ${projectLabel(state)}  │ daemon ${daemonText}  │ LLM ${llmText}`,
      tone: 'boldCyan',
    },
    { text: tabLine(state), tone: 'normal' },
  ];
  const footer = footerHints(state, mainHints(state));
  const bodyRows = Math.max(1, height - header.length - footer.length);
  let body: Line[];
  if (state.showHelp) body = helpBody(state, width);
  else if (currentTab(state) === 'overview') body = overviewBody(state, width);
  else if (currentTab(state) === 'memory') body = memoryBody(state, width, bodyRows);
  else if (currentTab(state) === 'search') body = searchBody(state, width, bodyRows);
  else if (currentTab(state) === 'status') body = statusBody(state, width);
  else body = maintenanceBody(state, width);
  return compose(state, header, body, footer, width, height);
}

function mainHints(state: UiState): string {
  if (state.showHelp) return '任意键 / Esc 关闭帮助';
  if (state.form.mode === 'filter') return '输入过滤词 · Enter 应用 · Esc 取消';
  if (state.form.mode === 'edit_title') return '输入标题 · Enter 下一步 · Esc 取消';
  if (state.form.mode === 'edit_content') return '输入正文（Enter 换行）· Ctrl+S 下一步 · Esc 取消';
  if (state.form.mode === 'edit_reason') return '输入修改原因（必填）· Enter 保存 · Esc 取消';
  if (state.form.mode === 'invalidate_reason') return '输入作废原因（必填）· Enter 确认作废 · Esc 取消';
  if (state.form.mode === 'search_input') return '输入查询词 · Enter 检索 · Esc 取消';
  if (state.form.mode === 'maintenance_confirm') return `输入 ${state.form.action === 'clear' ? 'yes' : '确认'} 并 Enter · Esc 取消`;
  if (state.detail) return 'e 编辑 · i 作废 · s 同步 Markdown · b/Esc 返回 · 1-5 切换 · ? 帮助 · q 退出';
  if (state.tab === 'memory') return '↑↓ 选择 · Enter 查看 · Tab 切换分类 · a 含已作废 · / 过滤 · s 同步 · r 刷新 · Esc 返回';
  if (state.tab === 'search') return 'Enter 检索 · ↑↓ 选择结果 · / 修改查询 · Enter 查看详情 · 1-5 切换 · q 退出';
  if (state.tab === 'status') return 'r 刷新 · 1-5 切换 · ? 帮助 · q 退出';
  if (state.tab === 'maintenance') return '↑↓ 选择 · Enter 执行 · r 刷新 · 1-5 切换 · q 退出';
  return '1-5 切换页面 · 2 浏览记忆 · 3 深查检索 · ? 帮助 · q 退出';
}

function line(text: string, tone?: Tone): Line {
  return { text, tone };
}

function section(title: string): Line {
  return { text: `── ${title} ${'─'.repeat(60)}`, tone: 'cyan' };
}

function overviewBody(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(line('Smarter Memory · 给 Codex 的本地业务记忆层', 'bold'));
  out.push(...wrapLines('把 Codex 会话里值得留下的项目事实，压成四类可编辑记忆；会话中按需轻推/深查，写入全程可溯源，agent 或人纠正过的结论不会被自动沉淀回滚。', width, '', 'normal'));
  out.push(line(''));
  out.push(section('四类记忆'));
  const counts = categoryCounts(state.items);
  for (const c of CATEGORIES) {
    const meta = CATEGORY_META[c];
    const n = counts[c] ?? { active: 0, invalidated: 0 };
    const text = `${meta.index} ${meta.shortLabel} ${meta.id.padEnd(10)} ${meta.title}`;
    const tail = `active ${n.active}${n.invalidated ? ` · invalidated ${n.invalidated}` : ''}`;
    const leftW = 42;
    out.push(line(`  ${padEndWidth(truncateToWidth(text, leftW), leftW)}${tail}`));
  }
  out.push(line(''));
  out.push(section('工作方式'));
  out.push(...wrapLines('读路径：5 个 0-LLM Hook 轻推（预算 10–25 ms，fail-open）+ MCP memory_search 三段深查（短路优先，必要时 Judge 精排）。', width, '  '));
  out.push(...wrapLines('写路径：Stop 异步入队 → Stage1 确定性压缩 → 四类局部 DAG（extract → 条件 reconcile）→ 防回滚守卫 → SQLite 真源 + 4 个 Markdown 视图。', width, '  '));
  out.push(line(''));
  out.push(section('当前项目'));
  const proj = currentStatusProject(state);
  const countsAll = proj?.counts ?? {};
  const active = Object.values(countsAll).reduce((a, c) => a + c.active, 0);
  const invalidated = Object.values(countsAll).reduce((a, c) => a + c.invalidated, 0);
  const protectedN = state.items.filter((i) => i.status === 'active' && i.protection >= 1).length;
  const revisions = state.status?.totals.revisions ?? 0;
  out.push(line(`  项目：${projectLabel(state)}  (${state.cwd})`));
  out.push(line(`  记忆：active ${active} · 受保护 ${protectedN} · 已作废 ${invalidated} · 修订 ${revisions}`));
  const ob = state.onboarding.status;
  const coldLine = ob?.completed
    ? `已完成（${String(ob.completed_at || '').slice(0, 16).replace('T', ' ')}）· 冷启只属于首次引导，不会重复运行`
    : '尚未完成（首次引导时执行一次）';
  out.push(line(`  引导 / 冷启：${coldLine}`));
  const mdDir = proj?.markdown_files?.[0]?.replace(/\/[^/]+$/, '');
  if (mdDir) out.push(line(`  Markdown 视图：${mdDir}`));
  out.push(line(''));
  out.push(line('快捷入口： 2 浏览与管理记忆 · 3 深查检索 · 4 状态与计量 · 5 维护 · ? 帮助 · q 退出', 'cyan'));
  if (active === 0) {
    out.push(...wrapLines('当前项目还没有记忆。用一次 Codex 会话，结束后 Stop Hook 会自动沉淀；也可以进入 5 维护 →「重新运行首次引导」对当前项目补一次冷启。', width, '提示：', 'yellow'));
  }
  return out;
}

function memoryBody(state: UiState, width: number, bodyRows: number): Line[] {
  if (state.detail) return memoryDetailBody(state, width);
  if (state.memoryLoading) return [line('加载记忆…', 'dim')];
  const out: Line[] = [];
  if (state.memoryError) out.push(line(`加载失败：${state.memoryError}`, 'red'));
  const list = visibleMemoryItems(state);
  const counts = categoryCounts(state.items);
  const total = state.items.filter((i) => state.showInvalidated || i.status === 'active').length;
  const catTabs = [
    `all:${state.items.filter((i) => (state.showInvalidated || i.status === 'active') && (state.filter ? `${i.title}\n${i.content}\n${i.id}`.toLowerCase().includes(state.filter.toLowerCase()) : true)).length}`,
    ...CATEGORIES.map((c) => `${c}:${(counts[c]?.active ?? 0) + (state.showInvalidated ? counts[c]?.invalidated ?? 0 : 0)}`),
  ];
  const tabText = ['all', ...CATEGORIES]
    .map((c) => {
      const label = c === 'all' ? '全部' : CATEGORY_META[c as Category].shortLabel;
      const n = catTabs.find((t) => t.startsWith(`${c}:`))?.split(':')[1] ?? '0';
      return `${state.category === c ? '▸' : ' '}${label}(${n})`;
    })
    .join('  ');
  out.push(line(`分类： ${tabText}    ${state.showInvalidated ? '含已作废' : '仅有效'} · 当前显示 ${list.length}/${total} 条`, 'bold'));
  if (state.form.mode === 'filter' || state.filter) {
    const f = state.form.mode === 'filter' ? inputValue(state.form.value, state.form.cursor) : state.filter;
    out.push(line(`过滤：${f}${state.form.mode === 'filter' ? '  （Enter 应用 · Esc 取消）' : '  （/ 修改）'}`, state.form.mode === 'filter' ? 'cyan' : 'dim'));
  } else {
    out.push(line('按 / 可过滤标题 / 正文，Tab 切换分类，a 切换是否显示已作废。', 'dim'));
  }
  out.push(line(''));
  const available = Math.max(1, bodyRows - out.length);
  if (!list.length) {
    out.push(...wrapLines('当前筛选条件下没有记忆。', width, ''));
    out.push(...wrapLines('新记忆来自会话结束后的 Stop Hook 自动沉淀；也可在「5 维护」中重新运行引导做一次冷启。', width, '  ', 'dim'));
    return out;
  }
  const sel = clampIndex(state.listIndex, list.length);
  const start = Math.max(0, Math.min(sel - Math.floor(available / 2), list.length - available));
  const slice = list.slice(start, start + available);
  slice.forEach((it, i) => {
    const idx = start + i;
    const isSel = idx === sel;
    const badge = `[${CATEGORY_META[it.category].shortLabel}]`;
    const title = truncateToWidth(itemTitleLine(it), Math.max(16, width - 28));
    const tail = `${it.protection >= 2 ? 'L2' : it.protection === 1 ? 'L1' : 'L0'} · ${relativeTime(it.updated_at)}`;
    const text = `${isSel ? '▸ ' : '  '}${badge} ${padEndWidth(title, Math.max(16, width - 28))} ${padStartWidth(tail, 10)}`;
    out.push(line(text, isSel ? 'inverse' : it.status === 'invalidated' ? 'dim' : undefined));
  });
  if (list.length > available) out.push(line(`  … 共 ${list.length} 条，当前显示第 ${start + 1}-${start + slice.length} 条`, 'dim'));
  return out;
}

function memoryDetailBody(state: UiState, width: number): Line[] {
  const detail = state.detail!;
  const it = detail.item;
  const out: Line[] = [];
  out.push(line(`[${CATEGORY_META[it.category].title}] ${it.title}`, 'bold'));
  out.push(
    line(
      `状态 ${it.status} · 保护 ${it.protection}（${protectionLabel(it.protection)}）· v${it.version} · 更新 ${relativeTime(it.updated_at)} · 使用 ${it.use_count} 次`,
      'dim',
    ),
  );
  out.push(line(`ID ${it.id}`, 'dim'));
  out.push(line(''));
  out.push(...wrapLines(it.content || '（空）', width, '正文: ', 'normal'));
  const trig = it.triggers || {};
  const trigParts: string[] = [];
  if (trig.paths?.length) trigParts.push(`paths=${trig.paths.join(', ')}`);
  if (trig.commands?.length) trigParts.push(`commands=${trig.commands.join(', ')}`);
  if (trig.keywords?.length) trigParts.push(`keywords=${trig.keywords.join(', ')}`);
  if (trig.error_fingerprints?.length) trigParts.push(`errors=${trig.error_fingerprints.join(', ')}`);
  if (trigParts.length) out.push(...wrapLines(trigParts.join(' · '), width, '触发: ', 'dim'));
  out.push(line(''));
  const revisions: RevisionRecord[] = detail.revisions || [];
  out.push(line(`溯源（${revisions.length} 条 revisions）`, 'cyan'));
  const shown = revisions.slice(0, 6);
  for (const r of shown) {
    const reason = r.reason ? ` — ${r.reason}` : '';
    out.push(line(`  #${r.id} ${r.action} · source=${r.source}${r.session_id ? ` · session=${r.session_id}` : ''} · ${relativeTime(r.created_at)}${reason}`, 'dim'));
  }
  if (revisions.length > shown.length) out.push(line(`  … 其余 ${revisions.length - shown.length} 条可用 ` + '`smarter-memory show <id>` 查看', 'dim'));
  const markdownPath = state.status?.projects
    .flatMap((p) => p.markdown_files)
    .find((f) => f.endsWith(CATEGORY_META[it.category].file));
  out.push(line(`Markdown：${markdownPath || `${state.cwd}（未同步）`}`, 'dim'));
  out.push(line(''));

  if (state.form.mode === 'edit_title') {
    out.push(section('编辑标题'));
    out.push(line(`标题: ${inputValue(state.form.title, state.form.cursor)}`, 'cyan'));
  } else if (state.form.mode === 'edit_content') {
    out.push(section('编辑正文（Enter 换行 · Ctrl+S 下一步）'));
    const body = `${state.form.content.slice(0, state.form.cursor)}▏${state.form.content.slice(state.form.cursor)}`;
    out.push(...wrapLines(body, width, ''));
  } else if (state.form.mode === 'edit_reason' || state.form.mode === 'invalidate_reason') {
    out.push(section(state.form.mode === 'edit_reason' ? '修改原因' : '作废原因'));
    out.push(line(`${inputValue(state.form.value, state.form.cursor)}`, 'cyan'));
  } else if (it.status === 'invalidated') {
    out.push(line('该条目已作废，不会被自动沉淀复活。', 'yellow'));
  } else {
    out.push(line('按 e 编辑（人工修改会锁定 protection=2）· i 作废 · s 同步 Markdown · b/Esc 返回', 'dim'));
  }
  return out;
}

function strategyLabel(s: string): string {
  if (s === 'short_circuit') return 'short_circuit（0-LLM 短路）';
  if (s === 'judge') return 'judge（LLM 精排）';
  if (s === 'judge_fallback') return 'judge_fallback（Judge 失败 → 保留词法序）';
  return 'empty（无候选）';
}

function searchBody(state: UiState, width: number, bodyRows: number): Line[] {
  const out: Line[] = [];
  out.push(...wrapLines('按需深查：分类路由 → 词法打分 → 候选唯一/分差 2 倍直接短路（0-LLM），否则 Judge 精排（相关性阈值 0.35）。', width));
  out.push(line(''));
  if (state.form.mode === 'search_input') {
    out.push(line(`查询: ${inputValue(state.form.value, state.form.cursor)}`, 'cyan'));
    out.push(line('（Enter 开始检索 · Esc 取消）', 'dim'));
  } else if (state.search.query) {
    out.push(line(`查询: ${state.search.query}    （按 / 修改查询）`, 'bold'));
  } else {
    out.push(line('查询: （按 Enter 或 / 输入查询词）', 'dim'));
  }
  if (state.search.loading) out.push(line('检索中…', 'yellow'));
  if (state.search.error) out.push(line(`检索失败：${state.search.error}`, 'red'));
  const res = state.search.result;
  if (!res && !state.search.loading) {
    out.push(line(''));
    out.push(line('示例：订单状态怎么流转？ / pnpm test 失败 / 数据层边界约定', 'dim'));
    return out;
  }
  if (res) {
    out.push(
      line(
        `strategy=${strategyLabel(res.strategy)} · 路由=${res.routed_categories.join(',') || '-'} · 候选=${res.candidate_count} · 命中=${res.result_count} · 精排=${res.reranked ? 'yes' : 'no'} · tokens=${res.tokens.input}/${res.tokens.output} · 延迟=${res.latency_ms}ms`,
        'dim',
      ),
    );
    out.push(line(''));
    if (!res.items.length) {
      out.push(...wrapLines('无相关记忆。可以换个说法，或在「2 记忆」里直接浏览现有条目。', width));
      return out;
    }
    const available = Math.max(4, bodyRows - out.length - 1);
    const perItem = available >= 8 ? 3 : 2;
    const win = Math.max(1, Math.floor(available / perItem));
    const sel = clampIndex(state.search.selectedIndex, res.items.length);
    const start = Math.max(0, Math.min(sel - Math.floor(win / 2), res.items.length - win));
    res.items.slice(start, start + win).forEach((it, i) => {
      const idx = start + i;
      const isSel = idx === sel;
      const meta = CATEGORY_META[it.category];
      const rel = it.relevance !== undefined ? ` rel=${it.relevance.toFixed(2)}` : '';
      out.push(line(`${isSel ? '▸' : ' '} [${meta.shortLabel}] ${it.title}  (score=${it.score}${rel})`, isSel ? 'inverse' : 'bold'));
      if (perItem >= 2) out.push(...wrapLines(truncateOne(it.content, Math.max(30, width - 8)), width, '    ', 'dim'));
      if (perItem >= 3) {
        const src = it.sources?.[0];
        out.push(line(`    来源：${src ? `${src.source}${src.session_id ? ` session=${src.session_id}` : ''} @ ${relativeTime(src.created_at)}` : '-'}`, 'dim'));
      }
    });
    if (res.items.length > win) out.push(line(`  … 共 ${res.items.length} 条`, 'dim'));
  }
  return out;
}

function checkTone(status: DoctorCheck['status']): Tone {
  return status === 'PASS' ? 'green' : status === 'FAIL' ? 'red' : 'yellow';
}

function statusBody(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  if (state.statusError) out.push(line(`状态获取失败：${state.statusError}`, 'red'));
  const s = state.status;
  out.push(section('守护进程'));
  if (s) {
    out.push(line(`  pid=${s.daemon.pid} · uptime=${Math.round(s.daemon.uptime_ms / 1000)}s · 队列=${s.daemon.queued_jobs} · 处理中=${s.daemon.running ? 'yes' : 'no'} · 空闲退出=${s.daemon.idle_timeout_ms}ms`));
  } else {
    out.push(line('  daemon 尚未连接（首次访问会懒启动）。', 'dim'));
  }
  out.push(section('LLM 通道（本地 Codex 配置 provider）'));
  if (s?.llm) {
    out.push(line(`  mode=${s.llm.mode} · codex=${s.llm.codex_bin || 'codex'} · CODEX_HOME=${s.llm.codex_home || '-'}`));
    const p = s.llm.provider;
    if (p) {
      out.push(line(`  ${describeCodexProvider(p)}`));
      out.push(line(`  config=${p.configExists ? p.configPath : '未找到（使用 Codex 默认 openai provider）'} · ready=${p.ready ? 'yes' : 'no'}`, p.ready ? 'green' : 'yellow'));
    }
  } else {
    out.push(line('  （未加载状态，按 r 刷新）', 'dim'));
  }
  out.push(section('环境自检'));
  if (state.checksLoaded && state.checks.length) {
    for (const c of state.checks) {
      const text = `[${c.status}] ${c.name.padEnd(14)} ${c.detail}`;
      out.push(...wrapLines(text, width, '  ', checkTone(c.status)));
    }
  } else {
    out.push(line('  自检结果尚未加载（进入本页会自动检查，或按 r 刷新）。', 'dim'));
  }
  out.push(section('项目与计量'));
  if (s) {
    const proj = currentStatusProject(state);
    if (proj) {
      const counts = CATEGORIES.map((c) => `${CATEGORY_META[c].shortLabel} ${(proj.counts[c]?.active ?? 0)}/${(proj.counts[c]?.invalidated ?? 0)}`).join(' · ');
      out.push(...wrapLines(`  ${proj.name}: ${counts}`, width));
      if (proj.markdown_files.length) out.push(...wrapLines(`  Markdown: ${proj.markdown_files[0].replace(/\/[^/]+$/, '')}/`, width, '  ', 'dim'));
    }
    const m = s.metrics;
    out.push(line(`  totals: active=${s.totals.active} invalidated=${s.totals.invalidated} revisions=${s.totals.revisions}`));
    out.push(
      ...wrapLines(
        `  llm_calls=${m.llm_calls} tokens=${m.llm_tokens_in}/${m.llm_tokens_out} · hooks=${m.hooks}(hits=${m.hook_hits}) · searches=${m.searches} · deposits=${m.deposits}(skipped=${m.deposit_skipped}) · mutations=${m.mutations} · markdown_human_edits=${m.markdown_human_edits} · job_errors=${m.job_errors}`,
        width,
      ),
    );
  } else {
    out.push(line('  （无数据）', 'dim'));
  }
  return out;
}

function maintenanceBody(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(...wrapLines('维护操作。冷启属于首次引导的一次性过程；如需对当前项目重新冷启，用「重新运行首次引导」（只重置引导标记，不清记忆）。', width, '', 'normal'));
  out.push(line(''));
  MAINTENANCE_ACTIONS.forEach((a, i) => {
    const sel = i === state.maintenanceIndex;
    const prefix = sel ? '▸ ' : '  ';
    out.push(line(`${prefix}${i + 1}. ${a.label}${a.danger ? '  ⚠ 危险' : ''}`, sel ? 'inverse' : 'normal'));
    out.push(...wrapLines(a.desc, width, '      ', 'dim'));
  });
  out.push(line(''));
  if (state.form.mode === 'maintenance_confirm') {
    const expected = state.form.action === 'clear' ? 'yes' : '确认';
    out.push(line(`确认操作「${state.form.reason}」：请输入 ${expected} 后按 Enter（Esc 取消）`, 'red'));
    out.push(line(`> ${inputValue(state.form.value, state.form.cursor)}`, 'cyan'));
  }
  out.push(section('数据目录'));
  out.push(line(`  当前项目目录: ${state.cwd}`, 'dim'));
  out.push(line(`  CODEX_HOME: ${state.status?.llm?.codex_home || '-'}`, 'dim'));
  const proj = currentStatusProject(state);
  if (proj?.markdown_files?.[0]) out.push(line(`  Markdown 目录: ${proj.markdown_files[0].replace(/\/[^/]+$/, '')}/`, 'dim'));
  return out;
}

function helpBody(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(line('帮助 · 快捷键与概念', 'bold'));
  out.push(section('全局'));
  out.push(...wrapLines('1 概览 · 2 记忆 · 3 检索 · 4 状态与计量 · 5 维护 · ? 帮助 · q / Ctrl+C 退出', width, '  '));
  out.push(section('记忆浏览与详情'));
  out.push(...wrapLines('列表：↑↓ 选择 · Enter 查看 · Tab 切换分类 · a 显示/隐藏已作废 · / 过滤 · s 同步 Markdown · r 刷新', width, '  '));
  out.push(...wrapLines('详情：e 编辑（人工修改 → protection=2 锁定）· i 作废（不可被自动沉淀复活）· s 同步 Markdown · b/Esc 返回', width, '  '));
  out.push(section('检索'));
  out.push(...wrapLines('输入查询词 Enter 深查；↑↓ 选择结果，Enter 查看详情，/ 修改查询。', width, '  '));
  out.push(section('关键概念'));
  out.push(...wrapLines('四类记忆：导航 nav / 约定 convention / 避坑 pitfall / 动态 recent（均按项目隔离）。', width, '  '));
  out.push(...wrapLines('protection 0=自动沉淀，1=agent 纠偏，2=人工（Markdown 手改或 CLI/TUI 修改），只升不降。', width, '  '));
  out.push(...wrapLines('冷启 = 首次引导中的一次性过程：只把最近 k 个历史会话批量沉淀一次；之后每次 Codex 会话结束由 Stop Hook 异步增量沉淀。', width, '  '));
  out.push(...wrapLines('Read path：5 个 0-LLM Hook 轻推 + MCP memory_search 深查；Write path：Stop → Stage1 → 四类局部 DAG → 防回滚守卫。', width, '  '));
  return out;
}

// ------------------------------------------------------------ onboarding

function onboardingHints(state: UiState): string {
  const step = state.onboarding.step;
  if (state.onboarding.editingCwd) return '输入项目目录路径 · Enter 确认 · Esc 取消';
  if (step === 'welcome') return 'Enter 开始环境检查 · Esc / q 退出';
  if (step === 'checks') return state.onboarding.installing ? '正在安装 hooks、MCP 与 skill…' : 'i 安装/修复 hooks、MCP 与 skill · r 重新检查 · Enter 继续 · Esc 退出';
  if (step === 'project') return state.onboarding.running ? '正在冷启…' : '←/→ 调整会话数 · e 修改项目目录 · Enter 开始冷启 · s 跳过冷启 · Esc 退出';
  if (step === 'running') return '正在冷启，请稍候…（Ctrl+C 退出）';
  if (step === 'result') return 'Enter 完成引导并进入主界面';
  return 'r 重试冷启 · s 跳过冷启并完成引导 · Esc 退出';
}

function renderOnboarding(state: UiState, width: number, height: number): string[] {
  const step = state.onboarding.step;
  const stepLabel: Record<string, string> = {
    welcome: '1/4 欢迎与产品概述',
    checks: '2/4 环境检查',
    project: '3/4 选择项目与冷启范围',
    running: '3/4 正在冷启',
    result: '4/4 完成',
    error: '3/4 冷启失败',
  };
  const header: Line[] = [
    {
      text: `◆ Smarter Memory v${state.version} · 首次引导     ${stepLabel[step] || ''}`,
      tone: 'boldCyan',
    },
    { text: '  步骤： [1 欢迎] → [2 环境] → [3 项目与冷启] → [4 完成]', tone: 'dim' },
  ];
  const footer = footerHints(state, onboardingHints(state));
  const bodyRows = Math.max(1, height - header.length - footer.length);
  let body: Line[];
  if (step === 'welcome') body = onboardingWelcome(state, width);
  else if (step === 'checks') body = onboardingChecks(state, width);
  else if (step === 'project') body = onboardingProject(state, width);
  else if (step === 'running') body = onboardingRunning(state, width);
  else if (step === 'result') body = onboardingResult(state, width);
  else body = onboardingError(state, width);
  return compose(state, header, body.slice(0, bodyRows), footer, width, height);
}

function onboardingWelcome(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(line('欢迎使用 Smarter Memory', 'bold'));
  out.push(...wrapLines('它是给 Codex 的本地业务记忆层：把会话里值得留下的项目事实，沉淀成四类可编辑记忆；之后 Codex 会话会按需轻推或深查，写入全程可溯源、纠正永不回滚。', width));
  out.push(line(''));
  out.push(section('为什么冷启只在这里做一次'));
  out.push(
    ...wrapLines('冷启是「引导过程中的一次性过程」：首次安装后，在这里把最近几个历史会话批量沉淀一次，让记忆从第 0 天就有内容；此后每次 Codex 会话结束时，Stop Hook 会自动异步增量沉淀，不再需要手动冷启。', width, '  ', 'cyan'),
  );
  out.push(line(''));
  out.push(section('四类记忆'));
  for (const c of CATEGORIES) {
    const m = CATEGORY_META[c];
    out.push(...wrapLines(`${m.index} ${m.shortLabel}（${m.id}）— ${m.goal}`, width, '  '));
  }
  out.push(line(''));
  out.push(...wrapLines('接下来会依次：环境检查 → 选择项目与冷启会话数 → 执行一次冷启 → 进入主界面（概览 / 记忆 / 检索 / 状态 / 维护）。', width, '', 'dim'));
  return out;
}

function onboardingChecks(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(...wrapLines('先确认环境与安装状态。WARN 项通常不阻塞；hooks / MCP / skill 未安装时可按 i 自动安装（精确可逆）。', width));
  out.push(line(''));
  if (!state.checksLoaded && !state.onboarding.installing) {
    out.push(line('正在检查环境…', 'yellow'));
    return out;
  }
  if (state.onboarding.installing) out.push(line('正在安装 hooks、MCP 与 Codex skill…', 'yellow'));
  for (const c of state.checks) {
    out.push(...wrapLines(`[${c.status}] ${c.name.padEnd(14)} ${c.detail}`, width, '  ', checkTone(c.status)));
  }
  const hooks = state.checks.find((c) => c.name === 'hooks');
  const mcp = state.checks.find((c) => c.name === 'mcp');
  const skill = state.checks.find((c) => c.name === 'skill');
  if (hooks && mcp && skill && (hooks.status !== 'PASS' || mcp.status !== 'PASS' || skill.status !== 'PASS')) {
    out.push(line(''));
    out.push(...wrapLines('检测到 hooks、MCP 或 skill 尚未安装：按 i 安装/修复；若想稍后处理，可直接 Enter 继续（Hook 未安装时不会自动轻推/沉淀）。', width, '', 'yellow'));
  }
  const fails = state.checks.filter((c) => c.status === 'FAIL');
  if (fails.length) {
    out.push(line(''));
    out.push(...wrapLines(`有 ${fails.length} 项 FAIL 需要先处理：${fails.map((f) => f.name).join(', ')}`, width, '', 'red'));
  }
  return out;
}

function onboardingProject(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  const ob = state.onboarding;
  if (ob.editingCwd) {
    out.push(line(`项目目录: ${inputValue(ob.cwdInput, ob.cwdCursor)}`, 'cyan'));
    out.push(line('（Enter 重新扫描最近会话 · Esc 取消）', 'dim'));
    out.push(line(''));
  } else {
    out.push(line(`项目目录: ${ob.cwdInput || state.cwd}    （按 e 修改）`, 'bold'));
  }
  if (ob.plan) {
    const p = ob.plan;
    out.push(line(`项目: ${p.project.name} (${p.project.project_key})${p.project.roots.length ? ` · roots=${p.project.roots.join(', ')}` : ''}`, 'dim'));
    const pending = p.sessions.filter((s) => !s.already_deposited).length;
    out.push(line(`已有记忆: active ${p.existing_active} · invalidated ${p.existing_invalidated}`, 'dim'));
    out.push(line(`冷启会话数: ${ob.k} 个最近会话（按 ←/→ 调整，1–20）`, 'cyan'));
    out.push(line(''));
    out.push(section('最近会话'));
    if (!p.sessions.length) {
      out.push(line('  没有找到属于该项目的 Codex 历史会话。', 'yellow'));
      out.push(...wrapLines('可以按 s 跳过冷启直接完成引导（之后的 Codex 会话会自动沉淀），或按 e 修改目录后重试。', width, '  ', 'dim'));
    } else {
      out.push(line(`  找到 ${p.sessions.length} 个会话：将处理 ${pending} 个，已沉淀 ${p.sessions.length - pending} 个（跳过）`));
      p.sessions.slice(0, 6).forEach((s) => {
        out.push(line(`  · ${s.session_id}  ${s.already_deposited ? '[已沉淀]' : '[待处理]'}  ${s.cwd || ''}`, 'dim'));
      });
      if (p.sessions.length > 6) out.push(line(`  … 其余 ${p.sessions.length - 6} 个`, 'dim'));
    }
    out.push(line(''));
    if (p.existing_active > 0) {
      out.push(...wrapLines('该目录已有记忆：冷启是幂等的（已沉淀会话会跳过），重复执行只会补齐缺失内容；若不想现在执行可按 s 跳过。', width, '', 'yellow'));
    }
  } else {
    out.push(line('正在扫描最近会话…', 'yellow'));
  }
  if (ob.error) out.push(line(`错误：${ob.error}`, 'red'));
  return out;
}

function onboardingRunning(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  const frame = SPINNER[state.onboarding.spinner % SPINNER.length];
  out.push(line(`${frame} 正在冷启：压缩会话 → 四类局部 DAG → 防回滚守卫落库…`, 'yellow'));
  out.push(line(''));
  out.push(line(`项目: ${state.onboarding.plan?.project.name || projectLabel(state)} (${state.onboarding.cwdInput || state.cwd})`));
  out.push(line(`范围: 最近 ${state.onboarding.k} 个 Codex 会话`));
  out.push(line(`LLM: ${state.status?.llm?.mode || 'codex'} · provider=${state.status?.llm?.provider?.providerId || '本地 Codex 配置'}`));
  out.push(line(''));
  out.push(...wrapLines('首次真实 provider 调用可能需要数十秒；Stage1 会先在本地压缩掉大部分噪声，只有检测到类别信号的类别才会调用 LLM。', width, '', 'dim'));
  return out;
}

function onboardingResult(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  const r = state.onboarding.result;
  if (!r) return [line('（没有冷启结果）', 'dim')];
  out.push(line('✓ 引导完成：冷启已作为一次性过程执行完毕', 'boldGreen'));
  out.push(line(''));
  out.push(line(`项目: ${r.project.name} (${r.project.project_key})`));
  out.push(line(`Sessions: selected=${r.sessions_selected} processed=${r.sessions_processed} skipped=${r.sessions_skipped.length}`));
  for (const s of r.sessions_skipped.slice(0, 4)) out.push(line(`  - skipped ${s.session_id}: ${s.reason}`, 'dim'));
  for (const s of r.stage1.slice(0, 5)) {
    out.push(line(`  stage1 ${s.session_id}: ${s.original_chars} → ${s.kept_chars} chars (reduction ${(s.reduction_ratio * 100).toFixed(1)}%)`, 'dim'));
  }
  out.push(line(''));
  out.push(section('四类局部 DAG 结果'));
  for (const c of r.categories) {
    if (!c.signal_active) {
      out.push(line(`  [${CATEGORY_META[c.category].shortLabel}] 无信号 → skipped（0 LLM）`, 'dim'));
      continue;
    }
    const nodes = c.nodes.map((n) => (n.skipped ? `${n.name}:skip` : `${n.name}(${n.op_count ?? 0} ops)`)).join(' → ');
    out.push(
      ...wrapLines(
        `[${CATEGORY_META[c.category].shortLabel}] ${nodes} | created=${c.applied.created} updated=${c.applied.updated} invalidated=${c.applied.invalidated} skipped=${c.applied.skipped} guards=${c.guards.length} tokens=${c.tokens_in}/${c.tokens_out}`,
        width,
        '  ',
      ),
    );
    for (const g of c.guards) out.push(line(`      guard: ${g}`, 'yellow'));
  }
  const t = r.totals;
  out.push(line(''));
  out.push(line(`Totals: created=${t.created} updated=${t.updated} invalidated=${t.invalidated} skipped=${t.skipped} guards=${t.guards} llm_calls=${t.llm_calls} tokens=${t.tokens_in}/${t.tokens_out}`, 'bold'));
  if (r.note) out.push(line(`Note: ${r.note}`, 'dim'));
  out.push(line(''));
  out.push(...wrapLines('冷启只属于首次引导：之后每次 Codex 会话结束，Stop Hook 会自动异步增量沉淀；如需对当前项目重新冷启，可在「5 维护」重新运行首次引导。', width, '', 'cyan'));
  return out;
}

function onboardingError(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(line('✗ 冷启失败', 'bold'));
  out.push(...wrapLines(state.onboarding.error || '未知错误', width, '  ', 'red'));
  out.push(line(''));
  out.push(...wrapLines('可以按 r 重试，或按 s 跳过冷启并完成引导（不会影响之后的自动沉淀）。', width, '', 'yellow'));
  return out;
}