import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type { AppConfig } from '../config';
import { collectDoctorChecks } from '../doctor';
import { callDaemon } from '../daemon/client';
import { install } from '../installer';
import { ensureProjectConfig } from '../memory-config';
import type { BootstrapResult, OnboardingPlan, OnboardingStatus, StatusResult } from '../protocol';
import type { ItemRecord, RevisionRecord, SearchHit, SearchResult } from '../types';
import { atomicWriteFileSync, iso } from '../util';
import { renderScreen } from './render';
import { buildNavRows, clampIndex, moveIndex, navIndexFor, visibleItems, type NavRow } from './selectors';
import { initialState, OPS_ACTIONS, type RecentJob, type UiState } from './types';

interface KeyInfo {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
}

export interface TuiOptions {
  cfg: AppConfig;
  cwd: string;
  version: string;
  color?: boolean;
  resetOnboarding?: boolean;
}

const ALT_ON = '\x1b[?1049h\x1b[?25l';
const ALT_OFF = '\x1b[?25h\x1b[?1049l';
const CTRL_C = '\x03';

export class TuiApp {
  readonly state: UiState;
  private cfg: AppConfig;
  private started = false;
  private closed = false;
  private resolveExit!: (code: number) => void;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private toastTimer: NodeJS.Timeout | null = null;
  private drawQueued = false;
  private pendingReset = false;
  private keyListener = (str: string | undefined, key: KeyInfo) => this.onKeypress(str, key);
  private resizeListener = () => this.draw();
  private exitListener = () => this.restoreTerminal();

  constructor(opts: TuiOptions) {
    this.cfg = opts.cfg;
    this.state = initialState({
      version: opts.version,
      cwd: path.resolve(opts.cwd),
      color: opts.color ?? !process.env.NO_COLOR,
    });
    this.state.onboarding.cwdInput = this.state.cwd;
    if (opts.resetOnboarding) this.pendingReset = true;
  }

  // ------------------------------------------------------------ terminal
  private async enterTerminal(): Promise<void> {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', this.keyListener);
    process.stdout.on('resize', this.resizeListener);
    process.on('exit', this.exitListener);
    process.stdout.write(ALT_ON);
    this.started = true;
  }

  private restoreTerminal(): void {
    if (!this.started) return;
    this.started = false;
    try {
      process.stdin.setRawMode(false);
    } catch {
      /* ignore */
    }
    try {
      process.stdin.pause();
    } catch {
      /* ignore */
    }
    try {
      process.stdin.removeListener('keypress', this.keyListener);
      process.stdout.removeListener('resize', this.resizeListener);
    } catch {
      /* ignore */
    }
    try {
      process.stdout.write(ALT_OFF);
    } catch {
      /* ignore */
    }
  }

  private async cleanup(): Promise<void> {
    this.stopSpinner();
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.restoreTerminal();
  }

  private quit(code = 0): void {
    if (this.closed) return;
    this.closed = true;
    void this.cleanup();
    this.resolveExit(code);
  }

