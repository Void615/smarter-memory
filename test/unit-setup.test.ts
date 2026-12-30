import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { getSourceActivationState } from '../src/activation';
import { getConfig } from '../src/config';
import { rawRequest } from '../src/daemon/client';
import { defaultIpcPath } from '../src/platform';
import { buildFactPack } from '../src/deposit/stage1';
import { sourceKeyFor } from '../src/discovery';
import { applyInstall, planInstall } from '../src/installer';
import { defaultMemoryConfig } from '../src/memory-config';
import {
  applySetup,
  buildSetupOptions,
  checkSetup,
  inspectSetup,
  planSetup,
  SetupError,
  trialSetup,
} from '../src/setup';
import { runSetupCli, setupHelp } from '../src/setup-cli';
import { defaults, saveSettings } from '../src/settings';
import { Store } from '../src/store/store';
import type { HarnessModules, MemoryConfig, Settings, SetupDraft } from '../src/types';
import { canonicalPath, sha256 } from '../src/util';
import {
  cleanupSandbox,
  makeSandbox,
  stopDaemon,
  writeJsonl,
  writeResolvedConfig,
  writeSession,
  type Sandbox,
} from './helpers';

const DAY_MS = 24 * 60 * 60 * 1000;

function cfgFor(sb: Sandbox) {
  const projectDir = path.join(sb.projectDir, '.smemory');
  const runtimeDir = path.join(projectDir, 'runtime');
  return getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    settingsPath: path.join(sb.home, 'config.yaml'),
    projectRoot: sb.projectDir,
    projectDir,
    configPath: path.join(projectDir, 'config.yaml'),
    memoryMdPath: path.join(projectDir, 'MEMORY.md'),
    pinnedMdPath: path.join(projectDir, 'PINNED.md'),
    wikiDir: path.join(projectDir, 'wiki'),
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    dbPath: path.join(projectDir, 'memory.db'),
    runtimeDir,
    spoolDir: path.join(runtimeDir, 'spool'),
    socketPath: sb.socketPath,
    pidPath: path.join(runtimeDir, 'daemon.pid'),
    logPath: path.join(runtimeDir, 'daemon.log'),
    disableFlagPath: path.join(sb.home, 'disabled'),
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
    dreamAuto: false,
  });
}

function cfgForRoot(sb: Sandbox, root: string) {
  if (path.resolve(root) === path.resolve(sb.projectDir)) return cfgFor(sb);
  const projectDir = path.join(root, '.smemory');
  const runtimeDir = path.join(projectDir, 'runtime');
  return getConfig({
    cwd: root,
    home: sb.home,
    settingsPath: path.join(sb.home, 'config.yaml'),
    projectRoot: root,
    projectDir,
    configPath: path.join(projectDir, 'config.yaml'),
    memoryMdPath: path.join(projectDir, 'MEMORY.md'),
    pinnedMdPath: path.join(projectDir, 'PINNED.md'),
    wikiDir: path.join(projectDir, 'wiki'),
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    dbPath: path.join(projectDir, 'memory.db'),
    runtimeDir,
    spoolDir: path.join(runtimeDir, 'spool'),
    socketPath: defaultIpcPath(projectDir),
    pidPath: path.join(runtimeDir, 'daemon.pid'),
    logPath: path.join(runtimeDir, 'daemon.log'),
    disableFlagPath: path.join(sb.home, 'disabled'),
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
    dreamAuto: false,
  });
}

async function stopRootDaemon(rootCfg: ReturnType<typeof cfgFor>): Promise<void> {
  try {
    await rawRequest(rootCfg.socketPath, 'shutdown', {}, 800);
  } catch {
    /* ignore */
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    try {
      await rawRequest(rootCfg.socketPath, 'ping', {}, 120);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.set(full, '<dir>');
        walk(full);
      } else if (entry.isFile()) {
        try {
          out.set(full, sha256(fs.readFileSync(full)));
        } catch {
          out.set(full, '<unreadable>');
        }
      }
    }
  };
  walk(root);
  return out;
}

function diffPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => before.get(key) !== after.get(key)).sort();
}

function allOffModules(): Record<'codex' | 'claude' | 'antigravity', HarnessModules> {
  const off = (): HarnessModules => ({ guidance: false, mcp: false, hook: false, dreaming: false, skill: false });
  return { codex: off(), claude: off(), antigravity: off() };
}

function touch(file: string, ms: number): void {
  fs.utimesSync(file, new Date(ms), new Date(ms));
}

function writeClaudeSession(sb: Sandbox, id: string, cwd: string, mtimeMs: number, text: string): string {
  const dir = path.join(sb.claudeHome, 'projects', '-shop');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  writeJsonl(file, [
    {
      timestamp: new Date(mtimeMs - 1000).toISOString(),
      type: 'user',
      sessionId: id,
      cwd,
      uuid: `${id}-u`,
      message: { role: 'user', content: text },
    },
    {
      timestamp: new Date(mtimeMs).toISOString(),
      type: 'assistant',
      sessionId: id,
      cwd,
      uuid: `${id}-a`,
      message: { role: 'assistant', content: `已确认：${text}` },
    },
  ]);
  touch(file, mtimeMs);
  return file;
}

function setEnv(values: Record<string, string | undefined>): () => void {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    prev.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function sandboxEnv(sb: Sandbox, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    SMARTER_MEMORY_HOME: sb.home,
    SMARTER_MEMORY_CODEX_HOME: sb.codexHome,
    SMARTER_MEMORY_GEMINI_HOME: sb.geminiHome,
    SMARTER_MEMORY_CLAUDE_HOME: sb.claudeHome,
    SMARTER_MEMORY_AGENTS_HOME: path.join(sb.root, 'agents'),
    SMARTER_MEMORY_LLM: 'mock',
    SMARTER_MEMORY_DREAM_AUTO: 'false',
    SMARTER_MEMORY_DEBOUNCE_MS: '20',
    SMARTER_MEMORY_IDLE_TIMEOUT_MS: '60000',
    SMARTER_MEMORY_START_WAIT_MS: '3000',
    ...extra,
  };
}

interface StubRequest {
  url: string;
  body: any;
  prompt: string;
}

interface Stub {
  baseUrl: string;
  requests: StubRequest[];
  close: () => Promise<void>;
}

async function startStub(
  handler: (req: StubRequest, res: http.ServerResponse) => void,
): Promise<Stub> {
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body: any = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      const prompt = messages.map((m: any) => String(m?.content ?? '')).join('\n');
      const captured: StubRequest = { url: req.url ?? '', body, prompt };
      requests.push(captured);
      handler(captured, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      await closed;
    },
  };
}

function respondJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function chatCompletion(content: string, usage = { prompt_tokens: 12, completion_tokens: 5 }): unknown {
  return {
    id: 'chatcmpl-setup',
    model: 'chosen',
    choices: [{ index: 0, message: { role: 'assistant', content } }],
    usage,
  };
}

function apiProvider(baseUrl: string, keyEnv = 'SM_TEST_SETUP_KEY', model = 'chosen') {
  return { kind: 'api' as const, baseUrl, model, keyEnv };
}

function draftFor(
  provider: SetupDraft['provider'],
  overrides: Partial<SetupDraft> = {},
): Partial<SetupDraft> {
  return {
    sources: ['codex'],
    modules: allOffModules(),
    autoEnable: true,
    windowDays: 7,
    coldStart: { mode: 'recent', limit: 5 },
    ignoreGit: false,
    overrides: {},
    ...(provider ? { provider } : {}),
    ...overrides,
  };
}

