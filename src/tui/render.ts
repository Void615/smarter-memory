import { describeCodexProvider } from '../codex-config';
import type { DoctorCheck } from '../doctor';
import type { RevisionRecord, SearchHit } from '../types';
import {
  buildNavRows,
  clampIndex,
  navIndexFor,
  pageCounts,
  pageLabel,
  protectionBadge,
  protectionLabel,
  relativeTime,
  visibleItems,
} from './selectors';
import { CODES, displayWidth, padEndWidth, padStartWidth, paint, sanitize, truncateToWidth, wrapText } from './text';
import { OPS_ACTIONS, type RecentJob, type UiState } from './types';

type Tone = 'normal' | 'dim' | 'bold' | 'cyan' | 'green' | 'yellow' | 'red' | 'magenta' | 'inverse' | 'boldCyan' | 'boldGreen' | 'boldYellow';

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
  boldYellow: `${CODES.bold};${CODES.yellow}`,
};

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function line(text: string, tone?: Tone): Line {
  return { text, tone };
}

function fitLine(text: string, tone: Tone, width: number, color: boolean): string {
  const clean = sanitize(text).replace(/\t/g, '  ').replace(/\n/g, ' ');
  const padded = padEndWidth(truncateToWidth(clean, width), width);
  return paint(padded, TONE_CODES[tone], color);
}

function wrapLines(text: string, width: number, prefix = '', tone?: Tone): Line[] {
  const prefixW = displayWidth(prefix);
  const wrapped = wrapText(sanitize(text), Math.max(8, width - prefixW));
  return wrapped.map((l, i) => ({ text: (i === 0 ? prefix : ' '.repeat(prefixW)) + l, tone }));
}

function inputValue(value: string, cursor: number): string {
  const c = Math.max(0, Math.min(value.length, cursor));
  return `${value.slice(0, c)}▏${value.slice(c)}`;
}

function rule(width: number, color: boolean): string {
  return paint('─'.repeat(width), CODES.gray, color);
}

function toastTone(state: UiState): Tone {
  const l = state.toast?.level;
  return l === 'error' ? 'red' : l === 'warn' ? 'yellow' : l === 'ok' ? 'green' : 'cyan';
}

function footerLines(state: UiState, hints: string, width: number): string[] {
  const prompt = state.input?.mode === 'confirm' ? state.input : null;
  const last = prompt
    ? fitLine(` ${prompt.label}（输入 ${prompt.action === 'clear' ? 'yes' : '确认'} 后 Enter）: ${inputValue(prompt.value, prompt.cursor)}`, 'cyan', width, state.color)
    : fitLine(` ${state.toast?.text ?? ''}`, state.toast ? toastTone(state) : 'normal', width, state.color);
  return [fitLine(` ${hints}`, 'dim', width, state.color), last];
}

export function renderScreen(state: UiState, cols: number, rows: number): string[] {
  const width = Math.max(20, cols);
  const height = Math.max(6, rows);
  if (cols < 50 || rows < 14) {
    const msg = ['终端窗口太小，请放大窗口（建议至少 80×24）。', `当前：${cols}×${rows}`, '按 q 退出。'];
    return msg.slice(0, height).map((m) => padEndWidth(truncateToWidth(m, width), width));
  }
  if (state.screen === 'onboarding') return renderOnboarding(state, width, height);
  return renderMain(state, width, height);
}

// ------------------------------------------------------------------ main

function projectLabel(state: UiState): string {
  if (state.status?.project?.name) return state.status.project.name;
  if (state.onboarding.plan?.project.name) return state.onboarding.plan.project.name;
  if (state.onboarding.status?.current_project?.name) return state.onboarding.status.current_project.name;
  const parts = state.cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] || state.cwd;
}

function modalLine(state: UiState): string {
  const llm = state.status?.llm?.provider
    ? `${state.status.llm.mode} · ${state.status.llm.provider.providerId}`
    : state.status?.llm?.mode || 'codex';
  const dot = state.status ? '● 在线' : '○ 未连接';
  return ` ◆ Smarter Memory v${state.version}   ${dot}   ·   项目 ${projectLabel(state)}   ·   LLM ${llm}`;
}

function renderMain(state: UiState, width: number, height: number): string[] {
  const top = fitLine(modalLine(state), 'boldCyan', width, state.color);
  const hr = rule(width, state.color);
  const footer = footerLines(state, mainHints(state), width);
  const bodyH = Math.max(1, height - 4);
  let body: string[];
  if (state.showHelp) {
    body = fitBody(helpLines(state, width), width, bodyH, state.color);
  } else {
    const sw = Math.max(18, Math.min(28, Math.floor(width * 0.24)));
    const rw = Math.max(10, width - sw - 1);
    const left = sidebarLines(state, sw);
    const right = rightPaneLines(state, rw, bodyH);
    body = [];
    for (let i = 0; i < bodyH; i++) {
      const l = left[i] ?? line('');
      const r = right[i] ?? line('');
      body.push(
        fitLine(l.text, l.tone ?? 'normal', sw, state.color) +
          paint('│', CODES.gray, state.color) +
          fitLine(r.text, r.tone ?? 'normal', rw, state.color),
      );
    }
  }
  return [top, hr, ...body, hr, ...footer].slice(0, height);
}