  async run(): Promise<number> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write(
        'smarter-memory tui 需要交互式终端（TTY）。\n' +
          '非交互环境请使用：smarter-memory status / pages / list / search / show / bootstrap，或直接查看 README / docs/tui.md。\n',
      );
      return 1;
    }
    await this.enterTerminal();
    const exitPromise = new Promise<number>((resolve) => {
      this.resolveExit = resolve;
    });
    await this.bootstrap();
    this.draw();
    return exitPromise;
  }

  // --------------------------------------------------------------- drawing
  private draw(): void {
    if (this.closed || !this.started) return;
    const cols = Math.max(20, (process.stdout.columns || 100) - 1);
    const rows = Math.max(6, process.stdout.rows || 30);
    const lines = renderScreen(this.state, cols, rows);
    try {
      process.stdout.write('\x1b[H' + lines.join('\r\n') + '\x1b[0J');
    } catch {
      /* never crash on terminal io */
    }
  }

  private scheduleDraw(): void {
    if (this.drawQueued) return;
    this.drawQueued = true;
    setImmediate(() => {
      this.drawQueued = false;
      this.draw();
    });
  }

  private setToast(text: string, level: 'info' | 'ok' | 'warn' | 'error' = 'info'): void {
    this.state.toast = { text, level };
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.state.toast = null;
      this.scheduleDraw();
    }, 6000);
    this.toastTimer.unref?.();
  }

  private startSpinner(): void {
    this.stopSpinner();
    this.spinnerTimer = setInterval(() => {
      this.state.onboarding.spinner = (this.state.onboarding.spinner + 1) % 10;
      this.draw();
    }, 90);
    this.spinnerTimer.unref?.();
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  // ------------------------------------------------------------- data/rpc
  private rpc<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    return callDaemon<T>(this.cfg, method, params, { timeoutMs, autoStart: true, waitMs: this.cfg.daemonStartWaitMs });
  }

  private async refreshStatus(): Promise<void> {
    try {
      this.state.status = await this.rpc<StatusResult>('status', {}, 15_000);
      this.state.statusError = null;
      this.state.catalog = this.state.status.catalog || [];
      if (this.state.pageFilter !== 'all' && !this.state.catalog.some((c) => c.page === this.state.pageFilter)) {
        this.state.pageFilter = 'all';
      }
    } catch (e: any) {
      this.state.statusError = String(e?.message ?? e);
    }
  }

  private async refreshItems(): Promise<void> {
    try {
      const res = await this.rpc<{ items: ItemRecord[] }>('list_items', { cwd: this.state.cwd, all: true }, 15_000);
      this.state.items = res.items || [];
      this.state.itemsError = null;
    } catch (e: any) {
      this.state.itemsError = String(e?.message ?? e);
    } finally {
      this.state.itemsLoaded = true;
    }
  }

  private async refreshJobs(): Promise<void> {
    try {
      const res = await this.rpc<{ jobs: RecentJob[] }>('recent_jobs', { cwd: this.state.cwd, limit: 30 }, 15_000);
      this.state.jobs = res.jobs || [];
      this.state.jobsError = null;
    } catch (e: any) {
      this.state.jobsError = String(e?.message ?? e);
    } finally {
      this.state.jobsLoaded = true;
    }
  }

  private async refreshChecks(): Promise<void> {
    try {
      this.state.checks = await collectDoctorChecks(this.cfg, { codexHome: this.cfg.codexHome });
    } catch (e: any) {
      this.state.checks = [{ name: 'doctor', status: 'FAIL', detail: String(e?.message ?? e) }];
    } finally {
      this.state.checksLoaded = true;
    }
  }

  private async refreshAll(): Promise<void> {
    await Promise.all([this.refreshStatus(), this.refreshItems(), this.refreshJobs()]);
    this.scheduleDraw();
  }

  private async refreshCurrent(): Promise<void> {
    const st = this.state;
    if (st.section === 'status') {
      st.checksLoaded = false;
      this.draw();
      await Promise.all([this.refreshStatus(), this.refreshChecks()]);
    } else {
      await this.refreshAll();
    }
    if (st.detail) await this.loadDetail(st.detail.item.id);
    if (st.filter) void this.runSearch();
    this.scheduleDraw();
  }

  private async loadOnboardingPlan(): Promise<void> {
    const ob = this.state.onboarding;
    try {
      ob.plan = await this.rpc<OnboardingPlan>('onboarding_plan', { cwd: this.state.cwd, k: ob.k }, 15_000);
      ob.k = ob.plan.k;
      ob.error = null;
    } catch (e: any) {
      ob.error = String(e?.message ?? e);
    }
  }

  private async loadDetail(itemId: string): Promise<boolean> {
    try {
      const res = await this.rpc<{
        item: ItemRecord;
        page: { id: string; title: string; fields: Array<{ name: string; description?: string }> } | null;
        revisions: RevisionRecord[];
      }>('show_item', { item_id: itemId }, 10_000);
      this.state.detail = { item: res.item, page: res.page ?? null, revisions: res.revisions || [] };
      this.state.detailScroll = 0;
      this.state.edit = null;
      return true;
    } catch (e: any) {
      this.setToast(`加载详情失败：${String(e?.message ?? e)}`, 'error');
      return false;
    }
  }

  // ------------------------------------------------------------ bootstrap
  private async bootstrap(): Promise<void> {
    try {
      let ob = await this.rpc<OnboardingStatus>('onboarding_status', { cwd: this.state.cwd }, 15_000);
      if (this.pendingReset) {
        this.pendingReset = false;
        ob = await this.rpc<OnboardingStatus>('onboarding_reset', { cwd: this.state.cwd }, 15_000);
      }
      this.state.onboarding.status = ob;
      if (ob.completed) {
        this.state.screen = 'main';
        this.state.section = 'memory';
        this.state.pageFilter = 'all';
        this.state.focus = 'nav';
        await this.refreshAll();
      } else {
        this.state.screen = 'onboarding';
        this.state.onboarding.step = 'welcome';
        await this.refreshStatus();
      }
    } catch (e: any) {
      this.state.screen = 'onboarding';
      this.state.onboarding.step = 'welcome';
      this.setToast(`无法连接本地 daemon：${String(e?.message ?? e)}`, 'error');
    }
  }

  // -------------------------------------------------------------- keypress
  private onKeypress(str: string | undefined, key: KeyInfo): void {
    if (this.closed) return;
    if (str === CTRL_C || (key.ctrl && key.name === 'c')) {
      this.quit(0);
      return;
    }
    try {
      if (this.state.input) this.onInputKey(str, key);
      else if (this.state.screen === 'onboarding') this.onOnboardingKey(str, key);
      else this.onMainKey(str, key);
    } catch (e: any) {
      this.setToast(`内部错误：${String(e?.message ?? e)}`, 'error');
    }
    this.scheduleDraw();
  }

  /** Shared single-line buffer editor. Returns submit/cancel/changed/ignore. */
  private editBuffer(
    buf: { value: string; cursor: number },
    str: string | undefined,
    key: KeyInfo,
  ): 'changed' | 'submit' | 'cancel' | 'ignore' {
    const name = key.name;
    let value = buf.value;
    let cursor = Math.max(0, Math.min(value.length, buf.cursor));
    if (name === 'left') cursor = Math.max(0, cursor - 1);
    else if (name === 'right') cursor = Math.min(value.length, cursor + 1);
    else if (name === 'home' || (key.ctrl && name === 'a')) cursor = 0;
    else if (name === 'end' || (key.ctrl && name === 'e')) cursor = value.length;
    else if (name === 'backspace') {
      if (cursor > 0) {
        value = value.slice(0, cursor - 1) + value.slice(cursor);
        cursor--;
      }
    } else if (name === 'delete') {
      if (cursor < value.length) value = value.slice(0, cursor) + value.slice(cursor + 1);
    } else if (name === 'return' || name === 'enter') {
      return 'submit';
    } else if (name === 'escape') {
      return 'cancel';
    } else if (name === 'tab' || key.ctrl || key.meta) {
      return 'ignore';
    } else {
      const text = typeof str === 'string' && str.length > 0 && !str.startsWith('\x1b') ? str : '';
      if (!text) return 'ignore';
      value = value.slice(0, cursor) + text + value.slice(cursor);
      cursor += text.length;
    }
    buf.value = value;
    buf.cursor = cursor;
    return 'changed';
  }

  // ----------------------------------------------------------------- input
  private onInputKey(str: string | undefined, key: KeyInfo): void {
    const st = this.state;
    const input = st.input;
    if (!input) return;
    const name = key.name;
    if (name === 'escape') {
      if (input.mode === 'cwd') st.onboarding.cwdInput = st.cwd;
      st.input = null;
      return;
    }
    const result = this.editBuffer(input, str, key);
    if (input.mode === 'cwd') {
      if (result === 'submit') {
        const p = path.resolve((input.value || '').trim() || st.cwd);
        st.cwd = p;
        st.onboarding.cwdInput = p;
        st.input = null;
        st.onboarding.plan = null;
        st.onboarding.error = null;
        void this.loadOnboardingPlan().then(() => this.draw());
      }
      return;
    }
    if (input.mode === 'confirm') {
      if (result === 'submit') {
        const expected = input.action === 'clear' ? 'yes' : '确认';
        if (input.value.trim() !== expected) {
          this.setToast(`请输入 ${expected} 确认`, 'warn');
          return;
        }
        const action = input.action || 'clear';
        st.input = null;
        void this.executeOp(action, true);
      }
      return;
    }
    // filter
    if (result === 'submit') {
      const q = input.value.trim();
      st.input = null;
      st.filter = q;
      st.listIndex = 0;
      st.detail = null;
      if (!q) {
        st.searchResult = null;
        st.searchError = null;
        return;
      }
      void this.runSearch();
    }
  }

  private async runSearch(): Promise<void> {
    const st = this.state;
    const q = st.filter.trim();
    if (!q) {
      st.searchResult = null;
      return;
    }
    st.searchLoading = true;
    st.searchError = null;
    this.draw();
    try {
      if (st.pageFilter === 'all') {
        const pages = st.catalog.length ? st.catalog.map((c) => c.page) : [...new Set(st.items.map((i) => i.page))];
        const results = await Promise.all(
          pages.map((p) =>
            this.rpc<SearchResult>('memory_search', { page: p, query: q, limit: 5, cwd: st.cwd }, 120_000).catch(() => null),
          ),
        );
        let candidates = 0;
        let total = 0;
        let latency = 0;
        const merged: SearchHit[] = [];
        for (const r of results) {
          if (!r) continue;
          candidates += r.candidate_count;
          total += r.result_count;
          latency = Math.max(latency, r.latency_ms);
          merged.push(...r.items);
        }
        merged.sort((a, b) => b.score - a.score);
        st.searchResult = {
          project_key: st.status?.project.project_key ?? '',
          page: 'all',
          query: q,
          candidate_count: candidates,
          result_count: total,
          latency_ms: latency,
          items: merged.slice(0, 20),
        };
      } else {
        st.searchResult = await this.rpc<SearchResult>(
          'memory_search',
          { page: st.pageFilter, query: q, limit: 20, cwd: st.cwd },
          120_000,
        );
      }
      st.listIndex = 0;
    } catch (e: any) {
      st.searchError = String(e?.message ?? e);
      st.searchResult = null;
    } finally {
      st.searchLoading = false;
      this.scheduleDraw();
    }
  }

  // ------------------------------------------------------------ onboarding
  private onOnboardingKey(str: string | undefined, key: KeyInfo): void {
    const ob = this.state.onboarding;
    const name = key.name;
    if (name === 'escape' || (name === 'q' && !key.ctrl)) {
      this.quit(0);
      return;
    }
    if (ob.step === 'welcome') {
      if (name === 'return' || name === 'enter' || name === 'space') {
        ob.step = 'checks';
        this.state.checksLoaded = false;
        this.draw();
        void this.refreshChecks().then(() => this.draw());
      }
      return;
    }
    if (ob.step === 'checks') {
      if (ob.installing) return;
      if (name === 'return' || name === 'enter') {
        ob.step = 'project';
        ob.plan = null;
        ob.error = null;
        this.draw();
        void this.loadOnboardingPlan().then(() => this.draw());
        return;
      }
      if (name === 'i') {
        ob.installing = true;
        this.draw();
        try {
          const res = install(this.cfg, {});
          const okSkills = res.skills.filter((s) => s.installed).length;
          this.setToast(
            `已安装：hook ${res.hooksAdded.length} 项，MCP ${res.configBlockAdded ? '已写入' : '已更新'}，skill ${okSkills}/${res.skills.length} 已写入`,
            'ok',
          );
        } catch (e: any) {
          this.setToast(`安装失败：${String(e?.message ?? e)}`, 'error');
        }
        ob.installing = false;
        void this.refreshChecks().then(() => this.draw());
        return;
      }
      if (name === 'r') {
        this.state.checksLoaded = false;
        this.draw();
        void this.refreshChecks().then(() => this.draw());
      }
      return;
    }
    if (ob.step === 'project') {
      if (ob.running) return;
      if (name === 'return' || name === 'enter') {
        void this.startBootstrap();
        return;
      }
      if (name === 's') {
        void this.skipOnboarding();
        return;
      }
      if (name === 'e') {
        this.state.input = { mode: 'cwd', label: '项目目录', value: this.state.cwd, cursor: this.state.cwd.length };
        return;
      }
      if (name === 'left' || name === 'right') {
        const delta = name === 'left' ? -1 : 1;
        const next = Math.max(1, Math.min(20, ob.k + delta));
        if (next !== ob.k) {
          ob.k = next;
          void this.loadOnboardingPlan().then(() => this.draw());
        }
        return;
      }
      if (name === 'r') {
        ob.plan = null;
        void this.loadOnboardingPlan().then(() => this.draw());
      }
      return;
    }
    if (ob.step === 'result') {
      if (name === 'return' || name === 'enter') {
        void this.enterMainAfterOnboarding('引导完成：先看刚沉淀下来的记忆', 'ok');
      }
      return;
    }
    if (ob.step === 'error') {
      if (name === 'r') {
        void this.startBootstrap();
        return;
      }
      if (name === 's') {
        void this.skipOnboarding();
      }
    }
  }

  private async startBootstrap(): Promise<void> {
    const ob = this.state.onboarding;
    if (ob.running) return;
    ob.step = 'running';
    ob.running = true;
    ob.error = null;
    ob.result = null;
    this.draw();
    this.startSpinner();
    const t0 = Date.now();
    try {
      const r = await this.rpc<BootstrapResult>('bootstrap', { k: ob.k, cwd: this.state.cwd }, 600_000);
      ob.result = r;
      const summary = {
        skipped: false,
        sessions_selected: r.sessions_selected,
        sessions_processed: r.sessions_processed,
        created: r.totals.created,
        updated: r.totals.updated,
        invalidated: r.totals.invalidated,
        guards: r.totals.guards,
        llm_calls: r.totals.llm_calls,
        tokens_in: r.totals.tokens_in,
        tokens_out: r.totals.tokens_out,
        duration_ms: Date.now() - t0,
      };
      try {
        const status = await this.rpc<OnboardingStatus>('onboarding_complete', { cwd: this.state.cwd, summary }, 10_000);
        this.state.onboarding.status = status;
      } catch {
        /* even if flag write fails, the result is already shown */
      }
      this.stopSpinner();
      ob.running = false;
      ob.step = 'result';
      this.draw();
    } catch (e: any) {
      this.stopSpinner();
      ob.running = false;
      ob.error = String(e?.message ?? e).slice(0, 800);
      ob.step = 'error';
      this.draw();
    }
  }

  private async skipOnboarding(): Promise<void> {
    const ob = this.state.onboarding;
    if (ob.running) return;
    try {
      const status = await this.rpc<OnboardingStatus>('onboarding_complete', { cwd: this.state.cwd, summary: { skipped: true } }, 10_000);
      this.state.onboarding.status = status;
      await this.enterMainAfterOnboarding('已跳过冷启；之后每次 Codex 会话结束会自动沉淀记忆', 'info');
    } catch (e: any) {
      this.setToast(`跳过失败：${String(e?.message ?? e)}`, 'error');
    }
  }

  private async enterMainAfterOnboarding(message: string, level: 'info' | 'ok' | 'warn'): Promise<void> {
    const st = this.state;
    st.screen = 'main';
    st.section = 'memory';
    st.pageFilter = 'all';
    st.focus = 'nav';
    st.memoryExpanded = true;
    st.detail = null;
    st.edit = null;
    st.input = null;
    st.listIndex = 0;
    st.filter = '';
    st.searchResult = null;
    st.showHelp = false;
    this.setToast(message, level);
    await this.refreshAll();
    this.draw();
  }

  // ------------------------------------------------------------------ main
  private onMainKey(str: string | undefined, key: KeyInfo): void {
    const st = this.state;
    const name = key.name;
    if (key.ctrl && name === 's') {
      if (st.edit) {
        st.edit.editing = false;
        void this.submitEdit();
      }
      return;
    }
    if (st.edit) {
      this.onEditKey(str, key);
      return;
    }
    if (st.showHelp) {
      st.showHelp = false;
      return;
    }
    if (str === '?' || name === '?') {
      st.showHelp = true;
      return;
    }
    if (name === 'tab') {
      st.focus = st.focus === 'nav' ? 'main' : 'nav';
      return;
    }
    if (name === 'r') {
      void this.refreshCurrent();
      return;
    }
    if (name === 'q') {
      this.quit(0);
      return;
    }
    if (st.focus === 'nav') this.onNavKey(str, key);
    else this.onMainPaneKey(str, key);
  }

  // ------------------------------------------------------------ left nav
  private onNavKey(str: string | undefined, key: KeyInfo): void {
    const st = this.state;
    const name = key.name;
    const rows = buildNavRows(st);
    const idx = navIndexFor(st);
    const cur = rows[clampIndex(idx, rows.length)];
    void str;
    if (name === 'up' || name === 'down') {
      const next = rows[moveIndex(idx, name === 'up' ? -1 : 1, rows.length)];
      if (next) this.applyNavRow(next, false);
      return;
    }
    if (st.section === 'memory') {
      if (name === 'left') {
        st.memoryExpanded = false;
        return;
      }
      if (name === 'right') {
        if (!st.memoryExpanded) {
          st.memoryExpanded = true;
          return;
        }
        st.focus = 'main';
        return;
      }
      if (name === 'space' && cur?.header) {
        st.memoryExpanded = !st.memoryExpanded;
        return;
      }
    }
    if (name === 'return' || name === 'enter') {
      st.focus = 'main';
    }
  }

  private applyNavRow(row: NavRow, keepFocus: boolean): void {
    const st = this.state;
    const prevSection = st.section;
    st.section = row.section;
    if (row.section === 'memory') st.pageFilter = row.page ?? 'all';
    if (!keepFocus) {
      /* focus follows the navigation tree only when the user moves inside it */
    }
    st.listIndex = 0;
    st.detail = null;
    st.detailScroll = 0;
    st.edit = null;
    st.jobDetail = null;
    st.filter = '';
    st.searchResult = null;
    st.searchError = null;
    st.input = null;
    if (row.section === 'status' && prevSection !== 'status') {
      st.checksLoaded = false;
      st.checks = [];
      void Promise.all([this.refreshStatus(), this.refreshChecks()]).then(() => this.scheduleDraw());
    }
    if (row.section === 'deposits' && prevSection !== 'deposits') {
      void this.refreshJobs().then(() => this.scheduleDraw());
    }
    if (row.section === 'memory' && prevSection !== 'memory') {
      void this.refreshItems().then(() => this.scheduleDraw());
    }
  }

  // ----------------------------------------------------------- main pane
  private currentMemoryRows(): Array<{ id: string }> {
    const st = this.state;
    if (st.filter && st.searchResult) return st.searchResult.items;
    return visibleItems(st);
  }

  private onMainPaneKey(str: string | undefined, key: KeyInfo): void {
    const st = this.state;
    const name = key.name;
    if (st.section === 'memory') {
      if (st.detail) {
        if (name === 'escape' || name === 'b') {
          st.detail = null;
          st.detailScroll = 0;
          st.edit = null;
          return;
        }
        if (name === 'e') {
          this.startEdit();
          return;
        }
        if (name === 'up') st.detailScroll = Math.max(0, st.detailScroll - 1);
        else if (name === 'down') st.detailScroll = st.detailScroll + 1;
        else if (name === 'pageup') st.detailScroll = Math.max(0, st.detailScroll - 8);
        else if (name === 'pagedown') st.detailScroll = st.detailScroll + 8;
        return;
      }
      const list = this.currentMemoryRows();
      if (name === 'up' || name === 'down') {
        st.listIndex = moveIndex(st.listIndex, name === 'up' ? -1 : 1, list.length);
        return;
      }
      if (name === 'return' || name === 'enter') {
        const sel = list[clampIndex(st.listIndex, list.length)];
        if (sel) void this.loadDetail(sel.id).then(() => this.draw());
        return;
      }
      if (str === '/' || name === '/') {
        st.input = { mode: 'filter', label: '检索', value: st.filter, cursor: st.filter.length };
        return;
      }
      if (name === 'a') {
        st.showInvalidated = !st.showInvalidated;
        st.listIndex = 0;
        if (st.filter) void this.runSearch();
        return;
      }
      if (name === 'escape') {
        if (st.filter) {
          st.filter = '';
          st.searchResult = null;
          st.searchError = null;
          st.listIndex = 0;
        } else {
          st.focus = 'nav';
        }
        return;
      }
      return;
    }
    if (st.section === 'deposits') {
      if (st.jobDetail) {
        if (name === 'escape' || name === 'b') st.jobDetail = null;
        return;
      }
      if (name === 'up' || name === 'down') {
        st.listIndex = moveIndex(st.listIndex, name === 'up' ? -1 : 1, st.jobs.length);
        return;
      }
      if (name === 'return' || name === 'enter') {
        const job = st.jobs[clampIndex(st.listIndex, st.jobs.length)];
        if (job) st.jobDetail = job;
        return;
      }
      if (name === 'escape') st.focus = 'nav';
      return;
    }
    if (st.section === 'status') {
      if (name === 'escape') st.focus = 'nav';
      return;
    }
    // ops
    if (name === 'up' || name === 'down') {
      st.opsIndex = moveIndex(st.opsIndex, name === 'up' ? -1 : 1, OPS_ACTIONS.length);
      return;
    }
    if (name === 'return' || name === 'enter') {
      const action = OPS_ACTIONS[clampIndex(st.opsIndex, OPS_ACTIONS.length)];
      if (action) void this.executeOp(action.id, false);
      return;
    }
    if (name === 'escape') st.focus = 'nav';
  }

  // ---------------------------------------------------------------- edit
  private startEdit(): void {
    const st = this.state;
    const detail = st.detail;
    if (!detail) return;
    if (detail.item.status === 'invalidated') {
      this.setToast('该条目已作废，不能编辑', 'warn');
      return;
    }
    const pageFields = detail.page?.fields.map((f) => f.name) ?? [];
    const fields = pageFields.length ? pageFields : Object.keys(detail.item.fields);
    const values: Record<string, string> = { title: detail.item.title };
    for (const f of fields) values[f] = detail.item.fields[f] ?? '';
    st.edit = {
      itemId: detail.item.id,
      fields,
      values,
      original: { ...values },
      reason: '',
      row: 0,
      editing: false,
      buffer: '',
      cursor: 0,
    };
  }

  private onEditKey(str: string | undefined, key: KeyInfo): void {
    const st = this.state;
    const edit = st.edit;
    if (!edit) return;
    const name = key.name;
    const keys = ['title', ...edit.fields, 'reason'];
    const keyName = keys[clampIndex(edit.row, keys.length)];
    if (edit.editing) {
      const buf = { value: edit.buffer, cursor: edit.cursor };
      const r = this.editBuffer(buf, str, key);
      edit.buffer = buf.value;
      edit.cursor = buf.cursor;
      if (r === 'submit') {
        if (keyName === 'reason') edit.reason = edit.buffer;
        else edit.values[keyName] = edit.buffer;
        edit.editing = false;
        if (edit.row < keys.length - 1) edit.row++;
      } else if (r === 'cancel') {
        edit.editing = false;
      }
      return;
    }
    if (name === 'up' || name === 'down') {
      edit.row = moveIndex(edit.row, name === 'up' ? -1 : 1, keys.length);
      return;
    }
    if (name === 'return' || name === 'enter') {
      const cur = keyName === 'reason' ? edit.reason : edit.values[keyName] ?? '';
      edit.editing = true;
      edit.buffer = cur;
      edit.cursor = cur.length;
      return;
    }
    if (name === 'escape') {
      st.edit = null;
    }
  }

  private async submitEdit(): Promise<void> {
    const st = this.state;
    const edit = st.edit;
    const detail = st.detail;
    if (!edit || !detail) {
      st.edit = null;
      return;
    }
    const title = (edit.values.title ?? '').trim();
    if (!title) {
      this.setToast('标题不能为空', 'warn');
      st.edit!.editing = false;
      return;
    }
    const payload: Record<string, unknown> = {
      id: edit.itemId,
      title,
      reason: edit.reason.trim() || 'manual edit',
      actor: 'human',
      cwd: st.cwd,
    };
    const changed: Record<string, string> = {};
    for (const f of edit.fields) {
      const next = edit.values[f] ?? '';
      const prev = detail.item.fields[f] ?? '';
      if (next !== prev) changed[f] = next;
    }
    if (Object.keys(changed).length) payload.fields = changed;
    const titleChanged = title !== detail.item.title;
    if (!titleChanged && !Object.keys(changed).length) {
      this.setToast('没有改动；可以继续改，或按 Esc 取消编辑', 'info');
      edit.editing = false;
      return;
    }
    st.busy = true;
    this.draw();
    try {
      const res = await this.rpc<{ protection: number }>('memory_edit', payload, 20_000);
      st.edit = null;
      await Promise.all([this.refreshItems(), this.loadDetail(edit.itemId), this.refreshStatus()]);
      this.setToast(`已保存并锁定 protection=${res.protection ?? 2}（人工）`, 'ok');
    } catch (e: any) {
      this.setToast(`保存失败：${String(e?.message ?? e)}`, 'error');
    } finally {
      st.busy = false;
      this.scheduleDraw();
    }
  }

  // ----------------------------------------------------------------- ops
  private async executeOp(action: string, confirmed: boolean): Promise<void> {
    const st = this.state;
    if (action === 'clear' && !confirmed) {
      st.input = { mode: 'confirm', label: '清空当前项目记忆（不可恢复）', value: '', cursor: 0, action: 'clear' };
      return;
    }
    st.input = null;
    try {
      if (action === 'init_config') {
        const created = ensureProjectConfig(this.cfg.projectRoot);
        this.setToast(created ? `已写出 ${this.cfg.configPath}（默认 9 页预设）` : `已存在 ${this.cfg.configPath}，未覆盖你的修改`, created ? 'ok' : 'info');
        await this.refreshAll();
      } else if (action === 'install') {
        const res = install(this.cfg, {});
        const okSkills = res.skills.filter((s) => s.installed).length;
        this.setToast(
          `已安装：hook ${res.hooksAdded.length} 项，MCP ${res.configBlockAdded ? '已写入' : '已更新'}，skill ${okSkills}/${res.skills.length} 已写入`,
          'ok',
        );
        await this.refreshChecks();
      } else if (action === 'reonboard') {
        const status = await this.rpc<OnboardingStatus>('onboarding_reset', { cwd: st.cwd }, 10_000);
        st.onboarding.status = status;
        st.onboarding.step = 'welcome';
        st.onboarding.plan = null;
        st.onboarding.result = null;
        st.onboarding.error = null;
        st.onboarding.k = 5;
        st.checksLoaded = false;
        st.screen = 'onboarding';
        st.detail = null;
        st.edit = null;
        st.focus = 'nav';
        this.setToast('已重置引导标记（未清空记忆）；可重新对当前项目执行一次冷启', 'info');
      } else if (action === 'clear') {
        const res = await this.rpc<{ cleared_items: number }>('clear_project', { cwd: st.cwd }, 15_000);
        this.setToast(`已清空当前项目记忆：items=${res.cleared_items}`, 'ok');
        st.detail = null;
        st.edit = null;
        st.filter = '';
        st.searchResult = null;
        await this.refreshAll();
      } else if (action === 'toggle_disable') {
        if (fs.existsSync(this.cfg.disableFlagPath)) {
          try {
            fs.unlinkSync(this.cfg.disableFlagPath);
          } catch {
            /* ignore */
          }
          this.setToast('已启用插件（下一次 Hook / MCP 调用生效）', 'ok');
        } else {
          atomicWriteFileSync(this.cfg.disableFlagPath, `${iso(Date.now())}\n`);
          try {
            await callDaemon(this.cfg, 'shutdown', {}, { autoStart: false, timeoutMs: 1500 });
          } catch {
            /* ignore */
          }
          st.status = null;
          this.setToast('已停用插件：Hook 将静默、MCP 将报错；可在这里再次启用', 'warn');
        }
      }
    } catch (e: any) {
      this.setToast(`操作失败：${String(e?.message ?? e)}`, 'error');
    }
    this.scheduleDraw();
  }
}

export async function runTui(opts: TuiOptions): Promise<number> {
  const app = new TuiApp(opts);
  return app.run();
}