// --------------------------------------------------------------------------- tests

test('setup empty config: options/inspect/check/plan are read-only; missing provider blocks authorization and execution', async () => {
  const sb = makeSandbox('setup-empty');
  try {
    const cfg = cfgFor(sb);
    const before = snapshotTree(sb.root);

    const options = buildSetupOptions(cfg);
    assert.equal(options.stages.length, 7);
    assert.deepEqual(options.stages.map((s) => s.id), [
      'understand',
      'sources',
      'provider',
      'authorization',
      'strategy',
      'confirm',
      'execute',
    ]);
    assert.equal(options.modules.length, 4);
    assert.equal(options.dreaming.default, false);
    assert.ok(options.modules.some((m) => m.id === 'hook' && /异步/.test(m.impact)));
    assert.ok(options.hosts.some((h) => h.id === 'codex'));
    assert.ok(options.hosts.some((h) => h.id === 'claude'));
    assert.ok(options.hosts.some((h) => h.id === 'antigravity'));
    assert.equal(options.defaults.provider, undefined);
    assert.equal(options.usage.reference.recorded_at, '2026-12-28');

    const inspect = inspectSetup(cfg);
    assert.equal(inspect.setup_state, 'new');
    assert.equal(inspect.settings.exists, false);
    assert.equal(inspect.existing_install, false);
    assert.equal(inspect.provider.configured, false);
    assert.equal(inspect.status.totals.active, 0);
    assert.deepEqual(inspect.history, []);
    assert.equal(inspect.agents.length, 3);
    assert.ok(inspect.agents.every((a) => a.projects.length === 0));

    const check = await checkSetup(cfg);
    assert.equal(check.ok, false);
    assert.equal(check.authorization_ready, false);
    assert.equal(check.execution_ready, false);
    assert.equal(check.trial_ready, false);
    assert.equal(check.provider.source, 'missing');
    assert.equal(check.provider.needs_trial_request, false);
    assert.ok(check.blockers.some((b) => b.code === 'provider_missing' && b.stage === 'provider'));
    assert.ok(check.blockers.some((b) => b.code === 'sources_missing'));
    assert.equal(check.confirmation.model_calls, 0);

    const plan = await planSetup(cfg);
    assert.equal(plan.ready, false);
    assert.equal(plan.selection.selected.length, 0);
    assert.equal(plan.provider.configured, false);
    assert.ok(plan.blockers.some((b) => b.code === 'provider_missing'));
    assert.equal(plan.confirmation.model_calls, 0);
    assert.ok(plan.install);
    assert.ok(Array.isArray(plan.manualSteps));
    assert.ok(plan.usage);

    await assert.rejects(
      () => applySetup(cfg, { plan, confirm: false }),
      (err: any) => err instanceof SetupError && err.code === 'CONFIRMATION_REQUIRED',
    );
    const blockedApply = await applySetup(cfg, { plan, confirm: true });
    assert.equal(blockedApply.ok, false);
    assert.equal(blockedApply.steps[0].status, 'failed');
    assert.equal(blockedApply.steps[0].error, 'plan_not_ready');
    assert.equal(blockedApply.verification.state, 'failed');

    const blockedTrial = await trialSetup(cfg, {
      confirm: true,
      session: { sourceKey: sourceKeyFor('codex', canonicalPath(sb.projectDir)), sessionId: 'missing' },
    });
    assert.equal(blockedTrial.ok, false);
    assert.equal(blockedTrial.error, 'provider_missing');
    assert.deepEqual(blockedTrial.calls, []);
    assert.equal(blockedTrial.call_count, 0);
    assert.deepEqual(blockedTrial.writes, []);

    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);
    assert.equal(fs.existsSync(sb.socketPath), false);
  } finally {
    cleanupSandbox(sb);
  }
});

test('setup preview: two sources select 5+3 sessions with zero file writes and zero model calls; missing provider cannot execute', async () => {
  const sb = makeSandbox('setup-preview');
  const stub = await startStub((_req, res) => respondJson(res, 200, chatCompletion('{"operations":[]}')));
  const restoreEnv = setEnv({ SM_TEST_SETUP_KEY: 'sk-test-setup-preview' });
  try {
    const now = Date.now();
    const codexKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
    const claudeKey = sourceKeyFor('claude', canonicalPath(sb.projectDir));

    // Codex: 8 eligible candidates (including a shared ID), one exact-7-day boundary record, one current session.
    const codexIds = ['shared-1', ...Array.from({ length: 7 }, (_, i) => `c1-${i + 2}`)];
    codexIds.forEach((id, idx) => {
      const file = writeSession(sb, {
        id,
        cwd: sb.projectDir,
        user: `约定：codex-${id} 必须流式写入`,
        assistant: `已按约定处理 ${id}，涉及文件: src/${id}.ts`,
        commands: [{ cmd: 'npm test', output: 'Tests: 1 passed', exit: 0 }],
        files: [`src/${id}.ts`],
      });
      touch(file, now - (idx + 1) * 60_000);
    });
    const boundary = writeSession(sb, {
      id: 'c1-boundary',
      cwd: sb.projectDir,
      user: '约定：恰好七天的旧记录必须排除',
      assistant: '旧记录',
      commands: [],
      files: ['src/old.ts'],
    });
    touch(boundary, now - 7 * DAY_MS - 5_000);
    const current = writeSession(sb, {
      id: 'current-1',
      cwd: sb.projectDir,
      user: '约定：当前触发会话必须排除',
      assistant: '当前会话',
      commands: [],
      files: ['src/current.ts'],
    });
    touch(current, now - 500);

    // Claude: 3 eligible candidates including the same host-native ID as Codex.
    const claudeIds = ['shared-1', 'cl2-2', 'cl2-3'];
    claudeIds.forEach((id, idx) => {
      writeClaudeSession(sb, id, sb.projectDir, now - (idx + 1) * 90_000, `约定：claude-${id} 必须记录`);
    });

    const cfg = cfgFor(sb);
    const before = snapshotTree(sb.root);
    const common = {
      sources: ['codex', 'claude'] as const,
      coldStart: { mode: 'recent' as const, limit: 5 },
      modules: allOffModules(),
      ignoreGit: false,
      overrides: {},
      currentSession: { sourceKey: codexKey, sessionId: 'current-1' },
    };

    const planMissing = await planSetup(cfg, {
      draft: { ...common, sources: [...common.sources] },
    });
    assert.equal(planMissing.ready, false);
    assert.ok(planMissing.blockers.some((b) => b.code === 'provider_missing'));
    assert.equal(planMissing.selection.selected.length, 8);

    const plan = await planSetup(cfg, {
      draft: {
        ...common,
        sources: [...common.sources],
        provider: apiProvider(stub.baseUrl),
      },
    });
    const after = snapshotTree(sb.root);
    const previewWrites = diffPaths(before, after).length;
    const previewCalls = stub.requests.length;
    assert.equal(plan.ready, true);
    assert.equal(plan.selection.selected.length, 8);
    assert.equal(plan.selection.selected.filter((s) => s.sourceKey === codexKey).length, 5);
    assert.equal(plan.selection.selected.filter((s) => s.sourceKey === claudeKey).length, 3);
    const shared = plan.selection.selected.filter((s) => s.sessionId === 'shared-1');
    assert.equal(shared.length, 2);
    assert.notEqual(shared[0].sourceKey, shared[1].sourceKey);
    assert.equal(
      plan.selection.skipped.some((s) => s.sessionId === 'current-1' && s.reason === 'current_session'),
      true,
    );
    assert.equal(
      plan.selection.selected.some((s) => s.sessionId === 'c1-boundary'),
      false,
      'session outside the rolling window is never selected',
    );
    assert.equal(
      plan.selection.skipped.some((s) => s.sessionId === 'c1-boundary'),
      false,
      'outside-window sessions are not discovered as in-window candidates',
    );
    assert.equal(
      plan.selection.skipped.some((s) => s.sourceKey === codexKey && s.reason === 'limit_exceeded'),
      true,
    );
    assert.equal(plan.usage.sessions, 8);
    assert.equal(plan.usage.estimate.known, false);
    assert.equal(plan.usage.estimate.sessions, 8);
    assert.equal(plan.confirmation.model_calls, 0);
    assert.ok(plan.provider.needs_trial_request, 'local provider passes; trial request is how connectivity gets verified');
    assert.equal(plan.provider.trial_requires_consent, true);

    assert.equal(plan.selection.selected.length, 8);
    assert.equal(previewWrites, 0);
    assert.equal(previewCalls, 0);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);

    // Missing provider cannot authorize/execute, and cancel/preview leaves files untouched.
    assert.equal(planMissing.ready, false);
    const applyBlocked = await applySetup(cfg, { plan: planMissing, confirm: true });
    assert.equal(applyBlocked.ok, false);
    assert.equal(applyBlocked.steps[0].error, 'plan_not_ready');
    assert.equal(stub.requests.length, 0);

    const trialBlocked = await trialSetup(cfg, {
      plan: planMissing,
      session: { sourceKey: codexKey, sessionId: 'shared-1' },
      confirm: true,
    });
    assert.equal(trialBlocked.ok, false);
    assert.equal(trialBlocked.error, 'provider_missing');
    assert.equal(trialBlocked.call_count, 0);
    assert.equal(stub.requests.length, 0);

    await assert.rejects(
      () => trialSetup(cfg, { plan, session: { sourceKey: codexKey, sessionId: 'shared-1' } }),
      (err: any) => err instanceof SetupError && err.code === 'CONFIRMATION_REQUIRED',
    );
    assert.equal(previewCalls, 0);
    assert.equal(stub.requests.length, 0);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
  } finally {
    restoreEnv();
    await stub.close();
    cleanupSandbox(sb);
  }
});

