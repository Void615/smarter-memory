import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ensureSourceActivationState,
  getSourceActivationState,
  markSourceHistoryApplied,
  parseSourceKey,
  resolveActivation,
  type MetaStore,
} from '../src/activation';
import { getConfig } from '../src/config';
import { rawRequest } from '../src/daemon/client';
import { DaemonServer } from '../src/daemon/server';
import { sourceKeyFor } from '../src/discovery';
import { collectDoctorChecks } from '../src/doctor';
import { MockRunner } from '../src/llm/mock-runner';
import { LLMRequest, LLMRunner } from '../src/llm/runner';
import { defaultMemoryConfig } from '../src/memory-config';
import { killProcessTree } from '../src/platform';
import { resolveProject } from '../src/project-resolver';
import { sessionKey } from '../src/session-key';
import { defaults, saveSettings } from '../src/settings';
import { Store } from '../src/store/store';
import type { MemoryConfig, Settings } from '../src/types';
import { canonicalPath, sleep } from '../src/util';
import {
  cleanupSandbox,
  daemonCall,
  makeSandbox,
  stopDaemon,
  waitForDaemon,
  writeJsonl,
  writeResolvedConfig,
  writeSession,
  type Sandbox,
} from './helpers';

const HOOK_JS = path.resolve(__dirname, '..', 'src', 'shell', 'hook.js');
const MCP_JS = path.resolve(__dirname, '..', 'src', 'shell', 'mcp.js');