function fitBody(lines: Line[], width: number, rows: number, color: boolean): string[] {
  const out = lines.slice(0, rows).map((l) => fitLine(l.text, l.tone ?? 'normal', width, color));
  while (out.length < rows) out.push(fitLine('', 'normal', width, color));
  return out;
}

function mainHints(state: UiState): string {
  if (state.input?.mode === 'filter') return '输入检索词 · Enter 检索 · Esc 取消';
  if (state.input?.mode === 'confirm') return '输入确认词后 Enter · Esc 取消';
  if (state.showHelp) return '按任意键关闭帮助';
  if (state.edit?.editing) return 'Enter 确认本行 · Esc 取消本行 · Ctrl+S 保存全部';
  if (state.edit) return '↑↓ 选择行 · Enter 编辑 · Ctrl+S 保存 · Esc 取消';
  if (state.detail) return '↑↓ 滚动 · e 编辑 · Esc 返回列表 · Tab 切导航 · ? 帮助 · q 退出';
  if (state.jobDetail) return 'Esc 返回生成记录 · Tab 切导航 · ? 帮助 · q 退出';
  if (state.section === 'memory')
    return state.focus === 'nav'
      ? '↑↓ 选择页 · Tab / Enter 进入右侧 · ←→ 折叠记忆 · ? 帮助 · q 退出'
      : '↑↓ 选择 · Enter 查看 · / 检索 · a 含作废 · Esc 回导航 · Tab 回导航 · ? 帮助 · q 退出';
  if (state.section === 'deposits') return '↑↓ 选择 · Enter 查看详情 · Esc 回导航 · Tab 回导航 · r 刷新 · q 退出';
  if (state.section === 'status') return 'r 刷新 · Esc 回导航 · Tab 回导航 · ? 帮助 · q 退出';
  return '↑↓ 选择 · Enter 执行 · Esc 回导航 · Tab 回导航 · r 刷新 · q 退出';
}

function sidebarLines(state: UiState, sw: number): Line[] {
  const rows = buildNavRows(state);
  const sel = navIndexFor(state);
  return rows.map((r, idx) => {
    const selected = idx === sel;
    const marker = selected ? (state.focus === 'nav' ? '▸ ' : '· ') : '  ';
    const indent = r.section === 'memory' && !r.header ? '  ' : '';
    const prefix = marker + indent;
    const countText = r.count !== null ? String(r.count) : '';
    const room = Math.max(4, sw - displayWidth(prefix) - Math.max(3, countText.length + 1));
    const text = `${prefix}${padEndWidth(truncateToWidth(r.label, room), room)}${r.count !== null ? padStartWidth(countText, Math.max(3, countText.length + 1)) : ''}`;
    let tone: Tone = 'normal';
    if (selected) tone = state.focus === 'nav' ? 'inverse' : 'boldCyan';
    else if (r.header) tone = 'bold';
    return line(text, tone);
  });
}

function rightPaneLines(state: UiState, rw: number, rh: number): Line[] {
  if (state.section === 'memory') {
    if (state.detail) {
      const all = memoryDetailLines(state, rw);
      const maxScroll = Math.max(0, all.length - rh);
      const start = Math.max(0, Math.min(state.detailScroll, maxScroll));
      const sliced = all.slice(start, start + rh);
      while (sliced.length < rh) sliced.push(line(''));
      return sliced;
    }
    return memoryListLines(state, rw, rh);
  }
  if (state.section === 'deposits') return state.jobDetail ? jobDetailLines(state, state.jobDetail, rw) : depositsLines(state, rw, rh);
  if (state.section === 'status') return statusLines(state, rw);
  return opsLines(state, rw);
}