test('setup configured but host trust pending: check/inspect expose pending trust; apply writes only the confirmed preview', async () => {
  const sb = makeSandbox('setup-trust');
  const stub = await startStub((_req, res) => respondJson(res, 200, chatCompletion('{"operations":[]}')));
  const restoreEnv = setEnv({ SM_TEST_SETUP_KEY: 'sk-test-setup-trust' });
  try {
    const cfg = cfgFor(sb);
    const provider = apiProvider(stub.baseUrl);
    const settings: Settings = {
      ...defaults(),
      sources: ['codex'],
      provider,
      coldStart: { mode: 'skip', limit: defaults().coldStart.limit },
    };
    saveSettings(sb.home, settings);
    applyInstall(planInstall(cfg, settings, [sb.projectDir]));
    assert.ok(fs.existsSync(path.join(sb.codexHome, 'hooks.json')));
    assert.equal(fs.existsSync(cfg.manifestPath), true);

    const inspect = inspectSetup(cfg);
    assert.equal(inspect.setup_state, 'configured');
    assert.equal(inspect.existing_install, true);
    const codex = inspect.agents.find((a) => a.harness === 'codex')!;
    assert.equal(codex.selected, true);
    assert.equal(codex.readiness.trust, 'pending');
    assert.ok(inspect.manual_steps.some((s) => s.harness === 'codex' && s.action === 'trust-hooks'));
    const claude = inspect.agents.find((a) => a.harness === 'claude')!;
    assert.equal(claude.selected, false);

    const check = await checkSetup(cfg);
    assert.equal(check.ok, true);
    assert.equal(check.trial_ready, true);
    assert.equal(check.provider.needs_trial_request, true);
    assert.equal(check.provider.trial_requires_consent, true);
    assert.equal(check.provider.local.ok, true);
    assert.equal(check.hosts.find((h) => h.harness === 'codex')?.trust, 'pending');
    assert.ok(check.manual_steps.some((s) => s.action === 'trust-hooks'));

    const before = snapshotTree(sb.root);
    const plan = await planSetup(cfg);
    assert.equal(plan.ready, true);
    assert.equal(plan.selection.selected.length, 0);
    assert.equal(plan.selection.mode, 'cold');
    assert.ok(plan.manualSteps.some((s) => s.action === 'trust-hooks'));
    assert.equal(stub.requests.length, 0);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);

    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.steps.find((s) => s.id === 'settings')?.status, 'unchanged');
    assert.equal(applied.steps.find((s) => s.id === 'install')?.status, 'unchanged');
    assert.equal(applied.steps.find((s) => s.id === 'project')?.status, 'applied');
    assert.equal(applied.steps.find((s) => s.id === 'generate')?.status, 'skipped');
    assert.equal(applied.steps.find((s) => s.id === 'generate')?.detail, 'history_skipped');
    assert.equal(applied.verification.state, 'pending_trust');
    assert.ok(applied.verification.states.includes('pending_trust'));
    assert.equal(applied.verification.host_trust.status, 'pending');
    assert.ok(applied.verification.host_trust.steps.some((s) => s.action === 'trust-hooks'));
    assert.equal(applied.verification.tools.status, 'available');
    assert.equal(applied.verification.retrieval.status, 'not_run');
    assert.equal(stub.requests.length, 0);

    const after = snapshotTree(sb.root);
    assert.deepEqual(
      diffPaths(before, after).filter((p) => p !== path.join(sb.projectDir, '.smemory')),
      [cfg.configPath],
    );
    assert.equal(fs.existsSync(cfg.dbPath), false, 'no-history apply does not create an empty database');
    assert.equal(fs.readFileSync(cfg.configPath, 'utf8').includes('pages:'), true);
  } finally {
    restoreEnv();
    await stub.close();
    cleanupSandbox(sb);
  }
});