function runHook(
  sb: Sandbox,
  event: string,
  input: Record<string, unknown>,
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ['--no-warnings', HOOK_JS, event], {
    input: JSON.stringify(input),
    env: { ...process.env, ...sb.env, ...(opts.env ?? {}) },
    cwd: opts.cwd ?? sb.projectDir,
    encoding: 'utf8',
    timeout: 15_000,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

class TestMcpClient {
  private proc: ReturnType<typeof spawn>;
  private buf = '';
  private nextId = 1;
  private waiters = new Map<string, (msg: any) => void>();

  constructor(sb: Sandbox) {
    this.proc = spawn(process.execPath, ['--no-warnings', MCP_JS], {
      env: { ...process.env, ...sb.env },
      cwd: sb.projectDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stdout!.on('data', (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.waiters.has(String(msg.id))) {
          const w = this.waiters.get(String(msg.id))!;
          this.waiters.delete(String(msg.id));
          w(msg);
        }
      }
    });
    this.proc.stderr!.setEncoding('utf8');
    this.proc.stderr!.on('data', () => {});
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(String(id));
        reject(new Error(`mcp timeout: ${method}`));
      }, timeoutMs);
      this.waiters.set(String(id), (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async initialize(): Promise<any> {
    const res = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'sm-test', version: '0.0.1' },
    });
    this.notify('notifications/initialized');
    return res.result;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; payload: any; text: string }> {
    const res = await this.request('tools/call', { name, arguments: args });
    if (res.error) throw new Error(`mcp error: ${JSON.stringify(res.error)}`);
    const result = res.result;
    const text: string = result?.content?.[0]?.text ?? '';
    let payload: any = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
    return { isError: !!result?.isError, payload, text };
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin!.end();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        killProcessTree(this.proc);
        resolve();
      }, 1000);
      this.proc.on('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

function settingsFor(sources: Settings['sources'], extra: Partial<Settings> = {}): Settings {
  const d = defaults();
  return {
    sources,
    modules: d.modules,
    provider: { kind: 'codex' },
    autoEnable: d.autoEnable,
    windowDays: d.windowDays,
    coldStart: d.coldStart,
    ignoreGit: d.ignoreGit,
    overrides: d.overrides,
    ...extra,
  };
}

function singlePageConfig(): MemoryConfig {
  const base = defaultMemoryConfig();
  return {
    ...base,
    pages: [base.pages.find((p) => p.id === 'convention')!],
    dream: { ...base.dream, enabled: false },
  };
}

function writeProjectConfig(sb: Sandbox): void {
  writeResolvedConfig(sb.projectDir, singlePageConfig());
}

interface TurnSpec {
  ms: number;
  role: 'user' | 'assistant';
  text: string;
}

function writeCodexTranscript(file: string, id: string, cwd: string, turns: TurnSpec[], mtimeMs: number): string {
  const records: unknown[] = [
    {
      timestamp: new Date(turns[0]?.ms ?? mtimeMs).toISOString(),
      type: 'session_meta',
      payload: { id, cwd },
    },
    ...turns.map((t) => ({
      timestamp: new Date(t.ms).toISOString(),
      type: 'response_item',
      payload: {
        type: 'message',
        role: t.role,
        content: [{ type: t.role === 'user' ? 'input_text' : 'output_text', text: t.text }],
      },
    })),
  ];
  writeJsonl(file, records);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

function codexSessionFile(sb: Sandbox, id: string): string {
  return path.join(sb.codexHome, 'sessions', `rollout-${id}.jsonl`);
}

function writeClaudeTranscript(file: string, id: string, cwd: string, ms: number, text: string): string {
  writeJsonl(file, [
    { timestamp: new Date(ms).toISOString(), type: 'user', sessionId: id, cwd, uuid: `${id}-u`, message: { role: 'user', content: text } },
    {
      timestamp: new Date(ms + 1000).toISOString(),
      type: 'assistant',
      sessionId: id,
      cwd,
      uuid: `${id}-a`,
      message: { role: 'assistant', content: `已确认 ${text}` },
    },
  ]);
  fs.utimesSync(file, new Date(ms + 1000), new Date(ms + 1000));
  return file;
}

async function waitForLatestCatchup(
  sb: Sandbox,
  minCount = 1,
  timeoutMs = 10_000,
): Promise<{ jobs: any[] }> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const recent = await rawRequest<{ jobs: any[] }>(
        sb.socketPath,
        'recent_jobs',
        { cwd: sb.projectDir, limit: 30 },
        800,
      );
      const catchups = (recent.jobs ?? []).filter((j) => j.kind === 'catchup');
      if (
        catchups.length >= minCount &&
        catchups[0].status !== 'queued' &&
        catchups[0].status !== 'running'
      ) {
        return recent;
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(25);
  }
  throw new Error(`timed out waiting for catchup job: ${String((lastError as any)?.message ?? lastError)}`);
}

function stopInProcessServer(server: DaemonServer, store: Store): void {
  (server as any).shuttingDown = true;
  if ((server as any).idleTimer) clearTimeout((server as any).idleTimer);
  (server as any).server?.close();
  store.close();
}

test('activation: resolveActivation precedence and per-source boundary persistence', () => {
  const unseen = sourceKeyFor('codex', '/work/shop');
  const auto = settingsFor(['codex']);
  const manual = settingsFor(['codex'], { autoEnable: false });
  const excluded = settingsFor(['codex'], { overrides: { [unseen]: 'off' } });

  assert.equal(resolveActivation(manual, unseen), 'off');
  assert.equal(resolveActivation(auto, unseen), 'first');
  assert.equal(resolveActivation(excluded, unseen), 'off');
  assert.equal(resolveActivation(settingsFor(['codex'], { autoEnable: false, overrides: { [unseen]: 'on' } }), unseen), 'active');
  assert.equal(resolveActivation(settingsFor(['claude']), unseen), 'off');
  assert.equal(
    resolveActivation(settingsFor(['claude'], { overrides: { [unseen]: 'on' } }), unseen),
    'off',
    'unselected harness is never enabled by a stale override',
  );
  assert.deepEqual(parseSourceKey(unseen), { harness: 'codex', projectId: '/work/shop' });
  assert.equal(parseSourceKey('not-json'), null);

  const meta = new Map<string, string>();
  const store: MetaStore = {
    getMeta: (k) => meta.get(k) ?? null,
    setMeta: (k, v) => {
      meta.set(k, v);
    },
  };
  const created = ensureSourceActivationState(store, unseen, 1000);
  assert.equal(created.created, true);
  assert.deepEqual(created.state, { enabledAt: 1000, historyApplied: false });
  assert.deepEqual(ensureSourceActivationState(store, unseen, 2000).state, {
    enabledAt: 1000,
    historyApplied: false,
  });
  markSourceHistoryApplied(store, unseen);
  assert.deepEqual(getSourceActivationState(store, unseen), { enabledAt: 1000, historyApplied: true });
  // Existing boundaries are never rewritten.
  assert.equal(ensureSourceActivationState(store, unseen, 3000).state.enabledAt, 1000);
});

test('activation: manual/unselected/explicitly closed sources stay silent without creating project dirs or spools', () => {
  const cases: Array<{ name: string; settings: (sourceKey: string) => Settings; sourceKey?: string }> = [
    {
      name: 'manual-unseen',
      settings: () => settingsFor(['codex'], { autoEnable: false }),
    },
    {
      name: 'explicit-off',
      settings: (sourceKey) => settingsFor(['codex'], { overrides: { [sourceKey]: 'off' } }),
    },
    {
      name: 'unselected-harness',
      settings: (sourceKey) => settingsFor(['claude'], { overrides: { [sourceKey]: 'on' } }),
    },
  ];
  for (const c of cases) {
    const sb = makeSandbox(`activation-off-${c.name}`);
    try {
      const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
      saveSettings(sb.home, c.settings(sourceKey));
      writeSession(sb, {
        id: 'unseen-session',
        cwd: sb.projectDir,
        user: '约定：关停来源不能读取本会话',
        assistant: '确认',
        commands: [],
        files: ['src/a.ts'],
      });
      const res = runHook(sb, 'SessionStart', { session_id: 'current', cwd: sb.projectDir });
      assert.equal(res.status, 0, `${c.name}: ${res.stderr}`);
      assert.equal(res.stdout, '');
      assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false, `${c.name}: no .smemory`);
      assert.equal(fs.existsSync(sb.socketPath), false, `${c.name}: no daemon`);

      // Antigravity still emits `{}` when the source is off.
      const agy = runHook(sb, 'SessionStart', {
        conversationId: 'conv-off',
        workspacePaths: [sb.projectDir],
        hookEventName: 'SessionStart',
      });
      assert.equal(agy.status, 0);
      assert.equal(agy.stdout.trim(), '{}');
      assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);
    } finally {
      cleanupSandbox(sb);
    }
  }
});