function memoryListLines(state: UiState, rw: number, rh: number): Line[] {
  const out: Line[] = [];
  const pageTitle = pageLabel(state, state.pageFilter);
  out.push(line(`记忆 · ${pageTitle}`, 'bold'));
  if (state.filter && state.searchResult) {
    const scope = state.pageFilter === 'all' ? '跨页汇总' : `页 ${pageLabel(state, state.pageFilter)}`;
    out.push(line(`检索「${state.filter}」· ${scope} · 命中 ${state.searchResult.result_count} / 候选 ${state.searchResult.candidate_count} · ${state.searchResult.latency_ms}ms`, 'dim'));
  } else {
    const counts = pageCounts(state.items);
    const active = state.items.filter((i) => i.status === 'active').length;
    out.push(
      line(
        `共 ${active} 条有效${state.showInvalidated ? ` · ${state.items.length - active} 条已作废` : ''}${state.pageFilter === 'all' ? '' : ` · ${pageTitle} ${counts[state.pageFilter]?.active ?? 0} 条`}`,
        'dim',
      ),
    );
  }
  if (state.input?.mode === 'filter') out.push(line(`检索: ${inputValue(state.input.value, state.input.cursor)}`, 'cyan'));
  if (state.searchLoading) out.push(line('检索中…', 'yellow'));
  if (state.searchError) out.push(line(`检索失败：${state.searchError}`, 'red'));
  out.push(line(''));
  const avail = Math.max(1, rh - out.length);
  if (state.filter && state.searchResult) {
    const items = state.searchResult.items;
    if (!items.length) {
      out.push(...wrapLines('没有命中。换个说法，或 Esc 清除检索后浏览该页条目。', rw, '  ', 'dim'));
      return out;
    }
    const sel = clampIndex(state.listIndex, items.length);
    const start = Math.max(0, Math.min(sel - Math.floor(avail / 2), items.length - avail));
    items.slice(start, start + avail).forEach((it: SearchHit, i: number) => {
      const idx = start + i;
      const isSel = idx === sel;
      const marker = isSel ? '▸ ' : '  ';
      const tail = `[${pageLabel(state, it.page)}] score ${it.score.toFixed(1)} · ${relativeTime(it.updated_at)}`;
      const room = Math.max(8, rw - 2 - displayWidth(tail) - 2);
      out.push(line(`${marker}${padEndWidth(truncateToWidth(it.title, room), room)}  ${tail}`, isSel ? 'inverse' : 'normal'));
      const preview = Object.entries(it.fields)
        .map(([k, v]) => `${k}=${String(v).replace(/\n/g, ' ')}`)
        .join(' · ');
      if (preview) out.push(...wrapLines(preview, rw - 4, '      ', 'dim').slice(0, Math.max(1, avail - (out.length - 2) - 1)));
    });
    return out;
  }
  let list = visibleItems(state);
  // Client-side filter so plain browsing also honours the typed query.
  const q = state.filter.trim().toLowerCase();
  if (q && !state.searchResult) {
    list = list.filter((it) => `${it.title}\n${it.id}\n${it.page}\n${Object.values(it.fields ?? {}).join('\n')}`.toLowerCase().includes(q));
  }
  if (!list.length) {
    out.push(...wrapLines('这里还没有记忆。', rw, '  ', 'dim'));
    out.push(
      ...wrapLines('每次新会话启动，SessionStart Hook 会异步捞取近期未沉淀会话生成条目；也可以在「运维 → 重新运行首次引导」补一次冷启。', rw - 2, '  ', 'dim'),
    );
    return out;
  }
  const sel = clampIndex(state.listIndex, list.length);
  const start = Math.max(0, Math.min(sel - Math.floor(avail / 2), list.length - avail));
  list.slice(start, start + avail).forEach((it, i) => {
    const idx = start + i;
    const isSel = idx === sel;
    const marker = isSel ? '▸ ' : '  ';
    const tail =
      (it.status === 'invalidated' ? '已作废 · ' : '') +
      `${protectionBadge(it.protection)} v${it.version} · ${relativeTime(it.updated_at)}`;
    const prefix = state.pageFilter === 'all' ? `[${pageLabel(state, it.page)}] ` : '';
    const room = Math.max(8, rw - 2 - displayWidth(tail) - 2);
    const titleText = truncateToWidth(prefix + it.title, room);
    out.push(
      line(
        `${marker}${padEndWidth(titleText, room)}  ${tail}`,
        isSel ? 'inverse' : it.status === 'invalidated' ? 'dim' : 'normal',
      ),
    );
  });
  if (list.length > avail) out.push(line(`  … 共 ${list.length} 条，当前第 ${start + 1}–${start + Math.min(avail, list.length - start)} 条`, 'dim'));
  return out;
}