test('setup apply generates once, reconfiguring does not repeat cold start, and closed/unselected sources stay excluded', async () => {
  const sb = makeSandbox('setup-reconfigure');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_SETUP_KEY: 'sk-test-setup-apply' }));
  try {
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      const file = writeSession(sb, {
        id: `gen-${i}`,
        cwd: sb.projectDir,
        user: `约定：gen-${i} 必须保留流式导出规则`,
        assistant: `已确认 gen-${i} 并修改 src/export-${i}.ts`,
        commands: [{ cmd: 'npm test', output: 'Tests: 3 passed', exit: 0 }],
        files: [`src/export-${i}.ts`],
      });
      touch(file, now - i * 60_000);
    }
    writeClaudeSession(sb, 'claude-extra', sb.projectDir, now - 30_000, '约定：未勾选来源的会话不能被选择');
    fs.mkdirSync(path.join(sb.projectDir, '.git'));
    const cfg = getConfig({ cwd: sb.projectDir });
    const codexKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));

    const draft: Partial<SetupDraft> = {
      ...draftFor(apiProvider('http://127.0.0.1:9/v1'), {
        ignoreGit: true,
        coldStart: { mode: 'recent', limit: 5 },
      }),
    };
    const before = snapshotTree(sb.root);
    const plan = await planSetup(cfg, { draft });
    assert.equal(plan.ready, true);
    assert.equal(plan.selection.selected.length, 3);
    assert.equal(plan.summary.per_source.length, 1);
    assert.equal(plan.summary.per_source[0].harness, 'codex');
    assert.equal(plan.install.targets.join(','), 'codex');
    assert.ok(plan.confirmation.writes.includes(path.join(sb.projectDir, '.gitignore')));
    assert.ok(plan.confirmation.writes.includes(cfg.configPath));
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), [], 'plan preview writes nothing');

    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.error ?? applied.steps));
    assert.equal(applied.steps.find((s) => s.id === 'settings')?.status, 'applied');
    assert.equal(applied.steps.find((s) => s.id === 'install')?.status, 'applied');
    assert.equal(applied.steps.find((s) => s.id === 'project')?.status, 'applied');
    assert.equal(applied.steps.find((s) => s.id === 'generate')?.status, 'applied');
    assert.equal(applied.steps.find((s) => s.id === 'activation')?.status, 'applied');
    assert.equal(applied.verification.state, 'ready');
    assert.equal(applied.verification.host_trust.status, 'not_required');
    assert.equal(applied.verification.generation.status, 'done');
    assert.ok(applied.verification.generation.processed >= 1);
    assert.ok(applied.verification.generation.created > 0);
    assert.equal(applied.verification.retrieval.status, 'available');
    assert.ok(applied.verification.retrieval.samples.length > 0);
    assert.equal(fs.readFileSync(path.join(sb.projectDir, '.gitignore'), 'utf8'), '.smemory/\n');
    assert.equal(fs.existsSync(cfg.configPath), true);
    assert.equal(fs.existsSync(cfg.dbPath), true);
    assert.equal(fs.existsSync(path.join(sb.claudeHome, 'skills', 'smarter-memory')), false);

    await stopDaemon(sb);
    const inspect1 = inspectSetup(cfg);
    assert.equal(inspect1.setup_state, 'configured');
    assert.equal(inspect1.status.totals.active, applied.verification.retrieval.active_items);
    assert.ok(inspect1.history.length >= 1);
    assert.equal(inspect1.history[0].kind, 'generate');
    assert.equal(inspect1.history[0].status, 'done');
    assert.equal(inspect1.status.last_generation?.id, inspect1.history[0].id);
    const activeAfterFirst = inspect1.status.totals.active;
    const callsAfterFirst = inspect1.status.metrics.llm_calls;

    const store = new Store(cfg.dbPath);
    try {
      assert.equal(getSourceActivationState(store, codexKey)?.historyApplied, true);
    } finally {
      store.close();
    }

    // Reconfigure: the same source is already active -> incremental mode, zero selected, zero writes.
    const beforeReplan = snapshotTree(sb.root);
    const plan2 = await planSetup(cfg, { draft });
    assert.equal(plan2.ready, true);
    assert.equal(plan2.selection.mode, 'incremental');
    assert.equal(plan2.selection.selected.length, 0);
    assert.ok(plan2.selection.skipped.length > 0);
    assert.ok(
      plan2.selection.skipped.every((s) => ['unchanged', 'before_enable', 'out_of_window'].includes(s.reason)),
    );
    assert.deepEqual(diffPaths(beforeReplan, snapshotTree(sb.root)), []);

    const applied2 = await applySetup(cfg, { plan: plan2, confirm: true });
    assert.equal(applied2.ok, true);
    assert.equal(applied2.steps.find((s) => s.id === 'settings')?.status, 'unchanged');
    assert.equal(applied2.steps.find((s) => s.id === 'install')?.status, 'unchanged');
    assert.equal(applied2.steps.find((s) => s.id === 'project')?.status, 'unchanged');
    assert.equal(applied2.steps.find((s) => s.id === 'generate')?.status, 'skipped');
    assert.equal(applied2.steps.find((s) => s.id === 'generate')?.detail, 'no_new_sessions');
    assert.equal(applied2.steps.find((s) => s.id === 'activation')?.status, 'skipped');
    assert.equal(applied2.verification.state, 'ready');
    assert.deepEqual(diffPaths(beforeReplan, snapshotTree(sb.root)), [], 'reconfigure writes no files');
    const inspect2 = inspectSetup(cfg);
    assert.equal(inspect2.status.totals.active, activeAfterFirst);
    assert.equal(inspect2.status.metrics.llm_calls, callsAfterFirst);

    // Explicitly close the source: sessions stay excluded and shared knowledge is retained.
    const offDraft = { ...draft, overrides: { [codexKey]: 'off' as const } };
    const planOff = await planSetup(cfg, { draft: offDraft });
    assert.equal(planOff.selection.selected.length, 0);
    assert.ok(planOff.selection.skipped.some((s) => s.reason === 'source_disabled'));
    const inspectedOff = inspectSetup(cfg, { draft: offDraft });
    const codexView = inspectedOff.agents.find((a) => a.harness === 'codex')!;
    assert.equal(codexView.projects[0].enabled, false);
    assert.equal(codexView.projects[0].activation, 'off');
    const appliedOff = await applySetup(cfg, { plan: planOff, confirm: true });
    assert.equal(appliedOff.ok, true);
    assert.equal(inspectSetup(cfg).status.totals.active, activeAfterFirst, 'closing a source keeps shared knowledge');
    const inspectAfterOff = inspectSetup(cfg);
    assert.equal(inspectAfterOff.agents.find((a) => a.harness === 'codex')!.projects[0].activation, 'off');
  } finally {
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('setup partial failure: generation reports partial, records retryable activation state, and re-plan selects only unfinished sessions', async () => {
  const sb = makeSandbox('setup-partial');
  let okCount = 0;
  const stub = await startStub((req, res) => {
    if (req.prompt.includes('BATCH_FAIL_MARKER')) {
      respondJson(res, 500, { error: { message: 'stub batch failure' } });
      return;
    }
    okCount++;
    respondJson(
      res,
      200,
      chatCompletion(
        JSON.stringify({
          operations: [
            {
              op: 'create',
              title: `约定-${okCount}`,
              fields: { rule: '必须遵守流式导出约定', scope: 'all', why: 'stub' },
            },
          ],
        }),
      ),
    );
  });
  const restoreEnv = setEnv(sandboxEnv(sb, { SMARTER_MEMORY_LLM: undefined, SM_TEST_SETUP_KEY: 'sk-test-setup-partial' }));
  try {
    const now = Date.now();
    const base = defaultMemoryConfig();
    const config: MemoryConfig = {
      ...base,
      pages: [base.pages.find((p) => p.id === 'convention')!],
      dream: { ...base.dream, enabled: false },
    };
    writeResolvedConfig(sb.projectDir, config);

    // Enough large sessions to force multiple fact-pack batches; the oldest carries the failing marker.
    const total = 24;
    const markerId = `big-${total}`;
    for (let i = 1; i <= total; i++) {
      const marker = i === total ? ' BATCH_FAIL_MARKER ' : '';
      const filler = `约定：会话${i} 必须保留导出规则${marker}` + ' 详细说明'.repeat(120);
      const file = writeSession(sb, {
        id: `big-${i}`,
        cwd: sb.projectDir,
        user: `约定：big-${i} 必须流式写入${marker}`,
        assistant: `${filler} 涉及文件: src/f-${i}.ts`,
        commands: [{ cmd: 'npm test', output: 'Tests: passed', exit: 0 }],
        files: [`src/f-${i}.ts`],
      });
      touch(file, now - i * 60_000);
    }
    const pack = buildFactPack(
      { users: [`约定：big-1 必须流式写入`], assistants: ['x'.repeat(1000)], commands: [], orphan_outputs: [], files: ['src/f-1.ts'], original_chars: 1, lines: 1 },
      'big-1',
      sb.projectDir,
      config.pages,
    );
    assert.ok(pack.text.length > 0);

    const cfg = getConfig({ cwd: sb.projectDir });
    const draft = draftFor(apiProvider(stub.baseUrl), {
      coldStart: { mode: 'recent', limit: total },
      ignoreGit: false,
    });
    const plan = await planSetup(cfg, { draft });
    assert.equal(plan.ready, true);
    assert.equal(plan.selection.selected.length, total);
    assert.equal(plan.confirmation.model_calls, 0);
    const requestsAfterPlan = stub.requests.length;
    assert.equal(requestsAfterPlan, 0);

    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, false);
    assert.equal(applied.verification.state, 'partial_failure');
    assert.ok(applied.verification.states.includes('partial_failure'));
    assert.equal(applied.verification.generation.status, 'partial');
    assert.ok(applied.verification.generation.failed > 0);
    assert.ok(applied.verification.generation.created > 0);
    assert.equal(applied.steps.find((s) => s.id === 'generate')?.status, 'partial');
    assert.ok(stub.requests.length >= 2);

    const codexKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
    const store = new Store(cfg.dbPath);
    try {
      const state = getSourceActivationState(store, codexKey);
      assert.ok(state, 'activation boundary exists');
      assert.equal(state?.historyApplied, false, 'partial failure leaves history policy retryable');
    } finally {
      store.close();
    }

    const retryPlan = await planSetup(cfg, { draft });
    assert.equal(retryPlan.ready, true);
    assert.ok(retryPlan.selection.selected.length > 0, 'unfinished sessions remain eligible');
    assert.ok(retryPlan.selection.selected.length < total, 'already processed sessions are not reselected');
  } finally {
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    await stub.close();
    cleanupSandbox(sb);
  }
});