test('activation: auto mode cold-starts enabled source once, excludes current source session, and later processes only new content', async () => {
  const sb = makeSandbox('activation-auto-first');
  try {
    const cfgForStore = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
    });
    const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
    saveSettings(
      sb.home,
      settingsFor(['codex'], {
        autoEnable: true,
        coldStart: { mode: 'recent', limit: 3 },
      }),
    );
    writeProjectConfig(sb);
    const now = Date.now();
    for (let i = 1; i <= 6; i++) {
      writeCodexTranscript(
        codexSessionFile(sb, `cold-${i}`),
        `cold-${i}`,
        sb.projectDir,
        [
          { ms: now - i * 60_000 - 5_000, role: 'user', text: `约定：cold-${i} 必须保留边界规则` },
          { ms: now - i * 60_000 - 1_000, role: 'assistant', text: `已确认 cold-${i}。` },
        ],
        now - i * 60_000,
      );
    }
    writeCodexTranscript(
      codexSessionFile(sb, 'cur-1'),
      'cur-1',
      sb.projectDir,
      [{ ms: now - 2_000, role: 'user', text: '约定：当前触发会话不能被处理' }],
      now - 1_000,
    );

    const hook = runHook(sb, 'SessionStart', { session_id: 'cur-1', cwd: sb.projectDir });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout, '');
    assert.equal(await waitForDaemon(sb, 6000), true);
    const first = await waitForLatestCatchup(sb, 1);
    const firstJob = first.jobs.find((j) => j.kind === 'catchup')!;
    assert.equal(firstJob.status, 'done');
    assert.equal(firstJob.trigger, 'auto');
    assert.equal(firstJob.result.mode, 'catchup');
    const processedIds = (firstJob.result.sessions ?? [])
      .filter((s: any) => s.status === 'processed')
      .map((s: any) => s.session_id)
      .sort();
    assert.deepEqual(processedIds, ['cold-1', 'cold-2', 'cold-3']);
    assert.equal(firstJob.result.sessions_selected, 3);
    const skipped = firstJob.result.selection_skipped ?? [];
    assert.equal(skipped.find((s: any) => s.sessionId === 'cur-1')?.reason, 'current_session');
    for (const id of ['cold-4', 'cold-5', 'cold-6']) {
      assert.equal(skipped.find((s: any) => s.sessionId === id)?.reason, 'limit_exceeded');
    }

    // Reopen a cold-capped old session with new turns, add a brand new session, and open another current session.
    await sleep(30);
    const boundaryHint = Date.now();
    const freshMs = boundaryHint + 5_000;
    const reopenedFile = codexSessionFile(sb, 'cold-4');
    writeCodexTranscript(
      reopenedFile,
      'cold-4',
      sb.projectDir,
      [
        { ms: boundaryHint - 60_000, role: 'user', text: '约定：旧的未入选内容不能补录' },
        { ms: freshMs - 1_000, role: 'user', text: '约定：重开后新增的规则必须进入增量' },
        { ms: freshMs, role: 'assistant', text: '已确认新增规则。' },
      ],
      freshMs,
    );
    writeCodexTranscript(
      codexSessionFile(sb, 'fresh-1'),
      'fresh-1',
      sb.projectDir,
      [
        { ms: freshMs - 500, role: 'user', text: '约定：新会话必须处理' },
        { ms: freshMs + 1000, role: 'assistant', text: '已确认新会话。' },
      ],
      freshMs + 1000,
    );

    const secondHook = runHook(sb, 'SessionStart', { session_id: 'cur-2', cwd: sb.projectDir });
    assert.equal(secondHook.status, 0, secondHook.stderr);
    const second = await waitForLatestCatchup(sb, 2);
    const secondJob = second.jobs.find((j) => j.kind === 'catchup')!;
    assert.equal(secondJob.status, 'done');
    const incrementalSessions = (secondJob.result.sessions ?? []).filter((s: any) => s.status === 'processed');
    assert.deepEqual(incrementalSessions.map((s: any) => s.session_id).sort(), ['cold-4', 'fresh-1']);
    const boundary = incrementalSessions[0].incremental_from_ms;
    assert.equal(typeof boundary, 'number');
    assert.ok(incrementalSessions.every((s: any) => s.incremental_from_ms === boundary));
    const secondSkipped = secondJob.result.selection_skipped ?? [];
    assert.equal(secondSkipped.find((s: any) => s.sessionId === 'cold-1')?.reason, 'unchanged');
    assert.equal(secondSkipped.find((s: any) => s.sessionId === 'cold-5')?.reason, 'before_enable');

    await stopDaemon(sb);
    await sleep(80);
    const store = new Store(cfgForStore.dbPath);
    try {
      const state = getSourceActivationState(store, sourceKey);
      assert.ok(state);
      assert.equal(state!.enabledAt, boundary);
      assert.equal(state!.historyApplied, true);
    } finally {
      store.close();
    }
  } finally {
    await stopDaemon(sb).catch(() => {});
    cleanupSandbox(sb);
  }
});