function memoryDetailLines(state: UiState, rw: number): Line[] {
  const detail = state.detail!;
  const it = detail.item;
  const out: Line[] = [];
  const pageTitle = detail.page?.title ?? it.page;
  if (state.edit) {
    const edit = state.edit;
    const descs: Record<string, string | undefined> = {};
    for (const f of detail.page?.fields ?? []) descs[f.name] = f.description;
    out.push(line(`编辑 · [${pageTitle}] 修改后保存为人工（protection=2）`, 'boldCyan'));
    out.push(line(''));
    const keys = ['title', ...edit.fields, 'reason'];
    keys.forEach((key, idx) => {
      const selected = idx === edit.row;
      const value = key === 'reason' ? edit.reason : edit.values[key] ?? '';
      const label = key === 'title' ? '标题' : key === 'reason' ? '原因（可选，写入溯源）' : descs[key] ? `${key} · ${descs[key]}` : key;
      const marker = selected ? '▸ ' : '  ';
      if (selected && edit.editing) {
        out.push(line(`${marker}${label}`, 'cyan'));
        out.push(...wrapLines(inputValue(edit.buffer, edit.cursor), rw - 4, '    ', 'cyan'));
      } else {
        out.push(...wrapLines(value || '（空）', rw - 2, `${marker}${label}: `, selected ? 'inverse' : value ? 'normal' : 'dim'));
      }
    });
    return out;
  }
  out.push(line(`[${pageTitle}] ${it.title}`, 'bold'));
  out.push(
    line(
      `保护 ${protectionLabel(it.protection)} · v${it.version} · 更新 ${relativeTime(it.updated_at)} · 使用 ${it.use_count} 次 · ${it.id}`,
      'dim',
    ),
  );
  if (it.status === 'invalidated') out.push(line('已作废：不可编辑，也不会被自动沉淀复活。', 'yellow'));
  out.push(line(''));
  const defs = detail.page?.fields ?? [];
  for (const def of defs) {
    const v = it.fields[def.name] ?? '';
    out.push(line(`${def.name}${def.description ? ` · ${def.description}` : ''}`, 'cyan'));
    out.push(...wrapLines(v || '（空）', rw - 2, '  ', v ? 'normal' : 'dim'));
  }
  for (const [k, v] of Object.entries(it.fields)) {
    if (defs.some((d) => d.name === k)) continue;
    out.push(line(`${k}（未声明）`, 'dim'));
    out.push(...wrapLines(v, rw - 2, '  ', 'dim'));
  }
  out.push(line(''));
  const revisions: RevisionRecord[] = detail.revisions || [];
  out.push(line(`溯源 · ${revisions.length} 条修订`, 'cyan'));
  for (const r of revisions.slice(0, 6)) {
    const reason = r.reason ? ` — ${r.reason}` : '';
    out.push(
      ...wrapLines(
        `#${r.id} ${r.action} · source=${r.source}${r.session_id ? ` · session=${r.session_id}` : ''} · ${relativeTime(r.created_at)}${reason}`,
        rw - 2,
        '  ',
        'dim',
      ),
    );
  }
  if (revisions.length > 6) out.push(line(`  … 其余 ${revisions.length - 6} 条可用 smarter-memory show ${it.id} 查看`, 'dim'));
  return out;
}

function jobStatusLabel(status: string): string {
  if (status === 'done') return '完成';
  if (status === 'failed') return '失败';
  if (status === 'running') return '处理中';
  if (status === 'queued') return '排队中';
  return status;
}

function depositsLines(state: UiState, rw: number, rh: number): Line[] {
  const out: Line[] = [];
  out.push(line('生成记录', 'bold'));
  out.push(line('每次 SessionStart 异步捞取或冷启都会留下一条 job：逐页信号、新建/更新/守卫都记在这里', 'dim'));
  out.push(line(''));
  if (!state.jobsLoaded) out.push(line('加载中…', 'dim'));
  if (state.jobsError) out.push(line(`加载失败：${state.jobsError}`, 'red'));
  if (state.jobsLoaded && !state.jobs.length) {
    out.push(...wrapLines('还没有生成记录。开启新会话后 SessionStart Hook 会自动异步捞取历史会话；也可以在「运维」里重新运行首次引导做冷启。', rw - 2, '  ', 'dim'));
    return out;
  }
  const avail = Math.max(1, rh - out.length);
  const sel = clampIndex(state.listIndex, state.jobs.length);
  const start = Math.max(0, Math.min(sel - Math.floor(avail / 2), state.jobs.length - avail));
  state.jobs.slice(start, start + avail).forEach((job, i) => {
    const idx = start + i;
    const isSel = idx === sel;
    const marker = isSel ? '▸ ' : '  ';
    const t = job.result?.totals;
    const summary = t ? `新建 ${t.created} 更新 ${t.updated} 作废 ${t.invalidated} 守卫 ${t.guards}` : job.error ? job.error : '';
    const tail = `${jobStatusLabel(job.status)} · ${relativeTime(job.finished_at ?? job.created_at)}`;
    const head = `#${job.id} ${job.kind} `;
    const room = Math.max(8, rw - 2 - displayWidth(tail) - 2);
    const body = truncateToWidth(`${head}${summary}`, room);
    out.push(
      line(
        `${marker}${padEndWidth(body, room)}  ${tail}`,
        isSel ? 'inverse' : job.status === 'failed' ? 'red' : 'normal',
      ),
    );
  });
  if (state.jobs.length > avail) out.push(line(`  … 共 ${state.jobs.length} 条`, 'dim'));
  return out;
}

