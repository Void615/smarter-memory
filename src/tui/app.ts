import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type { AppConfig } from '../config';
import { collectDoctorChecks } from '../doctor';
import { callDaemon } from '../daemon/client';
import { install } from '../installer';
import type { BootstrapResult, OnboardingPlan, OnboardingStatus, StatusResult } from '../protocol';
import type { Category, ItemRecord, RevisionRecord, SearchResult } from '../types';
import { atomicWriteFileSync, iso } from '../util';
import { renderScreen } from './render';
import { clampIndex, moveIndex, visibleMemoryItems } from './selectors';
import { emptyForm, initialState, MAINTENANCE_ACTIONS, Tab, UiState } from './types';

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
    this.state.onboarding.cwdCursor = this.state.cwd.length;
    if (opts.resetOnboarding) this.pendingReset = true;
  }

  private pendingReset = false;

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
          '非交互环境请使用：smarter-memory status / list / search / show / bootstrap，或直接查看 README / docs/tui.md。\n',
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
    const cols = Math.max(40, (process.stdout.columns || 100) - 1);
    const rows = Math.max(12, process.stdout.rows || 30);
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
      this.draw();
    }, 5000);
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
    } catch (e: any) {
      this.state.statusError = String(e?.message ?? e);
    }
  }

  private async refreshItems(): Promise<void> {
    this.state.memoryLoading = true;
    try {
      const res = await this.rpc<{ items: ItemRecord[] }>('list_items', { cwd: this.state.cwd, all: true }, 15_000);
      this.state.items = res.items || [];
      this.state.memoryError = null;
    } catch (e: any) {
      this.state.memoryError = String(e?.message ?? e);
    } finally {
      this.state.memoryLoading = false;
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
    await Promise.all([this.refreshStatus(), this.refreshItems()]);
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
      const res = await this.rpc<{ item: ItemRecord; revisions: RevisionRecord[] }>('show_item', { item_id: itemId }, 10_000);
      this.state.detail = { item: res.item, revisions: res.revisions || [] };
      this.state.form = emptyForm();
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
        this.state.tab = 'overview';
        await this.refreshAll();
      } else {
        this.state.screen = 'onboarding';
        this.state.onboarding.step = 'welcome';
        await this.refreshStatus();
      }
    } catch (e: any) {
      // daemon unreachable / data dir issues: still show onboarding with an error toast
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
      if (this.state.showHelp && this.state.screen === 'main') {
        this.state.showHelp = false;
        this.scheduleDraw();
        return;
      }
      if (this.state.screen === 'onboarding') this.onOnboardingKey(str, key);
      else this.onMainKey(str, key);
    } catch (e: any) {
      this.setToast(`内部错误：${String(e?.message ?? e)}`, 'error');
    }
    this.scheduleDraw();
  }

  private editBuffer(
    target: 'value' | 'title' | 'content' | 'cwd',
    str: string | undefined,
    key: KeyInfo,
    multiline = false,
  ): boolean {
    const name = key.name;
    const ob = this.state.onboarding;
    const form = this.state.form;
    let value: string;
    let cursor: number;
    if (target === 'value') {
      value = form.value;
      cursor = form.cursor;
    } else if (target === 'title') {
      value = form.title;
      cursor = form.cursor;
    } else if (target === 'content') {
      value = form.content;
      cursor = form.cursor;
    } else {
      value = ob.cwdInput;
      cursor = ob.cwdCursor;
    }
    cursor = Math.max(0, Math.min(value.length, cursor));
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
      if (!multiline) return false;
      value = value.slice(0, cursor) + '\n' + value.slice(cursor);
      cursor++;
    } else if (name === 'tab' || name === 'escape' || key.ctrl || key.meta) {
      return false;
    } else {
      const text = typeof str === 'string' && str.length > 0 && !str.startsWith('\x1b') ? str : '';
      if (!text) return false;
      value = value.slice(0, cursor) + text + value.slice(cursor);
      cursor += text.length;
    }
    if (target === 'value') {
      form.value = value;
      form.cursor = cursor;
    } else if (target === 'title') {
      form.title = value;
      form.cursor = cursor;
    } else if (target === 'content') {
      form.content = value;
      form.cursor = cursor;
    } else {
      ob.cwdInput = value;
      ob.cwdCursor = cursor;
    }
    return true;
  }

  // ------------------------------------------------------------ onboarding
  private onOnboardingKey(str: string | undefined, key: KeyInfo): void {
    const ob = this.state.onboarding;
    if (ob.editingCwd) {
      if (key.name === 'escape') {
        ob.editingCwd = false;
        ob.cwdInput = this.state.cwd;
        ob.cwdCursor = ob.cwdInput.length;
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        const p = path.resolve((ob.cwdInput || '').trim() || this.state.cwd);
        this.state.cwd = p;
        ob.cwdInput = p;
        ob.cwdCursor = p.length;
        ob.editingCwd = false;
        ob.plan = null;
        ob.error = null;
        void this.loadOnboardingPlan().then(() => this.draw());
        return;
      }
      this.editBuffer('cwd', str, key, false);
      this.draw();
      return;
    }
    if (key.name === 'escape' || (key.name === 'q' && !key.ctrl)) {
      this.quit(0);
      return;
    }
    if (ob.step === 'welcome') {
      if (key.name === 'return' || key.name === 'enter' || key.name === 'space') {
        ob.step = 'checks';
        this.state.checksLoaded = false;
        this.draw();
        void this.refreshChecks().then(() => this.draw());
      }
      return;
    }
    if (ob.step === 'checks') {
      if (ob.installing) return;
      if (key.name === 'return' || key.name === 'enter') {
        ob.step = 'project';
        ob.plan = null;
        ob.error = null;
        this.draw();
        void this.loadOnboardingPlan().then(() => this.draw());
        return;
      }
      if (key.name === 'i') {
        ob.installing = true;
        this.draw();
        try {
          const res = install(this.cfg, {});
          this.setToast(`已安装：hooks ${res.hooksAdded.length} 项，MCP ${res.configBlockAdded ? '已写入' : '已更新'}，skill ${res.skillInstalled ? '已写入' : '未找到'}`, 'ok');
        } catch (e: any) {
          this.setToast(`安装失败：${String(e?.message ?? e)}`, 'error');
        }
        ob.installing = false;
        void this.refreshChecks().then(() => this.draw());
        return;
      }
      if (key.name === 'r') {
        this.state.checksLoaded = false;
        this.draw();
        void this.refreshChecks().then(() => this.draw());
      }
      return;
    }
    if (ob.step === 'project') {
      if (key.name === 'return' || key.name === 'enter') {
        void this.startBootstrap();
        return;
      }
      if (key.name === 's') {
        void this.skipOnboarding();
        return;
      }
      if (key.name === 'e') {
        ob.editingCwd = true;
        ob.cwdInput = this.state.cwd;
        ob.cwdCursor = ob.cwdInput.length;
        return;
      }
      if (key.name === 'left' || key.name === 'right') {
        const delta = key.name === 'left' ? -1 : 1;
        const next = Math.max(1, Math.min(20, ob.k + delta));
        if (next !== ob.k) {
          ob.k = next;
          void this.loadOnboardingPlan().then(() => this.draw());
        }
        return;
      }
      if (key.name === 'r') {
        ob.plan = null;
        void this.loadOnboardingPlan().then(() => this.draw());
      }
      return;
    }
    if (ob.step === 'result') {
      if (key.name === 'return' || key.name === 'enter') {
        void this.enterMainAfterOnboarding('引导完成，欢迎使用 Smarter Memory', 'ok');
      }
      return;
    }
    if (ob.step === 'error') {
      if (key.name === 'r') {
        void this.startBootstrap();
        return;
      }
      if (key.name === 's') {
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
      const status = await this.rpc<OnboardingStatus>(
        'onboarding_complete',
        { cwd: this.state.cwd, summary: { skipped: true } },
        10_000,
      );
      this.state.onboarding.status = status;
      await this.enterMainAfterOnboarding('已跳过冷启；之后每次 Codex 会话结束会自动沉淀记忆', 'info');
    } catch (e: any) {
      this.setToast(`跳过失败：${String(e?.message ?? e)}`, 'error');
    }
  }

  private async enterMainAfterOnboarding(message: string, level: 'info' | 'ok'): Promise<void> {
    this.state.screen = 'main';
    this.state.tab = 'overview';
    this.state.detail = null;
    this.state.form = emptyForm();
    this.setToast(message, level);
    await this.refreshAll();
    this.draw();
  }

  // ----------------------------------------------------------------- main
  private onMainKey(str: string | undefined, key: KeyInfo): void {
    const name = key.name;
    const form = this.state.form;
    if (!form || form.mode === 'none') {
      if (name === 'q' || name === 'escape') {
        if (name === 'escape' && this.state.detail) {
          this.state.detail = null;
          this.state.form = emptyForm();
          return;
        }
        if (name === 'escape' && this.state.tab === 'memory' && this.state.filter) {
          this.state.filter = '';
          this.state.listIndex = 0;
          return;
        }
        if (name === 'escape' && this.state.tab !== 'overview') {
          this.switchTab('overview');
          return;
        }
        if (name === 'q') {
          this.quit(0);
          return;
        }
        if (name === 'escape') return;
      }
      if (str === '?' || name === '?') {
        this.state.showHelp = true;
        return;
      }
      if (['1', '2', '3', '4', '5'].includes(String(str))) {
        const tab = (['overview', 'memory', 'search', 'status', 'maintenance'] as Tab[])[Number(str) - 1];
        this.switchTab(tab);
        return;
      }
      if (name === 'r') {
        void this.refreshCurrent().then(() => this.draw());
        return;
      }
    }
    if (this.state.tab === 'memory') this.onMemoryKey(str, key);
    else if (this.state.tab === 'search') this.onSearchKey(str, key);
    else if (this.state.tab === 'maintenance') this.onMaintenanceKey(str, key);
  }

  private switchTab(tab: Tab): void {
    this.state.tab = tab;
    this.state.detail = null;
    this.state.showHelp = false;
    this.state.form = emptyForm();
    if (tab === 'memory') {
      void this.refreshItems().then(() => this.draw());
    } else if (tab === 'status') {
      this.state.checksLoaded = false;
      this.state.checks = [];
      this.draw();
      void Promise.all([this.refreshStatus(), this.refreshChecks()]).then(() => this.draw());
    } else if (tab === 'overview') {
      void this.refreshAll();
    }
    this.draw();
  }

  private async refreshCurrent(): Promise<void> {
    if (this.state.tab === 'status') {
      this.state.checksLoaded = false;
      this.draw();
      await Promise.all([this.refreshStatus(), this.refreshChecks()]);
    } else {
      await this.refreshAll();
    }
    if (this.state.detail) await this.loadDetail(this.state.detail.item.id);
  }

  // --------------------------------------------------------------- memory
  private startEdit(): void {
    const detail = this.state.detail;
    if (!detail) return;
    const form = this.state.form;
    form.mode = 'edit_title';
    form.title = detail.item.title;
    form.content = detail.item.content;
    form.value = '';
    form.reason = '';
    form.cursor = form.title.length;
    form.field = 'title';
  }

  private async submitMutation(action: 'update' | 'invalidate', reason: string): Promise<void> {
    const detail = this.state.detail;
    if (!detail) return;
    const form = this.state.form;
    const itemId = detail.item.id;
    const payload: Record<string, unknown> = { item_id: itemId, action, reason, actor: 'human', cwd: this.state.cwd };
    if (action === 'update') {
      if (form.title.trim()) payload.title = form.title.trim();
      if (form.content.trim()) payload.content = form.content.trim();
    }
    try {
      const res = await this.rpc<{ protection: number }>('memory_mutate', payload, 20_000);
      this.state.form = emptyForm();
      await this.refreshItems();
      await this.loadDetail(itemId);
      await this.refreshStatus();
      this.setToast(
        action === 'update'
          ? `已更新并锁定 protection=${res.protection ?? 2}（人工）`
          : `已作废并锁定 protection=${res.protection ?? 2}（人工）`,
        'ok',
      );
    } catch (e: any) {
      this.setToast(`操作失败：${String(e?.message ?? e)}`, 'error');
    }
  }

  private onMemoryKey(str: string | undefined, key: KeyInfo): void {
    const name = key.name;
    const form = this.state.form;
    const detail = this.state.detail;

    if (form.mode === 'filter') {
      if (name === 'escape') {
        this.state.form = emptyForm();
        return;
      }
      if (name === 'return' || name === 'enter') {
        this.state.filter = form.value.trim();
        this.state.listIndex = 0;
        this.state.form = emptyForm();
        return;
      }
      this.editBuffer('value', str, key, false);
      return;
    }

    if (form.mode === 'edit_title') {
      if (name === 'escape') {
        this.state.form = emptyForm();
        return;
      }
      if (name === 'return' || name === 'enter') {
        if (!form.title.trim()) {
          this.setToast('标题不能为空', 'warn');
          return;
        }
        form.mode = 'edit_content';
        form.field = 'content';
        form.cursor = form.content.length;
        return;
      }
      this.editBuffer('title', str, key, false);
      return;
    }

    if (form.mode === 'edit_content') {
      if (name === 'escape') {
        this.state.form = emptyForm();
        return;
      }
      if (key.ctrl && name === 's') {
        if (!form.content.trim()) {
          this.setToast('正文不能为空', 'warn');
          return;
        }
        form.mode = 'edit_reason';
        form.field = 'value';
        form.value = '';
        form.cursor = 0;
        return;
      }
      this.editBuffer('content', str, key, true);
      return;
    }

    if (form.mode === 'edit_reason' || form.mode === 'invalidate_reason') {
      if (name === 'escape') {
        this.state.form = emptyForm();
        return;
      }
      if (name === 'return' || name === 'enter') {
        const reason = form.value.trim();
        if (!reason) {
          this.setToast('请填写原因（用于审计与溯源）', 'warn');
          return;
        }
        const action = form.mode === 'edit_reason' ? 'update' : 'invalidate';
        const pending = { ...this.state.form };
        this.state.form = pending;
        void (action === 'update' ? this.submitMutation('update', reason) : this.submitMutation('invalidate', reason)).then(
          () => this.draw(),
        );
        return;
      }
      this.editBuffer('value', str, key, false);
      return;
    }

    // no active form
    if (detail) {
      if (name === 'escape' || name === 'b') {
        this.state.detail = null;
        this.state.form = emptyForm();
        return;
      }
      if (name === 'e') {
        this.startEdit();
        return;
      }
      if (name === 'i') {
        if (detail.item.status === 'invalidated') {
          this.setToast('该条目已作废，无需重复作废', 'info');
          return;
        }
        form.mode = 'invalidate_reason';
        form.field = 'value';
        form.value = '';
        form.cursor = 0;
        return;
      }
      if (name === 's') {
        void this.syncMarkdown();
      }
      return;
    }

    if (name === 'up' || name === 'down') {
      const list = visibleMemoryItems(this.state);
      this.state.listIndex = moveIndex(this.state.listIndex, name === 'up' ? -1 : 1, list.length);
      return;
    }
    if (name === 'tab') {
      const order: Array<Category | 'all'> = ['all', 'nav', 'convention', 'pitfall', 'recent'];
      const i = order.indexOf(this.state.category);
      this.state.category = order[(i + 1) % order.length];
      this.state.listIndex = 0;
      return;
    }
    if (name === 'a') {
      this.state.showInvalidated = !this.state.showInvalidated;
      this.state.listIndex = 0;
      return;
    }
    if (name === 'return' || name === 'enter') {
      const list = visibleMemoryItems(this.state);
      const sel = list[clampIndex(this.state.listIndex, list.length)];
      if (sel) {
        void this.loadDetail(sel.id).then(() => this.draw());
      }
      return;
    }
    if (str === '/' || name === '/') {
      this.state.form = { ...emptyForm(), mode: 'filter', value: this.state.filter, cursor: this.state.filter.length };
      return;
    }
    if (name === 's') {
      void this.syncMarkdown();
    }
  }

  private async syncMarkdown(): Promise<void> {
    try {
      const res = await this.rpc<{ sync?: Record<string, unknown> }>('sync_markdown', { cwd: this.state.cwd }, 15_000);
      const sync = res.sync || {};
      const edits = (sync as any).human_edits ?? (sync as any).human_edits_applied ?? 0;
      this.setToast(`Markdown 已同步（human_edits=${edits}）`, 'ok');
      await this.refreshItems();
      if (this.state.detail) await this.loadDetail(this.state.detail.item.id);
      await this.refreshStatus();
    } catch (e: any) {
      this.setToast(`同步失败：${String(e?.message ?? e)}`, 'error');
    }
    this.scheduleDraw();
  }

  // --------------------------------------------------------------- search
  private openSearchInput(prefill = ''): void {
    this.state.form = { ...emptyForm(), mode: 'search_input', value: prefill, cursor: prefill.length };
  }

  private async runSearch(query: string): Promise<void> {
    const q = query.trim();
    if (!q) return;
    const s = this.state.search;
    s.query = q;
    s.loading = true;
    s.error = null;
    s.result = null;
    s.selectedIndex = 0;
    this.state.form = emptyForm();
    this.draw();
    try {
      const res = await this.rpc<SearchResult>('memory_search', { query: q, limit: 5, cwd: this.state.cwd }, 120_000);
      s.result = res;
      s.selectedIndex = 0;
    } catch (e: any) {
      s.error = String(e?.message ?? e);
    } finally {
      s.loading = false;
      this.state.busy = false;
      this.scheduleDraw();
    }
  }

  private onSearchKey(str: string | undefined, key: KeyInfo): void {
    const name = key.name;
    const form = this.state.form;
    const s = this.state.search;
    if (form.mode === 'search_input') {
      if (name === 'escape') {
        this.state.form = emptyForm();
        return;
      }
      if (name === 'return' || name === 'enter') {
        const q = form.value.trim();
        if (!q) {
          this.state.form = emptyForm();
          return;
        }
        void this.runSearch(q);
        return;
      }
      this.editBuffer('value', str, key, false);
      return;
    }
    if (name === 'return' || name === 'enter') {
      if (!s.result) {
        this.openSearchInput(s.query);
        return;
      }
      if (s.result.items.length) {
        const it = s.result.items[clampIndex(s.selectedIndex, s.result.items.length)];
        this.state.tab = 'memory';
        void this.loadDetail(it.id).then(() => this.draw());
      }
      return;
    }
    if (name === 'up' || name === 'down') {
      if (s.result?.items.length) {
        s.selectedIndex = moveIndex(s.selectedIndex, name === 'up' ? -1 : 1, s.result.items.length);
      }
      return;
    }
    if (str === '/' || name === '/') {
      this.openSearchInput(s.query);
    }
  }

  // ----------------------------------------------------------- maintenance
  private onMaintenanceKey(str: string | undefined, key: KeyInfo): void {
    const name = key.name;
    const form = this.state.form;
    if (form.mode === 'maintenance_confirm') {
      if (name === 'escape') {
        this.state.form = emptyForm();
        return;
      }
      if (name === 'return' || name === 'enter') {
        const expected = form.action === 'clear' ? 'yes' : '确认';
        if (form.value.trim() !== expected) {
          this.setToast(`请输入 ${expected} 确认`, 'warn');
          return;
        }
        void this.executeMaintenance(form.action, true);
        return;
      }
      this.editBuffer('value', str, key, false);
      return;
    }
    if (name === 'up' || name === 'down') {
      this.state.maintenanceIndex = moveIndex(
        this.state.maintenanceIndex,
        name === 'up' ? -1 : 1,
        MAINTENANCE_ACTIONS.length,
      );
      return;
    }
    if (name === 'return' || name === 'enter') {
      const action = MAINTENANCE_ACTIONS[clampIndex(this.state.maintenanceIndex, MAINTENANCE_ACTIONS.length)]?.id;
      if (action) void this.executeMaintenance(action, false);
    }
  }

  private async executeMaintenance(action: string, confirmed: boolean): Promise<void> {
    if (action === 'clear' && !confirmed) {
      this.state.form = { ...emptyForm(), mode: 'maintenance_confirm', action: 'clear', reason: '清空当前项目记忆', value: '', cursor: 0 };
      return;
    }
    this.state.form = emptyForm();
    try {
      if (action === 'install') {
        const res = install(this.cfg, {});
        this.setToast(`已安装：hooks ${res.hooksAdded.length} 项，MCP ${res.configBlockAdded ? '已写入' : '已更新'}，skill ${res.skillInstalled ? '已写入' : '未找到'}`, 'ok');
        await this.refreshChecks();
      } else if (action === 'sync') {
        await this.syncMarkdown();
      } else if (action === 'reonboard') {
        const st = await this.rpc<OnboardingStatus>('onboarding_reset', { cwd: this.state.cwd }, 10_000);
        this.state.onboarding.status = st;
        this.state.onboarding.step = 'welcome';
        this.state.onboarding.plan = null;
        this.state.onboarding.result = null;
        this.state.onboarding.error = null;
        this.state.checksLoaded = false;
        this.state.screen = 'onboarding';
        this.state.detail = null;
        this.setToast('已重置引导标记（未清空记忆）；可重新对当前项目执行一次冷启', 'info');
      } else if (action === 'clear') {
        const res = await this.rpc<{ cleared_items: number; cleared_files: number }>('clear_project', { cwd: this.state.cwd }, 15_000);
        this.setToast(`已清空当前项目记忆：items=${res.cleared_items} files=${res.cleared_files}`, 'ok');
        this.state.detail = null;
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
          this.state.status = null;
          this.setToast('已停用插件：Hook 将静默、MCP 将报错；可在这里再次启用', 'warn');
        }
      }
    } catch (e: any) {
      this.setToast(`操作失败：${String(e?.message ?? e)}`, 'error');
    }
    this.draw();
  }
}

export async function runTui(opts: TuiOptions): Promise<number> {
  const app = new TuiApp(opts);
  return app.run();
}