test('activation: manual explicit enable (override on) activates on first hook while manual unseen stays silent', async () => {
  const sb = makeSandbox('activation-manual-on');
  try {
    const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
    saveSettings(
      sb.home,
      settingsFor(['codex'], { autoEnable: false, overrides: { [sourceKey]: 'on' } }),
    );
    writeProjectConfig(sb);
    const now = Date.now();
    writeCodexTranscript(
      codexSessionFile(sb, 'manual-1'),
      'manual-1',
      sb.projectDir,
      [
        { ms: now - 30_000, role: 'user', text: '约定：显式开启后应处理历史' },
        { ms: now - 20_000, role: 'assistant', text: '已确认。' },
      ],
      now - 20_000,
    );
    const hook = runHook(sb, 'SessionStart', { session_id: 'manual-cur', cwd: sb.projectDir });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(await waitForDaemon(sb, 6000), true);
    const recent = await waitForLatestCatchup(sb, 1);
    const job = recent.jobs.find((j) => j.kind === 'catchup')!;
    assert.equal(job.status, 'done');
    assert.deepEqual(
      (job.result.sessions ?? []).filter((s: any) => s.status === 'processed').map((s: any) => s.session_id),
      ['manual-1'],
    );
  } finally {
    await stopDaemon(sb).catch(() => {});
    cleanupSandbox(sb);
  }
});