function jobDetailLines(state: UiState, job: RecentJob, rw: number): Line[] {
  const out: Line[] = [];
  out.push(line(`生成 #${job.id} · ${job.kind} · ${jobStatusLabel(job.status)}`, 'bold'));
  out.push(line(`Session ${job.session_id ?? '-'} · 创建 ${relativeTime(job.created_at)} · ${job.finished_at ? `耗时 ${Math.max(0, job.finished_at - job.created_at)}ms` : '未完成'}`, 'dim'));
  if (job.error) out.push(...wrapLines(job.error, rw - 2, '  ', 'red'));
  const res = job.result;
  if (!res) {
    out.push(line(''));
    out.push(line('（这次 job 没有产出结果摘要；排队/处理中或提前失败）', 'dim'));
    return out;
  }
  const t = res.totals;
  if (t) {
    out.push(line(''));
    out.push(line('汇总', 'cyan'));
    out.push(
      ...wrapLines(
        `新建 ${t.created} · 更新 ${t.updated} · 作废 ${t.invalidated} · 跳过 ${t.skipped} · 守卫 ${t.guards} · LLM ${t.llm_calls} 次 · tokens ${t.tokens_in}/${t.tokens_out}`,
        rw - 2,
        '  ',
      ),
    );
  }
  if (res.pages?.length) {
    out.push(line(''));
    out.push(line('逐页', 'cyan'));
    for (const pg of res.pages) {
      if (!pg.signal) {
        out.push(line(`  [${pg.page}] 无信号 · 跳过（0 LLM）`, 'dim'));
        continue;
      }
      out.push(
        ...wrapLines(
          `[${pg.page}] 有信号 · 新建 ${pg.applied.created} 更新 ${pg.applied.updated} 作废 ${pg.applied.invalidated} 跳过 ${pg.applied.skipped}`,
          rw - 2,
          '  ',
        ),
      );
      for (const g of pg.guards) out.push(...wrapLines(g, rw - 6, '      guard: ', 'yellow'));
      if (pg.error) out.push(...wrapLines(pg.error, rw - 6, '      error: ', 'red'));
    }
  }
  return out;
}

function checkTone(status: DoctorCheck['status']): Tone {
  return status === 'PASS' ? 'green' : status === 'FAIL' ? 'red' : 'yellow';
}

function statusLines(state: UiState, rw: number): Line[] {
  const out: Line[] = [];
  if (state.statusError) out.push(line(`状态获取失败：${state.statusError}`, 'red'));
  const s = state.status;
  out.push(line('守护进程', 'bold'));
  if (s) {
    out.push(line(`  pid ${s.daemon.pid} · 运行 ${Math.round(s.daemon.uptime_ms / 1000)}s · 队列 ${s.daemon.queued_jobs} · 处理中 ${s.daemon.running ? '是' : '否'} · 空闲退出 ${Math.round(s.daemon.idle_timeout_ms / 1000)}s`, 'normal'));
  } else out.push(line('  尚未连接（首次访问会懒启动 daemon）', 'dim'));
  out.push(line('LLM 通道（本地 Codex provider）', 'bold'));
  if (s?.llm) {
    out.push(line(`  mode=${s.llm.mode} · codex=${s.llm.codex_bin || 'codex'} · CODEX_HOME=${s.llm.codex_home || '-'}`, 'normal'));
    const p = s.llm.provider;
    if (p) {
      out.push(...wrapLines(describeCodexProvider(p), rw - 2, '  '));
      out.push(line(`  配置 ${p.configExists ? p.configPath : '未找到（用 Codex 默认 openai provider）'} · ready=${p.ready ? 'yes' : 'no'}`, p.ready ? 'green' : 'yellow'));
    }
  } else out.push(line('  未加载，按 r 刷新', 'dim'));
  out.push(line('环境自检', 'bold'));
  if (state.checksLoaded && state.checks.length) {
    for (const c of state.checks) {
      const text = `[${c.status}] ${c.name.padEnd(14)} ${c.detail}`;
      out.push(...wrapLines(text, rw - 2, '  ', checkTone(c.status)));
    }
  } else out.push(line('  自检结果加载中…（r 重新检查）', 'dim'));
  out.push(line('项目与计量', 'bold'));
  if (s) {
    out.push(line(`  ${s.project.name} · 配置来源 ${s.config_source} · 活跃 ${s.totals.active} · 已作废 ${s.totals.invalidated} · 修订 ${s.totals.revisions}`, 'normal'));
    out.push(line(`  目录 ${s.project.roots[0] || state.cwd}/.smemory`, 'dim'));
    const m = s.metrics;
    out.push(
      ...wrapLines(
        `llm_calls=${m.llm_calls} tokens=${m.llm_tokens_in}/${m.llm_tokens_out} · hooks=${m.hooks} · searches=${m.searches} · deposits=${m.deposits}(skipped ${m.deposit_skipped}) · mutations=${m.mutations} · job_errors=${m.job_errors}`,
        rw - 2,
        '  ',
      ),
    );
  } else out.push(line('  无数据', 'dim'));
  return out;
}