test('setup trial: explicitly confirmed session runs one extraction with zero writes and no Dreaming', async () => {
  const sb = makeSandbox('setup-trial');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_SETUP_KEY: 'sk-test-setup-trial' }));
  try {
    writeSession(sb, {
      id: 'trial-session-1',
      cwd: sb.projectDir,
      user: '约定：所有导出必须流式写入。这个项目用 pnpm 跑测试。',
      assistant: '好的，已按约定记录 src/export.ts。',
      commands: [{ cmd: 'pnpm test', output: 'All tests passed', exit: 0 }],
      files: ['src/export.ts'],
    });
    const cfg = cfgFor(sb);
    const codexKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
    const draft = draftFor(apiProvider('http://127.0.0.1:9/v1'));
    const before = snapshotTree(sb.root);

    await assert.rejects(
      () => trialSetup(cfg, { draft, session: { sourceKey: codexKey, sessionId: 'trial-session-1' } }),
      (err: any) => err instanceof SetupError && err.code === 'CONFIRMATION_REQUIRED',
    );
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);

    const result = await trialSetup(cfg, {
      draft,
      session: { sourceKey: codexKey, sessionId: 'trial-session-1' },
      confirm: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'extracted');
    assert.deepEqual(result.calls, ['deposit_extract']);
    assert.equal(result.call_count, 1);
    assert.equal(result.dreaming_calls, 0);
    assert.equal(result.confirmed, true);
    assert.equal(result.provider.local.ok, true);
    assert.deepEqual(result.writes, []);
    assert.ok(result.items.length > 0);
    assert.equal(result.session.sessionId, 'trial-session-1');
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);
    assert.equal(fs.existsSync(cfg.dbPath), false);

    const missing = await trialSetup(cfg, {
      draft,
      session: { sourceKey: codexKey, sessionId: 'not-a-session' },
      confirm: true,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'session_not_found');
    assert.deepEqual(missing.calls, []);
    assert.equal(missing.call_count, 0);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('setup authorization: module choices skip closed/ungated host files and unchecked sources stay untouched', async () => {
  const sb = makeSandbox('setup-auth');
  const restoreEnv = setEnv({ SM_TEST_SETUP_KEY: 'sk-test-setup-auth' });
  try {
    writeClaudeSession(sb, 'claude-unchecked', sb.projectDir, Date.now() - 10_000, '约定：未勾选来源不应安装或生成');
    const cfg = cfgFor(sb);
    const draft = {
      sources: ['codex'],
      provider: apiProvider('http://127.0.0.1:9/v1'),
      modules: {
        codex: { guidance: false, mcp: true, hook: false, dreaming: true, skill: true },
        claude: { guidance: true, mcp: true, hook: true, dreaming: true, skill: true },
        antigravity: { guidance: true, mcp: true, hook: true, dreaming: true, skill: true },
      },
      autoEnable: true,
      windowDays: 7,
      coldStart: { mode: 'skip' as const, limit: 5 },
      ignoreGit: false,
      overrides: {},
    };

    const check = await checkSetup(cfg, { draft });
    assert.equal(check.ok, true);
    assert.equal(check.manual_steps.length, 0, 'closed codex hook and unselected claude produce no trust/reload steps');
    assert.equal(check.hosts.find((h) => h.harness === 'codex')?.trust, 'not_required');
    assert.equal(check.hosts.find((h) => h.harness === 'claude')?.selected, false);

    const plan = await planSetup(cfg, { draft });
    assert.equal(plan.ready, true);
    assert.deepEqual(plan.install.targets, ['codex']);
    assert.deepEqual(plan.manualSteps, []);
    const installPaths = plan.install.paths;
    assert.ok(installPaths.includes(path.join(sb.codexHome, 'config.toml')));
    assert.ok(installPaths.includes(path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md')));
    assert.equal(installPaths.includes(path.join(sb.codexHome, 'hooks.json')), false);
    assert.equal(installPaths.includes(path.join(sb.codexHome, 'AGENTS.md')), false);
    assert.equal(installPaths.some((p) => p.includes(sb.claudeHome)), false);
    assert.equal(installPaths.some((p) => p.includes(sb.geminiHome)), false);
    assert.ok(plan.confirmation.writes.includes(path.join(sb.home, 'config.yaml')));

    const before = snapshotTree(sb.root);
    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.error ?? applied.steps));
    assert.equal(applied.steps.find((s) => s.id === 'settings')?.status, 'applied');
    assert.equal(applied.steps.find((s) => s.id === 'install')?.status, 'applied');
    assert.equal(applied.steps.find((s) => s.id === 'generate')?.detail, 'history_skipped');
    assert.equal(applied.verification.host_trust.status, 'not_required');
    assert.equal(applied.verification.state, 'no_history');
    assert.equal(applied.verification.tools.status, 'available');
    assert.equal(fs.existsSync(path.join(sb.codexHome, 'config.toml')), true);
    assert.equal(fs.existsSync(path.join(sb.codexHome, 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(sb.codexHome, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(sb.claudeHome, 'skills', 'smarter-memory')), false);
    assert.equal(fs.existsSync(path.join(sb.claudeHome, 'CLAUDE.md')), false);
    const after = snapshotTree(sb.root);
    const changed = diffPaths(before, after).filter(
      (p) => p !== cfg.manifestPath && after.get(p) !== '<dir>',
    );
    assert.deepEqual(changed, [...plan.confirmation.writes].sort());
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)).filter((p) => p.startsWith(sb.claudeHome)), []);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('setup CLI binary: subcommand help returns before writes and JSON paths work through stdin', () => {
  const sb = makeSandbox('setup-cli-bin');
  try {
    const cliJs = path.resolve(__dirname, '..', 'src', 'cli.js');
    assert.equal(fs.existsSync(cliJs), true, 'compiled CLI should exist in dist-test');
    const run = (args: string[], input = ''): { status: number; stdout: string; stderr: string } => {
      const res = spawnSync(process.execPath, ['--no-warnings', cliJs, ...args], {
        cwd: sb.projectDir,
        env: { ...process.env, ...sandboxEnv(sb) },
        input,
        encoding: 'utf8',
        timeout: 20_000,
      });
      return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    };
    const before = snapshotTree(sb.root);

    const installHelp = run(['install', '--help']);
    assert.equal(installHelp.status, 0);
    assert.match(installHelp.stdout, /Usage: smarter-memory/);
    const planHelp = run(['setup', 'plan', '--help']);
    assert.equal(planHelp.status, 0);
    assert.match(planHelp.stdout, /Usage: smarter-memory setup plan/);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), [], 'help never writes');

    const options = run(['setup', 'options', '--json']);
    assert.equal(options.status, 0, options.stderr);
    assert.equal(JSON.parse(options.stdout).stages.length, 7);

    const inspect = run(['setup', 'inspect', '--json'], '');
    assert.equal(inspect.status, 0, inspect.stderr);
    const inspectJson = JSON.parse(inspect.stdout);
    assert.equal(inspectJson.setup_state, 'new');
    assert.ok(Array.isArray(inspectJson.agents));
    assert.ok(inspectJson.status);

    const plan = run(['setup', 'plan', '--json'], JSON.stringify({ sources: ['codex'] }));
    assert.equal(plan.status, 0, plan.stderr);
    const planJson = JSON.parse(plan.stdout);
    assert.equal(planJson.ready, false);
    assert.ok(planJson.blockers.some((b: any) => b.code === 'provider_missing'));

    const applyMissingConfirm = run(['setup', 'apply', '--json'], JSON.stringify({ plan: planJson }));
    assert.equal(applyMissingConfirm.status, 2);
    assert.equal(JSON.parse(applyMissingConfirm.stdout).error.code, 'CONFIRMATION_REQUIRED');

    // A plan produced by `setup plan` can also be piped directly as the confirmed plan.
    const applyRawPlan = run(['setup', 'apply', '--json'], JSON.stringify(planJson));
    assert.equal(applyRawPlan.status, 1);
    assert.equal(JSON.parse(applyRawPlan.stdout).error.code, 'plan_not_ready');

    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
    assert.equal(fs.existsSync(sb.socketPath), false);
  } finally {
    cleanupSandbox(sb);
  }
});

test('setup CLI: stdin drafts/confirmed plans, JSON error semantics and subcommand help before writes', async () => {
  const sb = makeSandbox('setup-cli');
  try {
    const cfg = cfgFor(sb);
    const before = snapshotTree(sb.root);
    const capture = () => {
      let stdout = '';
      let stderr = '';
      return {
        stdout: () => stdout,
        stderr: () => stderr,
        opts: {
          json: true,
          stdout: (s: string) => {
            stdout += s;
          },
          stderr: (s: string) => {
            stderr += s;
          },
        },
      };
    };

    const help = capture();
    assert.equal(await runSetupCli(cfg, ['plan', '--help'], help.opts), 0);
    assert.match(help.stdout(), /Usage: smarter-memory setup plan/);
    assert.match(setupHelp('apply'), /confirm/);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);

    const optsRun = capture();
    assert.equal(await runSetupCli(cfg, ['options'], optsRun.opts), 0);
    const options = JSON.parse(optsRun.stdout());
    assert.equal(options.stages.length, 7);
    assert.equal(options.modules.length, 4);
    assert.equal(options.dreaming.default, false);

    const inspectRun = capture();
    assert.equal(await runSetupCli(cfg, ['inspect'], { ...inspectRun.opts, stdinText: '' }), 0);
    const inspect = JSON.parse(inspectRun.stdout());
    assert.equal(inspect.setup_state, 'new');
    assert.ok(Array.isArray(inspect.agents));
    assert.ok(inspect.status);
    assert.ok(Array.isArray(inspect.history));

    const checkRun = capture();
    assert.equal(
      await runSetupCli(cfg, ['check'], { ...checkRun.opts, stdinText: JSON.stringify({ sources: ['codex'] }) }),
      0,
    );
    const check = JSON.parse(checkRun.stdout());
    assert.equal(check.ok, false);
    assert.ok(check.blockers.some((b: any) => b.code === 'provider_missing'));

    const planRun = capture();
    assert.equal(
      await runSetupCli(cfg, ['plan'], { ...planRun.opts, stdinText: JSON.stringify({ sources: ['codex'] }) }),
      0,
    );
    const plan = JSON.parse(planRun.stdout());
    assert.equal(plan.ready, false);
    assert.ok(plan.blockers.some((b: any) => b.code === 'provider_missing'));
    assert.equal(plan.selection.selected.length, 0);

    const applyRun = capture();
    assert.equal(
      await runSetupCli(cfg, ['apply'], { ...applyRun.opts, stdinText: JSON.stringify({ plan }) }),
      2,
    );
    const applyErr = JSON.parse(applyRun.stdout());
    assert.equal(applyErr.ok, false);
    assert.equal(applyErr.error.code, 'CONFIRMATION_REQUIRED');

    const trialRun = capture();
    assert.equal(
      await runSetupCli(cfg, ['trial'], { ...trialRun.opts, stdinText: JSON.stringify({ plan, session: 'x' }) }),
      2,
    );
    const trialErr = JSON.parse(trialRun.stdout());
    assert.equal(trialErr.error.code, 'CONFIRMATION_REQUIRED');

    const badJson = capture();
    assert.equal(await runSetupCli(cfg, ['plan'], { ...badJson.opts, stdinText: '{not json' }), 2);
    assert.equal(JSON.parse(badJson.stdout()).error.code, 'INVALID_JSON');

    const unknown = capture();
    assert.equal(await runSetupCli(cfg, ['nope'], unknown.opts), 2);
    assert.equal(JSON.parse(unknown.stdout()).error.code, 'UNKNOWN_SUBCOMMAND');

    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
  } finally {
    cleanupSandbox(sb);
  }
});