test('activation: skipping history records the boundary and only new turns after enable are processed', async () => {
  const sb = makeSandbox('activation-skip-history');
  try {
    const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
    saveSettings(
      sb.home,
      settingsFor(['codex'], {
        autoEnable: true,
        coldStart: { mode: 'skip', limit: 5 },
      }),
    );
    writeProjectConfig(sb);
    const now = Date.now();
    const oldFile = codexSessionFile(sb, 'old-1');
    writeCodexTranscript(
      oldFile,
      'old-1',
      sb.projectDir,
      [
        { ms: now - 120_000, role: 'user', text: '约定：跳过历史时旧内容不能补录' },
        { ms: now - 110_000, role: 'assistant', text: '旧回复' },
      ],
      now - 100_000,
    );

    const hook1 = runHook(sb, 'SessionStart', { session_id: 'cur-skip-1', cwd: sb.projectDir });
    assert.equal(hook1.status, 0, hook1.stderr);
    assert.equal(await waitForDaemon(sb, 6000), true);
    const first = await waitForLatestCatchup(sb, 1);
    const job1 = first.jobs.find((j) => j.kind === 'catchup')!;
    assert.equal(job1.status, 'done');
    assert.equal(job1.result.sessions_processed, 0);
    assert.equal((job1.result.sessions ?? []).length, 0);
    assert.ok(
      (job1.result.selection_skipped ?? []).some((s: any) => s.sessionId === 'old-1' && s.reason === 'history_skipped'),
    );

    // Reopen the old session with a turn after the recorded boundary.
    await sleep(30);
    const freshMs = Date.now() + 5_000;
    writeCodexTranscript(
      oldFile,
      'old-1',
      sb.projectDir,
      [
        { ms: now - 120_000, role: 'user', text: '约定：跳过历史时旧内容不能补录' },
        { ms: now - 110_000, role: 'assistant', text: '旧回复' },
        { ms: freshMs, role: 'user', text: '约定：启用后 reopen 的新增规则' },
        { ms: freshMs + 1000, role: 'assistant', text: '已确认新增。' },
      ],
      freshMs + 1000,
    );
    const hook2 = runHook(sb, 'SessionStart', { session_id: 'cur-skip-2', cwd: sb.projectDir });
    assert.equal(hook2.status, 0, hook2.stderr);
    const second = await waitForLatestCatchup(sb, 2);
    const job2 = second.jobs.find((j) => j.kind === 'catchup')!;
    const processed = (job2.result.sessions ?? []).filter((s: any) => s.status === 'processed');
    assert.deepEqual(processed.map((s: any) => s.session_id), ['old-1']);
    assert.equal(typeof processed[0].incremental_from_ms, 'number');

    await stopDaemon(sb);
    await sleep(80);
    const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome });
    const store = new Store(cfg.dbPath);
    try {
      assert.equal(getSourceActivationState(store, sourceKey)?.historyApplied, true);
    } finally {
      store.close();
    }
  } finally {
    await stopDaemon(sb).catch(() => {});
    cleanupSandbox(sb);
  }
});