function opsLines(state: UiState, rw: number): Line[] {
  const out: Line[] = [];
  out.push(line('运维', 'bold'));
  out.push(...wrapLines('页面结构 / 字段 / 规则 / L2-L3 章节都在 .smemory/config.yaml 改；这里做一次性或危险操作。', rw, ''));
  out.push(line(''));
  OPS_ACTIONS.forEach((a, i) => {
    const sel = i === state.opsIndex;
    out.push(line(`${sel ? '▸ ' : '  '}${a.label}${a.danger ? '  ！危险' : ''}`, sel ? 'inverse' : 'normal'));
    out.push(...wrapLines(a.desc, rw - 4, '      ', 'dim'));
  });
  out.push(line(''));
  out.push(line(`项目目录  ${state.cwd}`, 'dim'));
  out.push(line(`记忆目录  ${state.status?.project?.roots?.[0] || state.cwd}/.smemory/`, 'dim'));
  return out;
}

function helpLines(state: UiState, width: number): Line[] {
  void state;
  const out: Line[] = [];
  out.push(line('帮助 · 怎么操作', 'bold'));
  out.push(line(''));
  out.push(line('基本操作：总是同一套', 'cyan'));
  out.push(...wrapLines('↑↓ 选择 · Enter 进入 / 执行 · Esc 返回上一层 · Tab 在左侧导航和右侧内容之间切换', width, '  '));
  out.push(line(''));
  out.push(line('左侧导航（四个入口）', 'cyan'));
  out.push(...wrapLines('记忆：选中「记忆 · 全部」是全部页的总览；下面挂 9 页目录（默认 nav 导航 / convention 约定 / pitfall 避坑 / recent 动态 / experience 经验 / preference 偏好 / environment 环境 / pointer 指针 / term 术语）', width, '  '));
  out.push(...wrapLines('生成记录：每次 SessionStart 入队 / 冷启的 job，逐页 trace 与守卫命中', width, '  '));
  out.push(...wrapLines('状态：daemon、本地 Codex provider、doctor 自检、计量', width, '  '));
  out.push(...wrapLines('运维：写配置、安装 hook/MCP/skill、重跑引导、清空、停用', width, '  '));
  out.push(line(''));
  out.push(line('记忆里能做什么', 'cyan'));
  out.push(...wrapLines('列表：/ 检索（在「全部」下是跨页汇总，在某一页下是页内检索）· a 显示/隐藏已作废 · Enter 打开详情', width, '  '));
  out.push(...wrapLines('详情：e 进入行内编辑（↑↓ 选行，Enter 改这一行，Ctrl+S 保存全部，Esc 取消）；保存 = 人工修改，protection=2，不会被自动沉淀回滚', width, '  '));
  out.push(...wrapLines('TUI 不能新增 / 删除 / 作废条目：条目的新增来自生成，作废来自生成侧 reconcile。', width, '  '));
  out.push(line(''));
  out.push(line('几个概念', 'cyan'));
  out.push(...wrapLines('页（page）：一种记忆结构；条目（item）= 控制字段（系统维护）+ 业务字段（每页 config 声明）。', width, '  '));
  out.push(...wrapLines('protection：0 auto 自动生成 · 1 agent 纠偏 · 2 人工（CLI/TUI）；只升不降。', width, '  '));
  out.push(...wrapLines('冷启：首次引导里的一次性过程；之后由 SessionStart Hook 在新会话启动时异步捞取历史会话沉淀。', width, '  '));
  return out;
}

// ------------------------------------------------------------ onboarding

function onboardingStepIndex(step: string): number {
  if (step === 'welcome') return 0;
  if (step === 'checks') return 1;
  if (step === 'result') return 3;
  return 2;
}

function onboardingHints(state: UiState): string {
  const ob = state.onboarding;
  if (state.input?.mode === 'cwd') return '输入项目目录 · Enter 确认 · Esc 取消';
  if (ob.step === 'welcome') return 'Enter 开始环境检查 · Esc / q 退出';
  if (ob.step === 'checks') return ob.installing ? '正在安装…' : 'i 安装 / 修复 SessionStart hook、MCP 与 skill · r 重新检查 · Enter 继续 · Esc 退出';
  if (ob.step === 'project') return ob.running ? '正在冷启…' : '←→ 调整会话数 · e 改项目目录 · Enter 开始冷启 · s 跳过 · Esc 退出';
  if (ob.step === 'running') return '正在冷启…（Ctrl+C 退出）';
  if (ob.step === 'result') return 'Enter 进入主界面（先看刚记住的内容）';
  return 'r 重试 · s 跳过冷启并完成引导 · Esc 退出';
}