test('setup multi-project: host projects drive plan/apply per landing root, isolate generation/progress/retry/git, and never expand to unconfirmed roots', async () => {
  const sb = makeSandbox('setup-multi-root');
  let failB = true;
  const stub = await startStub((req, res) => {
    if (req.prompt.includes('PROJECT_B_MARKER') && failB) {
      respondJson(res, 500, { error: { message: 'stub project B failure' } });
      return;
    }
    const op = (title: string, rule: string, scope: string) => ({
      page: 'convention',
      op: 'create',
      title,
      fields: { rule, scope, why: 'multi-root stub' },
    });
    let operations: unknown[] = [];
    if (req.prompt.includes('PROJECT_A_MARKER')) operations = [op('项目A约定', '只写入项目 A', 'project-a')];
    else if (req.prompt.includes('PROJECT_B_MARKER')) operations = [op('项目B约定', '只写入项目 B', 'project-b')];
    respondJson(res, 200, chatCompletion(JSON.stringify({ operations })));
  });
  const keyEnv = 'SM_TEST_SETUP_MULTI_KEY';
  const restoreEnv = setEnv(sandboxEnv(sb, { SMARTER_MEMORY_LLM: undefined, [keyEnv]: 'sk-test-multi-root' }));
  const rootA = sb.projectDir;
  const rootB = path.join(sb.root, 'project-b');
  const rootC = path.join(sb.root, 'project-c');
  try {
    const now = Date.now();
    fs.mkdirSync(path.join(rootA, '.git'), { recursive: true });
    fs.writeFileSync(path.join(rootA, '.gitignore'), 'node_modules/\n');
    fs.mkdirSync(rootB, { recursive: true });
    fs.mkdirSync(rootC, { recursive: true });

    const fileA = writeSession(sb, {
      id: 'multi-a',
      cwd: rootA,
      user: '约定：PROJECT_A_MARKER 项目 A 的规则必须保留',
      assistant: '已确认 PROJECT_A_MARKER 并修改 src/a.ts',
      commands: [{ cmd: 'npm test', output: 'Tests: 1 passed', exit: 0 }],
      files: ['src/a.ts'],
    });
    touch(fileA, now - 60_000);
    const fileB = writeSession(sb, {
      id: 'multi-b',
      cwd: rootB,
      user: '约定：PROJECT_B_MARKER 项目 B 的规则必须保留',
      assistant: '已确认 PROJECT_B_MARKER 并修改 src/b.ts',
      commands: [{ cmd: 'npm test', output: 'Tests: 1 passed', exit: 0 }],
      files: ['src/b.ts'],
    });
    touch(fileB, now - 90_000);

    const cfg = cfgFor(sb);
    const cfgA = cfg;
    const cfgB = cfgForRoot(sb, rootB);
    writeResolvedConfig(rootB, defaultMemoryConfig());
    const configB = fs.readFileSync(cfgB.configPath, 'utf8').replace(
      'enabled: true', 'enabled: true # project-specific Dreaming setting',
    );
    fs.writeFileSync(cfgB.configPath, configB);
    const codexKeyA = sourceKeyFor('codex', canonicalPath(rootA));
    const codexKeyB = sourceKeyFor('codex', canonicalPath(rootB));

    const draft: SetupDraft = {
      sources: ['codex'],
      provider: apiProvider(stub.baseUrl, keyEnv),
      modules: allOffModules(),
      autoEnable: true,
      windowDays: 7,
      coldStart: { mode: 'recent', limit: 5 },
      ignoreGit: true,
      overrides: {},
      dreaming: false,
    };
    const inspect = inspectSetup(cfg, { draft });
    const codexView = inspect.agents.find((a) => a.harness === 'codex')!;
    assert.deepEqual(
      codexView.projects.map((p) => canonicalPath(p.root)).sort(),
      [canonicalPath(rootA), canonicalPath(rootB)].sort(),
      'inspect lists both host projects',
    );
    const beforePreview = snapshotTree(sb.root);
    const plan = await planSetup(cfg, { draft });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    assert.equal(plan.warnings.some((w) => w.code === 'other_roots_excluded'), false, 'other roots are planned, not excluded');
    assert.equal(plan.selection.selected.length, 2);
    assert.equal(plan.targets.length, 2);
    const targetA = plan.targets.find((t) => canonicalPath(t.root) === canonicalPath(rootA))!;
    const targetB = plan.targets.find((t) => canonicalPath(t.root) === canonicalPath(rootB))!;
    assert.ok(targetA && targetB);
    assert.equal(targetA.new_project, false);
    assert.equal(targetB.new_project, false);
    assert.equal(targetA.selected, 1);
    assert.equal(targetB.selected, 1);
    assert.equal(targetA.dreaming_enabled, false);
    assert.equal(targetB.dreaming_enabled, false);
    assert.ok(targetB.changes.some((c) => c.kind === 'project-config' && c.action === 'update'));
    assert.equal(targetA.memory_dir, canonicalPath(path.join(rootA, '.smemory')));
    assert.equal(targetB.memory_dir, canonicalPath(path.join(rootB, '.smemory')));
    assert.deepEqual(targetA.projects.map((p) => p.sourceKey), [codexKeyA]);
    assert.deepEqual(targetB.projects.map((p) => p.sourceKey), [codexKeyB]);
    assert.ok(targetA.changes.some((c) => c.kind === 'project-config' && c.action === 'create' && c.root === targetA.root));
    assert.ok(targetA.changes.some((c) => c.kind === 'git-ignore' && c.action === 'update' && c.path === path.join(rootA, '.gitignore')));
    assert.ok(targetB.changes.some((c) => c.kind === 'git-ignore' && c.action === 'skip' && c.root === targetB.root));
    assert.ok(targetA.writes.includes(path.join(rootA, '.smemory', 'config.yaml')));
    assert.ok(targetB.writes.includes(path.join(rootB, '.smemory', 'config.yaml')));
    assert.ok(plan.confirmation.writes.includes(path.join(rootA, '.gitignore')));
    assert.equal(plan.confirmation.writes.includes(path.join(rootB, '.gitignore')), false);
    assert.equal(plan.install.roots.length, 2);
    assert.equal(plan.selection.mode, 'cold');
    assert.deepEqual(diffPaths(beforePreview, snapshotTree(sb.root)), [], 'multi-root preview writes nothing');
    assert.equal(stub.requests.length, 0, 'preview makes zero model calls');

    // A project discovered after preview must never be pulled into the confirmed apply scope.
    const fileC = writeSession(sb, {
      id: 'multi-c',
      cwd: rootC,
      user: '约定：PROJECT_C_MARKER 未预览项目不得被纳入',
      assistant: '未授权项目',
      commands: [],
      files: [],
    });
    touch(fileC, now - 30_000);

    const firstApply = await applySetup(cfg, { plan, confirm: true });
    assert.equal(firstApply.ok, false, 'project B failure makes the overall result partial');
    assert.equal(firstApply.verification.state, 'partial_failure');
    assert.equal(firstApply.steps.find((s) => s.id === 'generate')?.status, 'partial');
    const genStep = firstApply.steps.find((s) => s.id === 'generate')!;
    assert.equal((genStep.data?.targets as any[]).length, 2);
    assert.equal(fs.existsSync(path.join(rootC, '.smemory')), false, 'unconfirmed project C is never created or generated');
    assert.equal(stub.requests.some((r) => r.prompt.includes('PROJECT_C_MARKER')), false);
    assert.equal(stub.requests.length, 2);
    const reqA = stub.requests.find((r) => r.prompt.includes('PROJECT_A_MARKER'))!;
    const reqB = stub.requests.find((r) => r.prompt.includes('PROJECT_B_MARKER'))!;
    assert.ok(reqA && reqB);
    assert.equal(reqA.prompt.includes('PROJECT_B_MARKER'), false, 'A generation never receives B content');
    assert.equal(reqB.prompt.includes('PROJECT_A_MARKER'), false, 'B generation never receives A content');

    assert.equal(fs.existsSync(path.join(rootA, '.smemory', 'config.yaml')), true);
    assert.equal(fs.readFileSync(cfgB.configPath, 'utf8'), configB.replace('enabled: true', 'enabled: false'));
    assert.equal(fs.readFileSync(path.join(rootA, '.gitignore'), 'utf8'), 'node_modules/\n.smemory/\n');
    assert.equal(fs.existsSync(path.join(rootB, '.gitignore')), false, 'non-git root B is skipped for git ignore');

    const verifyA = firstApply.verification.targets.find((t) => canonicalPath(t.root) === canonicalPath(rootA))!;
    const verifyB = firstApply.verification.targets.find((t) => canonicalPath(t.root) === canonicalPath(rootB))!;
    assert.equal(verifyA.generation.status, 'done');
    assert.equal(verifyB.generation.status, 'failed');
    assert.ok(verifyA.generation.processed >= 1);
    assert.equal(verifyA.retrieval.status, 'available');
    assert.ok(verifyA.config_writes.includes(path.join(rootA, '.smemory', 'config.yaml')));
    assert.ok(verifyA.config_writes.includes(path.join(rootA, '.gitignore')));
    assert.deepEqual(verifyB.config_writes, [path.join(rootB, '.smemory', 'config.yaml')]);
    assert.equal(verifyA.retrieval.samples.some((s) => s.title === '项目B约定'), false);
    assert.equal(verifyB.error, undefined);

    const storeA = new Store(cfgA.dbPath);
    try {
      const itemsA = storeA.listItems(storeA.listProjects()[0].project_key, {});
      assert.ok(itemsA.some((i) => i.title === '项目A约定'));
      assert.equal(itemsA.some((i) => i.title === '项目B约定'), false, 'B content never lands in A');
      assert.equal(getSourceActivationState(storeA, codexKeyA)?.historyApplied, true);
      assert.equal(getSourceActivationState(storeA, codexKeyB), null, 'B source state is not written into A');
      const sessionsA = storeA.db.prepare('SELECT session_id FROM sessions').all() as Array<{ session_id: string }>;
      assert.deepEqual(sessionsA.map((r) => r.session_id), ['multi-a']);
    } finally {
      storeA.close();
    }
    const storeB = new Store(cfgB.dbPath);
    try {
      const stateB = getSourceActivationState(storeB, codexKeyB);
      assert.ok(stateB, 'B failure records its own enable boundary in B');
      assert.equal(stateB?.historyApplied, false, 'B cold-start retry remains pending');
      assert.equal(getSourceActivationState(storeB, codexKeyA), null, 'A source state is not written into B');
    } finally {
      storeB.close();
    }

    // Retry plan sees per-root progress: A is unchanged, only B stays eligible.
    fs.rmSync(rootC, { recursive: true, force: true });
    fs.rmSync(fileC, { force: true });
    const retryPlan = await planSetup(cfg, { draft });
    assert.equal(retryPlan.ready, true);
    assert.ok(retryPlan.targets.every((target) => !target.writes.includes(path.join(target.memory_dir, 'config.yaml'))));
    assert.equal(retryPlan.selection.selected.length, 1);
    assert.equal(retryPlan.selection.selected[0].sessionId, 'multi-b');
    assert.equal(retryPlan.selection.source_modes[codexKeyA], 'incremental');
    assert.equal(retryPlan.selection.source_modes[codexKeyB], 'cold');
    assert.ok(retryPlan.selection.skipped.some((s) => s.sessionId === 'multi-a' && s.reason === 'unchanged'));

    failB = false;
    const requestsBeforeRetry = stub.requests.length;
    const retryApply = await applySetup(cfg, { plan: retryPlan, confirm: true });
    assert.equal(retryApply.ok, true, JSON.stringify(retryApply.error ?? retryApply.steps));
    assert.equal(stub.requests.length, requestsBeforeRetry + 1, 'retry only calls the unfinished landing root');
    assert.ok(stub.requests[stub.requests.length - 1].prompt.includes('PROJECT_B_MARKER'));
    const retryA = retryApply.verification.targets.find((t) => canonicalPath(t.root) === canonicalPath(rootA))!;
    const retryB = retryApply.verification.targets.find((t) => canonicalPath(t.root) === canonicalPath(rootB))!;
    assert.equal(retryA.generation.status, 'skipped');
    assert.equal(retryA.generation.reason, 'no_new_sessions');
    assert.equal(retryB.generation.status, 'done');
    assert.equal(retryB.retrieval.status, 'available');
    const retryStoreB = new Store(cfgB.dbPath);
    try {
      assert.equal(getSourceActivationState(retryStoreB, codexKeyB)?.historyApplied, true);
      const itemsB = retryStoreB.listItems(retryStoreB.listProjects()[0].project_key, {});
      assert.ok(itemsB.some((i) => i.title === '项目B约定'));
      assert.equal(itemsB.some((i) => i.title === '项目A约定'), false, 'A content never lands in B');
    } finally {
      retryStoreB.close();
    }
  } finally {
    await stopRootDaemon(cfgForRoot(sb, rootA));
    await stopRootDaemon(cfgForRoot(sb, rootB));
    await stopRootDaemon(cfgForRoot(sb, rootC));
    await stub.close();
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('setup multi-project: an unrelated launch directory is not created as a project, while a sessionless new project still configures the launch directory', async () => {
  const sb = makeSandbox('setup-launch-dir');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_SETUP_MOCK_KEY: 'sk-test-launch-dir' }));
  const rootA = sb.projectDir;
  const rootB = path.join(sb.root, 'project-b');
  try {
    fs.mkdirSync(rootB, { recursive: true });
    const now = Date.now();
    const fileB = writeSession(sb, {
      id: 'launch-b',
      cwd: rootB,
      user: '约定：项目 B 的会话属于 B',
      assistant: '已确认项目 B',
      commands: [],
      files: [],
    });
    touch(fileB, now - 30_000);
    const cfg = cfgFor(sb);
    const draft: SetupDraft = {
      sources: ['codex'],
      provider: apiProvider('http://127.0.0.1:9/v1', 'SM_TEST_SETUP_MOCK_KEY'),
      modules: allOffModules(),
      autoEnable: true,
      windowDays: 7,
      coldStart: { mode: 'recent', limit: 5 },
      ignoreGit: false,
      overrides: {},
    };
    const plan = await planSetup(cfg, { draft });
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
    assert.equal(plan.targets.length, 1);
    assert.equal(canonicalPath(plan.targets[0].root), canonicalPath(rootB));
    assert.equal(plan.targets[0].new_project, false);
    assert.equal(plan.targets.some((t) => canonicalPath(t.root) === canonicalPath(rootA)), false);
    assert.equal(fs.existsSync(path.join(rootA, '.smemory')), false, 'preview creates nothing in the launch directory');
    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.error ?? applied.steps));
    assert.equal(fs.existsSync(path.join(rootA, '.smemory')), false, 'launch directory stays untouched when it is not a source project');
    assert.equal(fs.existsSync(path.join(rootB, '.smemory', 'config.yaml')), true);
    assert.equal(fs.existsSync(path.join(rootB, '.smemory', 'memory.db')), true);
    assert.equal(applied.verification.targets.length, 1);
  } finally {
    await stopRootDaemon(cfgForRoot(sb, rootB));
    restoreEnv();
    cleanupSandbox(sb);
  }
});