test('activation: same session ID in two harnesses keeps separate source progress and current-session exclusion', async () => {
  const sb = makeSandbox('activation-cross-harness');
  try {
    saveSettings(sb.home, settingsFor(['codex', 'claude'], { autoEnable: true }));
    writeProjectConfig(sb);
    const now = Date.now();
    writeCodexTranscript(
      codexSessionFile(sb, 'shared-1'),
      'shared-1',
      sb.projectDir,
      [
        { ms: now - 20_000, role: 'user', text: '约定：Codex 来源的同 ID 会话' },
        { ms: now - 19_000, role: 'assistant', text: '已确认 codex。' },
      ],
      now - 18_000,
    );
    const claudeFile = path.join(sb.claudeHome, 'projects', 'shop', 'shared-1.jsonl');
    fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
    writeClaudeTranscript(claudeFile, 'shared-1', sb.projectDir, now - 15_000, '约定：Claude 来源的同 ID 会话必须处理');
    fs.utimesSync(claudeFile, new Date(now - 15_000), new Date(now - 15_000));

    // Triggering with the Codex session ID excludes only the Codex source-qualified session.
    const hook = runHook(sb, 'SessionStart', { session_id: 'shared-1', cwd: sb.projectDir });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(await waitForDaemon(sb, 6000), true);
    const recent = await waitForLatestCatchup(sb, 1);
    const job = recent.jobs.find((j) => j.kind === 'catchup')!;
    assert.equal(job.status, 'done');
    const processed = (job.result.sessions ?? []).filter((s: any) => s.status === 'processed');
    assert.deepEqual(processed.map((s: any) => s.session_id), ['shared-1']);
    assert.equal(processed[0].source_key, sourceKeyFor('claude', canonicalPath(sb.projectDir)));
    assert.ok(
      (job.result.selection_skipped ?? []).some(
        (s: any) =>
          s.sessionId === 'shared-1' &&
          s.sourceKey === sourceKeyFor('codex', canonicalPath(sb.projectDir)) &&
          s.reason === 'current_session',
      ),
    );
  } finally {
    await stopDaemon(sb).catch(() => {});
    cleanupSandbox(sb);
  }
});

test('activation: spool replay recomputes current settings, records the boundary, and matches live hook processing', async () => {
  const sb = makeSandbox('activation-replay');
  const cfg = getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    socketPath: sb.socketPath,
    debounceMs: 10,
    idleTimeoutMs: 60_000,
    dreamAuto: false,
  });
  const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
  writeProjectConfig(sb);
  const now = Date.now();
  const boundary = now - 30_000;
  writeCodexTranscript(
    codexSessionFile(sb, 'replayed-old'),
    'replayed-old',
    sb.projectDir,
    [
      { ms: boundary - 20_000, role: 'user', text: '约定：启用前的旧会话内容' },
      { ms: boundary - 10_000, role: 'assistant', text: '旧回复' },
    ],
    boundary - 5_000,
  );
  saveSettings(sb.home, settingsFor(['codex'], { autoEnable: true }));

  const store = new Store(cfg.dbPath);
  const project = resolveProject({ cwd: sb.projectDir });
  store.upsertProject(project);
  const calls: LLMRequest[] = [];
  const inner = new MockRunner();
  const runner: LLMRunner = {
    name: 'capture',
    async run(req) {
      calls.push(req);
      return inner.run(req);
    },
  };
  fs.mkdirSync(cfg.spoolDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfg.spoolDir, '1-100.json'),
    JSON.stringify({
      event: 'SessionStart',
      session_id: 'replayed-current',
      cwd: sb.projectDir,
      harness: 'codex',
      sourceKey,
      received_at: boundary,
    }),
  );
  const server = new DaemonServer(cfg, store, runner);
  assert.equal(await server.listen(), true);
  try {
    await server.startBackgroundWork();
    await rawRequest(cfg.socketPath, 'drain', {}, 15_000);
    assert.ok(calls.length > 0, 'spool replay should run cold-start history generation');
    const state = getSourceActivationState(store, sourceKey);
    assert.deepEqual(state, { enabledAt: boundary, historyApplied: true });
    const replayedKey = sessionKey({ sourceKey, sessionId: 'replayed-old' });
    assert.ok(store.listSessionHashes(project.project_key)[replayedKey]);

    // A live hook after daemon startup uses the same boundary incrementally.
    const freshMs = Date.now() + 2_000;
    writeCodexTranscript(
      codexSessionFile(sb, 'live-new'),
      'live-new',
      sb.projectDir,
      [
        { ms: freshMs, role: 'user', text: '约定：启动后新会话只走增量' },
        { ms: freshMs + 1000, role: 'assistant', text: '已确认。' },
      ],
      freshMs + 1000,
    );
    const hookRes = await rawRequest<any>(
      cfg.socketPath,
      'hook',
      {
        event: 'SessionStart',
        session_id: 'live-current',
        cwd: sb.projectDir,
        harness: 'codex',
        sourceKey,
      },
      5_000,
    );
    assert.equal(hookRes.note, 'enqueued');
    await rawRequest(cfg.socketPath, 'drain', {}, 15_000);
    const recent = store.listRecentJobs(project.project_key, 10);
    const catchup = recent.find((j) => j.kind === 'catchup' && j.status === 'done');
    assert.ok(catchup);
    const result = JSON.parse(catchup!.payload).result;
    const processed = (result.sessions ?? []).filter((s: any) => s.status === 'processed');
    assert.deepEqual(processed.map((s: any) => s.session_id), ['live-new']);
    assert.equal(processed[0].incremental_from_ms, boundary);
    assert.equal(getSourceActivationState(store, sourceKey)?.enabledAt, boundary);
  } finally {
    stopInProcessServer(server, store);
    cleanupSandbox(sb);
  }
});