function renderOnboarding(state: UiState, width: number, height: number): string[] {
  const step = state.onboarding.step;
  const labels = ['欢迎', '环境检查', '项目与冷启', '完成'];
  const cur = onboardingStepIndex(step);
  const rail = labels.map((l, i) => `${i === cur ? '●' : '○'} ${i + 1} ${l}`).join('  ──  ');
  const header: Line[] = [
    line(` ◆ Smarter Memory v${state.version} · 首次引导`, 'boldCyan'),
    line(`  ${rail}`, 'normal'),
  ];
  const footer = footerLines(state, onboardingHints(state), width);
  const bodyH = Math.max(1, height - header.length - footer.length);
  let body: Line[];
  if (step === 'welcome') body = onboardingWelcome(state, width);
  else if (step === 'checks') body = onboardingChecks(state, width);
  else if (step === 'project') body = onboardingProject(state, width);
  else if (step === 'running') body = onboardingRunning(state, width);
  else if (step === 'result') body = onboardingResult(state, width);
  else body = onboardingError(state, width);
  return [
    ...header.map((l) => fitLine(l.text, l.tone ?? 'normal', width, state.color)),
    ...fitBody(body, width, bodyH, state.color),
    ...footer,
  ].slice(0, height);
}

function onboardingWelcome(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(line('欢迎使用 Smarter Memory', 'bold'));
  out.push(...wrapLines('它是给 Codex 的项目本地记忆：会话结束时把值得留下的内容按「页」提炼成结构化条目（控制字段 + 业务字段）存进项目自己的 SQLite；之后 agent 先看页目录、再在页内检索，并可编辑纠偏。', width));
  out.push(line(''));
  out.push(line('接下来四步', 'cyan'));
  out.push(...wrapLines('1 欢迎 → 2 环境检查（可一键安装 hook/MCP/skill）→ 3 选择项目与冷启会话数 → 4 执行一次冷启并进入主界面。', width, '  '));
  out.push(...wrapLines('冷启只在这里做一次：把最近几个历史会话批量沉淀，让记忆从一开始就有内容；之后每次开启新会话，SessionStart Hook 会自动异步捞取历史会话增量沉淀。', width, '  ', 'dim'));
  out.push(line(''));
  out.push(line('九页默认结构（可在 .smemory/config.yaml 修改）', 'cyan'));
  const descs: Array<[string, string]> = [
    ['nav 导航', '模块在哪里、是什么、入口、怎么构建/验证'],
    ['convention 约定', '明说或隐性的规矩、边界和红线'],
    ['pitfall 避坑', '踩过的坑：现象、根因、解法、涉及文件'],
    ['recent 动态', '近期落地了什么改动、定了什么、做到哪、下一步'],
    ['experience 经验', '可复用的做法：场景、做法、为什么有效、边界'],
    ['preference 偏好', '用户/合作者/团队的习惯、偏好、雷区'],
    ['environment 环境', '本机与工具链事实：路径、CLI 用法、凭证位置、限制'],
    ['pointer 指针', '去哪儿看：文档、链接、看板、ID 入口'],
    ['term 术语', '术语、缩写、内部系统名与含义'],
  ];
  for (const [k, v] of descs) out.push(...wrapLines(`${k} — ${v}`, width, '  '));
  out.push(line(''));
  out.push(...wrapLines('随时可按 Esc / q 退出；已完成的配置不会丢。', width, '', 'dim'));
  return out;
}

function onboardingChecks(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(...wrapLines('先确认环境与安装状态。WARN 通常不阻塞；SessionStart hook / MCP / skill 没装时按 i 自动安装（可逆）。', width));
  out.push(line(''));
  if (!state.checksLoaded && !state.onboarding.installing) {
    out.push(line('正在检查环境…', 'yellow'));
    return out;
  }
  if (state.onboarding.installing) out.push(line('正在安装 SessionStart hook、MCP 与 Codex skill…', 'yellow'));
  for (const c of state.checks) {
    out.push(...wrapLines(`[${c.status}] ${c.name.padEnd(14)} ${c.detail}`, width, '  ', checkTone(c.status)));
  }
  const watch = state.checks.filter((c) => ['hooks', 'mcp', 'skill'].includes(c.name) && c.status !== 'PASS');
  if (watch.length) {
    out.push(line(''));
    out.push(...wrapLines('SessionStart hook、MCP 或 skill 尚未就绪：按 i 安装 / 修复；也可以先 Enter 继续（没装 Hook 就不会自动沉淀）。', width, '', 'yellow'));
  }
  const fails = state.checks.filter((c) => c.status === 'FAIL');
  if (fails.length) {
    out.push(line(''));
    out.push(...wrapLines(`有 ${fails.length} 项 FAIL：${fails.map((f) => f.name).join(', ')}`, width, '', 'red'));
  }
  return out;
}