test('activation: spool replay skips a source closed by current settings without enqueueing or calling the model', async () => {
  for (const variant of ['explicit-off', 'unselected'] as const) {
    const sb = makeSandbox(`activation-replay-off-${variant}`);
    const cfg = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
      socketPath: sb.socketPath,
      debounceMs: 10,
      idleTimeoutMs: 60_000,
      dreamAuto: false,
    });
    const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
    writeProjectConfig(sb);
    writeCodexTranscript(
      codexSessionFile(sb, 'replayed-disabled'),
      'replayed-disabled',
      sb.projectDir,
      [
        { ms: Date.now() - 20_000, role: 'user', text: '约定：已关闭来源的 spool 不能触发' },
        { ms: Date.now() - 10_000, role: 'assistant', text: '确认' },
      ],
      Date.now() - 15_000,
    );
    saveSettings(
      sb.home,
      variant === 'explicit-off'
        ? settingsFor(['codex'], { autoEnable: true, overrides: { [sourceKey]: 'off' } })
        : settingsFor(['claude'], { autoEnable: true }),
    );
    const store = new Store(cfg.dbPath);
    const calls: LLMRequest[] = [];
    const inner = new MockRunner();
    const runner: LLMRunner = {
      name: 'capture',
      async run(req) {
        calls.push(req);
        return inner.run(req);
      },
    };
    fs.mkdirSync(cfg.spoolDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfg.spoolDir, '1-100.json'),
      JSON.stringify({
        event: 'SessionStart',
        session_id: 'closed-current',
        cwd: sb.projectDir,
        harness: 'codex',
        sourceKey,
        received_at: Date.now(),
      }),
    );
    const server = new DaemonServer(cfg, store, runner);
    assert.equal(await server.listen(), true);
    try {
      await server.startBackgroundWork();
      await rawRequest(cfg.socketPath, 'drain', {}, 5_000);
      assert.equal(store.listRecentJobs(resolveProject({ cwd: sb.projectDir }).project_key, 10).length, 0);
      assert.equal(calls.length, 0);
      assert.equal(getSourceActivationState(store, sourceKey), null);
    } finally {
      stopInProcessServer(server, store);
      cleanupSandbox(sb);
    }
  }
});

test('activation: enabled source without history completes as configured empty state with zero model calls', async () => {
  const sb = makeSandbox('activation-no-history');
  try {
    saveSettings(sb.home, settingsFor(['codex'], { autoEnable: true }));
    const hook = runHook(sb, 'SessionStart', { session_id: 'empty-cur', cwd: sb.projectDir });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(await waitForDaemon(sb, 6000), true);
    const recent = await waitForLatestCatchup(sb, 1);
    const job = recent.jobs.find((j) => j.kind === 'catchup')!;
    assert.equal(job.status, 'done');
    assert.equal(job.result.sessions_processed, 0);
    assert.equal(job.result.sessions_selected, 0);
    assert.equal(job.result.note, 'no_history');
    const metrics = await daemonCall<any>(sb, 'metrics', {}, 5000);
    assert.equal(metrics.llm_calls, 0);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory', 'config.yaml')), false);
    await stopDaemon(sb);
    await sleep(80);
    const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome });
    const store = new Store(cfg.dbPath);
    try {
      assert.equal(
        getSourceActivationState(store, sourceKeyFor('codex', canonicalPath(sb.projectDir)))?.historyApplied,
        true,
      );
    } finally {
      store.close();
    }
  } finally {
    await stopDaemon(sb).catch(() => {});
    cleanupSandbox(sb);
  }
});

test('activation: MCP empty-project queries and doctor do not create project data; closed sources keep shared knowledge readable', async () => {
  const sb = makeSandbox('activation-mcp-doctor');
  try {
    // Doctor on a fresh directory must not create .smemory or the user home directory.
    const doctorProject = path.join(sb.root, 'doctor-fresh');
    const doctorHome = path.join(sb.root, 'doctor-home-missing');
    fs.mkdirSync(doctorProject, { recursive: true });
    const doctorCfg = getConfig({
      cwd: doctorProject,
      home: doctorHome,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
    });
    await collectDoctorChecks(doctorCfg, {
      probeDaemon: false,
      target: 'codex',
      settings: settingsFor(['codex']),
    });
    assert.equal(fs.existsSync(path.join(doctorProject, '.smemory')), false);
    assert.equal(fs.existsSync(doctorHome), false);

    const client = new TestMcpClient(sb);
    try {
      await client.initialize();
      const emptyDir = path.join(sb.root, 'mcp-empty');
      fs.mkdirSync(emptyDir, { recursive: true });
      const pages = await client.callTool('memory_pages', { cwd: emptyDir });
      assert.equal(pages.isError, false);
      assert.equal(pages.payload.pages.length > 0, true);
      assert.equal(pages.payload.pages.every((p: any) => p.count === 0), true);
      const search = await client.callTool('memory_search', { page: 'convention', query: 'x', cwd: emptyDir });
      assert.equal(search.isError, false);
      assert.equal(search.payload.result_count, 0);
      const edit = await client.callTool('memory_edit', { id: 'itm_missing', title: 'x', cwd: emptyDir });
      assert.equal(edit.isError, true);
      assert.equal(fs.existsSync(path.join(emptyDir, '.smemory')), false);

      // Seed shared knowledge at the landing root, close every source, and verify mounted MCP still reads it.
      const project = resolveProject({ cwd: sb.projectDir });
      const cfg = getConfig({ cwd: sb.projectDir, home: sb.home, codexHome: sb.codexHome, geminiHome: sb.geminiHome, claudeHome: sb.claudeHome });
      const store = new Store(cfg.dbPath);
      try {
        store.upsertProject(project);
        store.createItem({
          project_key: project.project_key,
          page: 'convention',
          title: '共享约定保留',
          fields: { rule: '关闭来源后仍可读取', scope: 'all', why: 'shared' },
          protection: 0,
          source: 'deposit',
        });
      } finally {
        store.close();
      }
      const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
      saveSettings(sb.home, settingsFor(['codex'], { autoEnable: true, overrides: { [sourceKey]: 'off' } }));
      const shared = await client.callTool('memory_search', { page: 'convention', query: '共享约定', cwd: sb.projectDir });
      assert.equal(shared.isError, false);
      assert.equal(shared.payload.result_count, 1);
      assert.equal(shared.payload.items[0].title, '共享约定保留');
    } finally {
      await client.close();
    }
  } finally {
    await stopDaemon(sb).catch(() => {});
    cleanupSandbox(sb);
  }
});