function onboardingProject(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  const ob = state.onboarding;
  const editing = state.input?.mode === 'cwd';
  if (editing && state.input) {
    out.push(line(`项目目录: ${inputValue(state.input.value, state.input.cursor)}`, 'cyan'));
    out.push(line('（Enter 重新扫描最近会话 · Esc 取消）', 'dim'));
  } else {
    out.push(line(`项目目录: ${ob.cwdInput || state.cwd}    （e 修改）`, 'bold'));
  }
  out.push(line(''));
  if (ob.plan) {
    const p = ob.plan;
    out.push(line(`项目 ${p.project.name}（${p.project.project_key}）${p.project.roots.length ? ` · ${p.project.roots.join(', ')}` : ''}`, 'dim'));
    out.push(line(`已有记忆 活跃 ${p.existing_active} · 已作废 ${p.existing_invalidated}`, 'dim'));
    out.push(line(`冷启会话数 ${ob.k} 个最近会话（←/→ 调整，1–20）`, 'cyan'));
    out.push(line(''));
    out.push(line('最近会话', 'cyan'));
    const pending = p.sessions.filter((s) => !s.already_deposited).length;
    if (!p.sessions.length) {
      out.push(...wrapLines('没有找到属于该项目的 Codex 历史会话。可按 s 跳过（之后的会话会自动沉淀），或按 e 换目录。', width, '  ', 'dim'));
    } else {
      out.push(line(`  找到 ${p.sessions.length} 个会话：待处理 ${pending} · 已沉淀 ${p.sessions.length - pending}`, 'normal'));
      for (const s of p.sessions.slice(0, 6)) {
        out.push(line(`  · ${s.session_id}  ${s.already_deposited ? '[已沉淀]' : '[待处理]'}  ${s.cwd || ''}`, 'dim'));
      }
      if (p.sessions.length > 6) out.push(line(`  … 其余 ${p.sessions.length - 6} 个`, 'dim'));
    }
    if (p.existing_active > 0) {
      out.push(line(''));
      out.push(...wrapLines('该目录已有记忆：冷启幂等（已沉淀会话会跳过），重复执行只会补齐缺失内容；不想现在执行可按 s 跳过。', width, '', 'yellow'));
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
  out.push(line(`${frame} 正在冷启：压缩会话 → 按配置逐页生成 → 防回滚守卫落库…`, 'yellow'));
  out.push(line(''));
  out.push(line(`项目  ${state.onboarding.plan?.project.name || projectLabel(state)}（${state.onboarding.cwdInput || state.cwd}）`, 'normal'));
  out.push(line(`范围  最近 ${state.onboarding.k} 个 Codex 会话`, 'normal'));
  out.push(line(`LLM  ${state.status?.llm?.mode || 'codex'} · provider=${state.status?.llm?.provider?.providerId || '本地 Codex 配置'}`, 'normal'));
  out.push(line(''));
  out.push(...wrapLines('首次真实 provider 调用可能要等几十秒；Stage1 先在本地压缩噪声，只有命中页面信号的页才会调用 LLM。', width, '', 'dim'));
  return out;
}

function onboardingResult(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  const r = state.onboarding.result;
  if (!r) return [line('（没有冷启结果）', 'dim')];
  out.push(line('✓ 冷启完成（只属于首次引导）', 'boldGreen'));
  out.push(line(''));
  out.push(line(`项目 ${r.project.name}（${r.project.project_key}）· 会话 选 ${r.sessions_selected} / 处理 ${r.sessions_processed} / 跳过 ${r.sessions_skipped.length}`, 'normal'));
  const t = r.totals;
  out.push(line(`合计 新建 ${t.created} · 更新 ${t.updated} · 作废 ${t.invalidated} · 守卫 ${t.guards} · LLM ${t.llm_calls} 次 · tokens ${t.tokens_in}/${t.tokens_out}`, 'bold'));
  out.push(line(''));
  out.push(line('逐页结果', 'cyan'));
  for (const pg of r.pages) {
    if (!pg.signal_active) {
      out.push(line(`  [${pg.page}] 无信号 · 跳过（0 LLM）`, 'dim'));
      continue;
    }
    out.push(
      ...wrapLines(
        `[${pg.page}] 新建 ${pg.applied.created} 更新 ${pg.applied.updated} 作废 ${pg.applied.invalidated} 跳过 ${pg.applied.skipped} · 守卫 ${pg.guards.length}`,
        width - 2,
        '  ',
      ),
    );
    for (const g of pg.guards) out.push(...wrapLines(g, width - 6, '      guard: ', 'yellow'));
  }
  if (r.note) out.push(line(`Note: ${r.note}`, 'dim'));
  out.push(line(''));
  out.push(...wrapLines('按 Enter 进入主界面；之后每次开启新会话，SessionStart Hook 会自动异步捞取历史会话增量沉淀。', width, '', 'cyan'));
  return out;
}

function onboardingError(state: UiState, width: number): Line[] {
  const out: Line[] = [];
  out.push(line('✗ 冷启失败', 'bold'));
  out.push(...wrapLines(state.onboarding.error || '未知错误', width, '  ', 'red'));
  out.push(line(''));
  out.push(...wrapLines('按 r 重试，或按 s 跳过冷启并完成引导（不影响之后的自动沉淀）。', width, '', 'yellow'));
  return out;
}
