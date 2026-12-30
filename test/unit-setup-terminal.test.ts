import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { claudePluginDir } from '../src/adapters/claude';
import { getConfig } from '../src/config';
import { sourceKeyFor } from '../src/discovery';
import { loadMemoryConfig } from '../src/memory-config';
import { applySetup, buildSetupOptions, inspectSetup, planSetup } from '../src/setup';
import { runSetupTerminal, type SetupIO } from '../src/setup-terminal';
import { stripAnsi } from '../src/terminal-style';
import { defaults, loadSettings, saveSettings } from '../src/settings';
import type { SetupApplyResult, SetupPlan, SetupTrialResult } from '../src/protocol';
import type { HarnessModules, Settings } from '../src/types';
import { canonicalPath, sha256 } from '../src/util';
import {
  cleanupSandbox,
  makeSandbox,
  stopDaemon,
  writeJsonl,
  writeSession,
  type Sandbox,
} from './helpers';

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

/** Stop the daemon and wait until its WAL cleanup has settled so read-only comparisons are stable. */
async function stopDaemonQuiet(sb: Sandbox): Promise<void> {
  await stopDaemon(sb);
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const cur = JSON.stringify([...snapshotTree(sb.root).entries()].sort());
    await new Promise((resolve) => setTimeout(resolve, 30));
    const next = JSON.stringify([...snapshotTree(sb.root).entries()].sort());
    if (cur === next) return;
  }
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

interface TerminalRun {
  code: number;
  output: string;
  errorOutput: string;
  questions: string[];
  plans: SetupPlan[];
  trials: SetupTrialResult[];
  applies: SetupApplyResult[];
}

async function runTerminal(
  cfg: ReturnType<typeof cfgFor>,
  lines: string[] | AsyncIterable<string>,
  opts: Partial<SetupIO> = {},
): Promise<TerminalRun> {
  let output = '';
  let errorOutput = '';
  const questions: string[] = [];
  const plans: SetupPlan[] = [];
  const trials: SetupTrialResult[] = [];
  const applies: SetupApplyResult[] = [];
  const io: SetupIO = {
    cfg,
    lines,
    isTTY: true,
    color: false,
    write: (s) => {
      output += s;
    },
    writeErr: (s) => {
      errorOutput += s;
    },
    questions,
    onPlan: (p) => plans.push(p),
    onTrial: (t) => trials.push(t),
    onApply: (a) => applies.push(a),
    ...opts,
  };
  const code = await runSetupTerminal(io);
  return { code, output, errorOutput, questions, plans, trials, applies };
}

function apiProvider(baseUrl: string, keyEnv = 'SM_TEST_TERMINAL_KEY', model = 'chosen') {
  return { kind: 'api' as const, baseUrl, model, keyEnv };
}

function writeRecentCodexSession(sb: Sandbox, id: string, now: number, offsetMs: number, cwd = sb.projectDir): string {
  const file = writeSession(sb, {
    id,
    cwd,
    user: `约定：${id} 必须流式写入`,
    assistant: `已按约定处理 ${id}，涉及文件: src/${id}.ts`,
    commands: [{ cmd: 'npm test', output: 'Tests: 2 passed', exit: 0 }],
    files: [`src/${id}.ts`],
  });
  touch(file, now - offsetMs);
  return file;
}

// --------------------------------------------------------------------------- tests

test('terminal guide: seven stages with defaults match JSON plan, completion shows real memories, second bare run is one-screen status with zero questions/writes', async () => {
  const sb = makeSandbox('terminal-guide');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-terminal-secret', SMARTER_MEMORY_DREAM_AUTO: 'true' }));
  try {
    const now = Date.now();
    writeRecentCodexSession(sb, 'guide-1', now, 60_000);
    writeRecentCodexSession(sb, 'guide-2', now, 120_000);
    writeClaudeSession(sb, 'claude-1', sb.projectDir, now - 30_000, '约定：claude 必须共用项目记忆');
    fs.mkdirSync(path.join(sb.projectDir, '.git'));
    const cfg = { ...cfgFor(sb), dreamAuto: true };
    const base = 'http://127.0.0.1:9/v1';
    const lines = [
      '', // understand: continue
      '3', // sources: default all -> toggle Antigravity off
      '', // continue
      '', // automatic Dreaming: default off
      '4', // provider: api
      base,
      'chosen',
      'SM_TEST_TERMINAL_KEY',
      '', // authorization: accept all
      '', // cold start mode: default recent
      '', // limit: default 5
      '', // new project policy: default auto
      '', // confirm
    ];
    const fixedNow = Date.now();
    const realDateNow = Date.now;
    Date.now = () => fixedNow;
    let run: TerminalRun;
    try {
      const jsonPlan = await planSetup(cfg, {
        draft: {
          sources: ['codex', 'claude'],
          provider: apiProvider(base),
          modules: defaults().modules,
          autoEnable: true,
          windowDays: 7,
          coldStart: { mode: 'recent', limit: 5 },
          ignoreGit: true,
          overrides: {},
          dreaming: false,
        },
      });
      assert.equal(jsonPlan.confirmation.model_calls, 0);
      const saved = snapshotTree(sb.root);
      run = await runTerminal(cfg, lines);
      assert.equal(run.plans.length >= 1, true);
      const terminalPlan = run.plans[run.plans.length - 1];
      assert.deepEqual(terminalPlan, jsonPlan);
      assert.equal(terminalPlan.targets.length, 1, 'the two sources share a config');
      assert.equal(terminalPlan.targets[0].dreaming_enabled, false);
      assert.equal(run.questions.filter((q) => q.includes('为本次选中的项目开启自动 Dreaming')).length, 1);
      const dreamQuestion = run.questions.findIndex((q) => q.includes('自动 Dreaming'));
      assert.match(run.questions[dreamQuestion - 1], /p 按项目调整/);
      assert.equal(terminalPlan.selection.selected.length, 3);
      assert.equal(run.code, 0, run.errorOutput + run.output);
      assert.equal(run.applies.length, 1);
      const applied = run.applies[0];
      assert.equal(applied.ok, true, JSON.stringify(applied));
      assert.equal(applied.verification.host_trust.status, 'pending');
      assert.ok(applied.verification.host_trust.steps.some((s) => s.action === 'trust-hooks'));
      assert.ok(applied.verification.generation.processed >= 1);
      const config = loadMemoryConfig(sb.projectDir);
      assert.equal(config.ok && config.config.dream.enabled, false);
      assert.equal(fs.existsSync(cfg.memoryMdPath), false);
      assert.equal(inspectSetup(cfg).history.some((job) => job.kind === 'dream'), false);
      assert.doesNotMatch(fs.readFileSync(cfg.settingsPath, 'utf8'), /^dreaming:/m);
      assert.equal(applied.verification.retrieval.status, 'available');
      assert.ok(applied.verification.retrieval.samples.length > 0);
      assert.ok(applied.verification.retrieval.suggested_question);
      assert.match(run.output, /真实记忆样例/);
      assert.match(run.output, /核验建议/);
      assert.match(run.output, /信任 smarter-memory 钩子/);
      assert.doesNotMatch(
        run.output,
        /overrides\[sourceKey\]|pending_trust|trigger=|not-git|generate\/done|\bavailable\b|\bapplied\b/,
        'user-facing output has no internal enums or field names',
      );
      assert.equal(run.output.includes('sk-test-terminal-secret'), false, 'key value never echoed');
      assert.ok(diffPaths(saved, snapshotTree(sb.root)).length > 0, 'confirmed apply writes files');
    } finally {
      Date.now = realDateNow;
    }
    const applied = run.applies[0];

    await stopDaemonQuiet(sb);
    const before = snapshotTree(sb.root);
    const secondRun = await runTerminal(cfg, [], { entry: 'bare' });
    const after = snapshotTree(sb.root);
    const writes = diffPaths(before, after).length;
    assert.equal(secondRun.code, 0);
    assert.equal(secondRun.questions.length, 0);
    assert.equal(writes, 0);
    assert.equal(secondRun.applies.length, 0);
    assert.match(secondRun.output, /Smarter Memory ·/);
    assert.match(secondRun.output, /宿主与来源/);
    assert.match(secondRun.output, /模型/);
    assert.match(secondRun.output, /最近整理/);
    assert.match(secondRun.output, /计量/);
    assert.match(secondRun.output, /修复入口/);
    assert.match(secondRun.output, new RegExp(`#${applied.verification.generation.job_id}`));
    assert.match(secondRun.output, /待宿主信任|trust-hooks/);
  } finally {
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('terminal back-to-modify re-renders the plan with updated choices; cancel performs no writes and does not apply', async () => {
  const sb = makeSandbox('terminal-back');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-terminal-secret' }));
  const cfg = cfgFor(sb);
  try {
    const now = Date.now();
    writeRecentCodexSession(sb, 'back-1', now, 60_000);
    const base = 'http://127.0.0.1:9/v1';
    const lines = [
      '', // understand
      '2,3', // sources: default all -> keep codex only
      '', // continue
      '', // automatic Dreaming: default off
      '4', // provider api
      base,
      'chosen',
      'SM_TEST_TERMINAL_KEY',
      '?1', // show module details
      '2', // toggle MCP off
      '', // accept authorization
      '', // cold start mode
      '', // limit
      '', // new project policy
      'b', // confirm -> back
      '2', // modify provider
      '', // keep current provider
      '', // accept authorization again (MCP stays off)
      '', // cold start mode
      '', // limit
      '', // new project policy
      'q', // cancel at confirm
    ];
    const before = snapshotTree(sb.root);
    const run = await runTerminal(cfg, lines);
    assert.equal(run.code, 0, run.errorOutput + run.output);
    assert.ok(run.questions.some((q) => q.includes('返回修改哪一步')));
    assert.equal(run.questions.filter((q) => q.includes('选择模型 ')).length, 2);
    assert.equal(run.plans.length, 2);
    assert.equal(run.plans[0].draft.modules.codex.mcp, false);
    assert.equal(run.plans[1].draft.modules.codex.mcp, false);
    assert.match(run.output, /宿主不提供这些 MCP 工具/);
    assert.match(run.output, /开启后/);
    assert.match(run.output, /写入位置/);
    assert.match(run.output, /AGENTS\.md/);
    assert.match(run.output, /不会处理 \/ 被忽略/);
    assert.equal(run.applies.length, 0);
    assert.match(run.output, /已取消|已退出/);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('try first: runs one extraction with usage feedback and no Dreaming/writes, then can continue to formal setup', async () => {
  const sb = makeSandbox('terminal-trial');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-terminal-secret' }));
  const cfg = cfgFor(sb);
  try {
    const now = Date.now();
    const file = writeSession(sb, {
      id: 'trial-1',
      cwd: sb.projectDir,
      user: '约定：所有导出必须流式写入。这个项目用 pnpm 跑测试。',
      assistant: '好的，已按约定记录 src/export.ts。',
      commands: [{ cmd: 'pnpm test', output: 'All tests passed', exit: 0 }],
      files: ['src/export.ts'],
    });
    touch(file, now - 30_000);
    const base = 'http://127.0.0.1:9/v1';
    const lines = [
      't', // understand: try first
      '2,3', // default all -> keep codex only
      '', // continue
      '', // automatic Dreaming: default off
      '4', // provider api
      base,
      'chosen',
      'SM_TEST_TERMINAL_KEY',
      '', // choose session 1
      'y', // trial consent
      '', // continue to formal setup
      '', // authorization accept all
      '', // cold start
      '', // limit
      '', // new project policy
      'q', // cancel formal confirm
    ];
    const before = snapshotTree(sb.root);
    const run = await runTerminal(cfg, lines);
    assert.equal(run.code, 0, run.errorOutput + run.output);
    assert.equal(run.trials.length, 1);
    const trial = run.trials[0];
    assert.equal(trial.ok, true, JSON.stringify(trial));
    assert.equal(trial.status, 'extracted');
    assert.deepEqual(trial.calls, ['deposit_extract']);
    assert.equal(trial.call_count, 1);
    assert.equal(trial.dreaming_calls, 0);
    assert.deepEqual(trial.writes, []);
    assert.ok(trial.items.length > 0);
    assert.match(run.output, /试用结果/);
    assert.match(run.output, /调用：1 次/);
    assert.match(run.output, /仅预览/);
    assert.match(run.output, /未写入|未改宿主/);
    assert.equal(run.applies.length, 0);
    const formalPlan = run.plans[run.plans.length - 1];
    assert.ok(formalPlan.selection.selected.some((s) => s.sessionId === 'trial-1'), 'trial keeps the session eligible');
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('empty project: can configure without history; explains ignored items and non-git skip; apply reports no_history without creating a database', async () => {
  const sb = makeSandbox('terminal-empty');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-terminal-secret' }));
  const cfg = cfgFor(sb);
  try {
    const base = 'http://127.0.0.1:9/v1';
    const lines = [
      '', // understand
      '2,3', // default all -> keep codex only
      '', // continue
      'y', // turn on automatic Dreaming for the new project
      '4', // provider api
      base,
      'chosen',
      'SM_TEST_TERMINAL_KEY',
      '', // authorization accept all
      '', // cold start
      '', // limit
      '', // new project policy
      '', // confirm
    ];
    const run = await runTerminal(cfg, lines);
    assert.equal(run.code, 0, run.errorOutput + run.output);
    assert.equal(run.applies.length, 1);
    const config = loadMemoryConfig(sb.projectDir);
    assert.equal(config.ok && config.config.dream.enabled, true);
    const applied = run.applies[0];
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.steps.find((s) => s.id === 'generate')?.status, 'skipped');
    assert.equal(applied.steps.find((s) => s.id === 'generate')?.detail, 'no_history');
    assert.equal(applied.verification.state, 'pending_trust');
    assert.ok(applied.verification.states.includes('no_history'));
    assert.equal(applied.verification.retrieval.status, 'not_run');
    assert.equal(fs.existsSync(cfg.dbPath), false, 'empty project apply does not create an empty db');
    assert.match(run.output, /未发现项目\/会话/);
    assert.match(run.output, /非 Git 项目跳过/);
    assert.match(run.output, /不会处理 \/ 被忽略/);
    assert.match(run.output, /已配置，等待所选来源的有效会话/);
    assert.match(run.output, /下一步：/);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('provider failure stays on the provider step with API key env guidance, never echoes secrets, and retries after the key is configured', async () => {
  const sb = makeSandbox('terminal-provider');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_MISSING_KEY: undefined }));
  const cfg = cfgFor(sb);
  try {
    const now = Date.now();
    writeRecentCodexSession(sb, 'provider-1', now, 30_000);
    const base = 'http://127.0.0.1:9/v1';
    const missingKey = 'SM_TEST_TERMINAL_MISSING_KEY';
    const secret = 'sk-test-never-echo-this';
    async function* lines(): AsyncGenerator<string> {
      yield ''; // understand
      yield '2,3'; // default all -> keep codex only
      yield ''; // continue
      yield ''; // automatic Dreaming: default off
      yield '4'; // provider api
      yield base;
      yield 'chosen';
      yield missingKey;
      process.env[missingKey] = secret;
      yield ''; // retry validation
      yield ''; // authorization accept all
      yield ''; // cold start
      yield ''; // limit
      yield ''; // new project policy
      yield 'q'; // cancel at confirm
    }
    const before = snapshotTree(sb.root);
    const run = await runTerminal(cfg, lines());
    assert.equal(run.code, 0, run.errorOutput + run.output);
    assert.match(run.output, new RegExp(`export ${missingKey}=`));
    assert.match(run.output, /未配置/);
    assert.match(run.output, /本机检查：通过/);
    assert.equal(run.output.includes(secret), false);
    assert.equal(run.questions.filter((q) => q.includes('选择模型 ')).length, 1, 'stays on the provider step');
    assert.ok(run.questions.some((q) => q.includes('重试本配置')));
    assert.equal(run.applies.length, 0);
    assert.match(run.output, /已取消|已退出/);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('explicit setup reconfigure keeps incremental boundary, does not repeat cold start, and writes nothing', async () => {
  const sb = makeSandbox('terminal-reconfig');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-terminal-secret' }));
  const cfg = cfgFor(sb);
  try {
    const now = Date.now();
    writeRecentCodexSession(sb, 'reconfig-1', now, 30_000);
    writeRecentCodexSession(sb, 'reconfig-2', now, 60_000);
    const draft = {
      sources: ['codex'],
      provider: apiProvider('http://127.0.0.1:9/v1'),
      modules: allOffModules(),
      autoEnable: true,
      windowDays: 7,
      coldStart: { mode: 'recent' as const, limit: 5 },
      ignoreGit: false,
      overrides: {},
    };
    const plan = await planSetup(cfg, { draft: { ...draft, dreaming: false } });
    assert.equal(plan.ready, true);
    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    await stopDaemonQuiet(sb);
    const inspectBefore = inspectSetup(cfg);
    assert.ok(inspectBefore.status.totals.active > 0);
    const before = snapshotTree(sb.root);

    const statusRun = await runTerminal(cfg, [], { entry: 'bare' });
    assert.equal(statusRun.questions.length, 0);
    assert.match(statusRun.output, /空闲正常/);
    assert.equal(diffPaths(before, snapshotTree(sb.root)).length, 0);

    const lines = [
      '', // understand
      '', // sources: keep current
      '', // automatic Dreaming: default off
      '', // provider: keep current
      '', // authorization: keep current
      '', // cold start
      '', // limit
      '', // new project policy
      '', // confirm
    ];
    const run = await runTerminal(cfg, lines, { entry: 'setup' });
    assert.equal(run.code, 0, run.errorOutput + run.output);
    assert.equal(run.applies.length, 1);
    const reApplied = run.applies[0];
    assert.equal(reApplied.ok, true, JSON.stringify(reApplied));
    assert.equal(reApplied.steps.find((s) => s.id === 'generate')?.detail, 'no_new_sessions');
    assert.equal(reApplied.steps.find((s) => s.id === 'install')?.status, 'unchanged');
    const rePlan = run.plans[run.plans.length - 1];
    assert.equal(rePlan.selection.mode, 'incremental');
    assert.equal(rePlan.selection.selected.length, 0);
    assert.equal(run.questions.length, 9);
    assert.equal(diffPaths(before, snapshotTree(sb.root)).length, 0, 'reconfigure writes nothing when unchanged');
    const inspectAfter = inspectSetup(cfg);
    assert.equal(inspectAfter.status.totals.active, inspectBefore.status.totals.active);
    assert.equal(inspectAfter.status.metrics.llm_calls, inspectBefore.status.metrics.llm_calls);
  } finally {
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('daily status distinguishes unverified, failed and idle without judging from hook counts alone', async () => {
  const sb = makeSandbox('terminal-status');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_STATUS_KEY: 'sk-test-status' }));
  const cfg = cfgFor(sb);
  try {
    const settings: Settings = {
      ...defaults(),
      sources: ['codex'],
      provider: apiProvider('http://127.0.0.1:9/v1', 'SM_TEST_STATUS_KEY'),
      modules: allOffModules(),
      coldStart: { mode: 'recent', limit: 5 },
      ignoreGit: false,
    };
    saveSettings(sb.home, settings);
    const before = snapshotTree(sb.root);
    const unverified = await runTerminal(cfg, [], { entry: 'bare' });
    assert.equal(unverified.questions.length, 0);
    assert.match(unverified.output, /未验证/);
    assert.match(unverified.output, /hooks=0/);
    assert.match(unverified.output, /不代表模型或整理已验证/);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);

    const restoreKey = setEnv({ SM_TEST_STATUS_KEY: undefined });
    const failed = await runTerminal(cfg, [], { entry: 'bare' });
    restoreKey();
    assert.equal(failed.questions.length, 0);
    assert.match(failed.output, /失败|需要修复/);
    assert.match(failed.output, /本机检查：未通过|requires environment variable/);

    const now = Date.now();
    writeRecentCodexSession(sb, 'status-1', now, 30_000);
    const plan = await planSetup(cfg, {});
    assert.equal(plan.ready, true);
    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    await stopDaemonQuiet(sb);
    const beforeIdle = snapshotTree(sb.root);
    const idle = await runTerminal(cfg, [], { entry: 'bare' });
    assert.equal(idle.questions.length, 0);
    assert.match(idle.output, /空闲正常/);
    assert.deepEqual(diffPaths(beforeIdle, snapshotTree(sb.root)), []);
  } finally {
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('CLI bare command is nonblocking without a TTY (guide then status); install --help writes nothing', async () => {
  const sb = makeSandbox('terminal-cli-bin');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_CLI_KEY: 'sk-test-terminal-cli' }));
  try {
    const cliJs = path.resolve(__dirname, '..', 'src', 'cli.js');
    assert.equal(fs.existsSync(cliJs), true, 'compiled CLI should exist in dist-test');
    const env = { ...process.env, ...sandboxEnv(sb) };
    const before = snapshotTree(sb.root);

    const help = spawnSync(process.execPath, ['--no-warnings', cliJs, 'install', '--help'], {
      cwd: sb.projectDir,
      env,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(help.status, 0);
    assert.match(help.stdout ?? '', /Usage: smarter-memory/);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), [], 'install --help never writes');

    const spawnBare = () =>
      new Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
        const child = spawn(process.execPath, ['--no-warnings', cliJs], {
          cwd: sb.projectDir,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d: string) => {
          stdout += d;
        });
        child.stderr.on('data', (d: string) => {
          stderr += d;
        });
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, 5000);
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve({ status: code, stdout, stderr, timedOut });
        });
      });

    const guide = await spawnBare();
    assert.equal(guide.timedOut, false, 'bare command must not wait on stdin without a TTY');
    assert.equal(guide.status, 0, guide.stderr);
    assert.match(guide.stdout, /尚未接入/);
    assert.match(guide.stdout, /setup plan --json/);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);
    assert.equal(fs.existsSync(path.join(sb.projectDir, '.smemory')), false);

    saveSettings(sb.home, {
      ...defaults(),
      sources: ['codex'],
      provider: apiProvider('http://127.0.0.1:9/v1', 'SM_TEST_TERMINAL_CLI_KEY'),
      coldStart: { mode: 'recent', limit: 5 },
      ignoreGit: false,
    });
    const beforeStatus = snapshotTree(sb.root);
    const status = await spawnBare();
    assert.equal(status.timedOut, false, 'configured bare command must not wait on stdin without a TTY');
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /Smarter Memory ·/);
    assert.match(status.stdout, /宿主与来源/);
    assert.match(status.stdout, /模型/);
    assert.match(status.stdout, /最近整理/);
    assert.match(status.stdout, /计量/);
    assert.match(status.stdout, /smarter-memory setup/);
    assert.deepEqual(diffPaths(beforeStatus, snapshotTree(sb.root)), []);
    assert.equal(fs.existsSync(sb.socketPath), false);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('terminal manual new-project policy keeps currently selected projects explicit, respects closed/old overrides, and future projects follow policy', async () => {
  const sb = makeSandbox('terminal-manual-policy');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-manual-policy' }));
  const cfg = cfgFor(sb);
  const rootA = sb.projectDir;
  const rootB = path.join(sb.root, 'project-b');
  try {
    const now = Date.now();
    fs.mkdirSync(rootB, { recursive: true });
    writeRecentCodexSession(sb, 'manual-a', now, 60_000);
    const keyA = sourceKeyFor('codex', canonicalPath(rootA));
    const keyB = sourceKeyFor('codex', canonicalPath(rootB));
    const base = 'http://127.0.0.1:9/v1';
    const lines = [
      '', // understand
      '2,3', // default all -> keep codex only
      '', // continue
      '', // automatic Dreaming: default off
      '4', // provider api
      base,
      'chosen',
      'SM_TEST_TERMINAL_KEY',
      '', // authorization accept all (single host)
      '', // cold start mode
      '', // limit
      '2', // future new-project policy: manual
      '', // confirm apply
    ];
    const before = snapshotTree(sb.root);
    const run = await runTerminal(cfg, lines);
    assert.equal(run.code, 0, run.errorOutput + run.output);
    const plan = run.plans[run.plans.length - 1];
    assert.equal(plan.draft.autoEnable, false);
    assert.equal(plan.draft.overrides[keyA], 'on', 'current project is pinned explicitly before switching to manual policy');
    assert.equal(plan.selection.selected.some((s) => s.sessionId === 'manual-a'), true);
    assert.equal(plan.selection.skipped.some((s) => s.sessionId === 'manual-a' && s.reason === 'not_enabled'), false);
    assert.equal(run.applies.length, 1);
    assert.equal(run.applies[0].ok, true, JSON.stringify(run.applies[0].error ?? run.applies[0].steps));
    assert.ok(run.questions.some((q) => q.includes('Enter 接受') && q.includes('e 按宿主设置')), 'authorization is a single-screen prompt');
    assert.ok(diffPaths(before, snapshotTree(sb.root)).length > 0);
    const saved = loadSettings(sb.home)!;
    assert.equal(saved.autoEnable, false);
    assert.equal(saved.overrides[keyA], 'on');
    const inspected = inspectSetup(cfg);
    const projectA = inspected.agents.find((a) => a.harness === 'codex')!.projects[0];
    assert.equal(projectA.enabled, true);
    assert.equal(projectA.activation, 'active');

    // A future newly discovered project follows manual policy (not enabled until explicitly turned on).
    writeRecentCodexSession(sb, 'manual-b', now - 1_000, 30_000, rootB);
    const futurePlan = await planSetup(cfg, {});
    assert.equal(futurePlan.ready, true);
    assert.equal(futurePlan.selection.selected.length, 0);
    assert.ok(futurePlan.selection.skipped.some((s) => s.sourceKey === keyB && s.reason === 'not_enabled'));
    assert.deepEqual(futurePlan.targets.map((t) => canonicalPath(t.root)), [canonicalPath(rootA)]);
    assert.equal(futurePlan.targets.some((t) => canonicalPath(t.root) === canonicalPath(rootB)), false);

    // Explicitly closed old setting is respected and preserved on an Enter-through reconfigure.
    saveSettings(sb.home, { ...saved, autoEnable: false, overrides: { [keyA]: 'on', [keyB]: 'off' } });
    const reconfLines = [
      '', // understand
      '', // sources: keep current
      '', // automatic Dreaming: default off
      '', // provider: keep current
      '', // authorization: keep current
      '', // cold start
      '', // limit
      '', // new project policy: keep manual
      'q', // cancel confirm
    ];
    const beforeReconf = snapshotTree(sb.root);
    const reconf = await runTerminal(cfg, reconfLines, { entry: 'setup' });
    assert.equal(reconf.code, 0, reconf.errorOutput + reconf.output);
    assert.equal(reconf.questions.filter((q) => q.includes('p 按项目调整')).length, 1, 'one optional project entry, no per-project questions');
    const reconfPlan = reconf.plans[reconf.plans.length - 1];
    assert.equal(reconfPlan.draft.autoEnable, false);
    assert.equal(reconfPlan.draft.overrides[keyA], 'on');
    assert.equal(reconfPlan.draft.overrides[keyB], 'off', 'explicitly closed project stays closed');
    assert.ok(reconfPlan.selection.skipped.some((s) => s.sourceKey === keyB && s.reason === 'source_disabled'));
    assert.equal(reconf.applies.length, 0);
    assert.deepEqual(diffPaths(beforeReconf, snapshotTree(sb.root)), []);

    // Skill/CLI callers express current selection with the same overrides scheme.
    const skillDraft = {
      sources: ['codex'] as const,
      provider: { kind: 'api' as const, baseUrl: base, model: 'chosen', keyEnv: 'SM_TEST_TERMINAL_KEY' },
      modules: defaults().modules,
      autoEnable: false,
      windowDays: 7,
      coldStart: { mode: 'recent' as const, limit: 5 },
      ignoreGit: true,
      overrides: { [keyA]: 'on' as const, [keyB]: 'off' as const },
    };
    const skillPlan = await planSetup(cfg, { draft: { ...skillDraft, sources: [...skillDraft.sources] } });
    assert.deepEqual(
      skillPlan.selection.selected.map((s) => `${s.sourceKey}|${s.sessionId}`).sort(),
      reconfPlan.selection.selected.map((s) => `${s.sourceKey}|${s.sessionId}`).sort(),
    );
    assert.deepEqual(
      skillPlan.selection.skipped
        .filter((s) => s.sourceKey === keyB)
        .map((s) => s.reason)
        .sort(),
      reconfPlan.selection.skipped
        .filter((s) => s.sourceKey === keyB)
        .map((s) => s.reason)
        .sort(),
    );
  } finally {
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('terminal authorization supports per-host modules and Enter-through reconfigure preserves differing host choices', async () => {
  const sb = makeSandbox('terminal-per-host-modules');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-per-host-modules' }));
  const cfg = cfgFor(sb);
  try {
    const now = Date.now();
    fs.mkdirSync(path.join(sb.projectDir, '.git'), { recursive: true });
    writeRecentCodexSession(sb, 'hetero-codex', now, 60_000);
    writeClaudeSession(sb, 'hetero-claude', sb.projectDir, now - 30_000, '约定：Claude 会话使用共享项目记忆');
    const base = 'http://127.0.0.1:9/v1';
    const lines = [
      '', // understand
      '3', // default all -> keep codex + claude
      '', // continue
      '', // automatic Dreaming: default off
      '4', // provider api
      base,
      'chosen',
      'SM_TEST_TERMINAL_KEY',
      'e', // per-host authorization
      '', // guidance: keep on for both
      '1', // mcp: codex on, claude off
      '1', // hook: codex on, claude off
      '', // skill: keep on for both
      '', // accept authorization after re-render
      '', // cold start mode
      '', // limit
      '', // new project policy
      '', // confirm apply
    ];
    const run = await runTerminal(cfg, lines);
    assert.equal(run.code, 0, run.errorOutput + run.output);
    assert.equal(run.applies.length, 1);
    const applied = run.applies[0];
    assert.equal(applied.ok, true, JSON.stringify(applied.error ?? applied.steps));
    const plan = run.plans[run.plans.length - 1];
    assert.equal(plan.draft.modules.codex.mcp, true);
    assert.equal(plan.draft.modules.codex.hook, true);
    assert.equal(plan.draft.modules.claude.mcp, false);
    assert.equal(plan.draft.modules.claude.hook, false);
    assert.match(run.output, /Codex：使用指引=开，MCP=开，SessionStart Hook=开/);
    assert.match(run.output, /Claude Code：使用指引=开，MCP=关，SessionStart Hook=关/);
    assert.equal(fs.existsSync(path.join(sb.codexHome, 'config.toml')), true, 'codex MCP enabled');
    assert.equal(fs.existsSync(path.join(sb.codexHome, 'hooks.json')), true, 'codex hook enabled');
    const claudePlugin = claudePluginDir(sb.claudeHome);
    assert.equal(fs.existsSync(path.join(claudePlugin, '.mcp.json')), false, 'claude MCP disabled');
    assert.equal(fs.existsSync(path.join(claudePlugin, 'hooks', 'hooks.json')), false, 'claude hook disabled');
    assert.equal(fs.existsSync(path.join(sb.claudeHome, 'CLAUDE.md')), true, 'claude guidance enabled');
    const saved = loadSettings(sb.home)!;
    assert.equal(saved.modules.codex.mcp, true);
    assert.equal(saved.modules.claude.mcp, false);
    assert.equal(saved.modules.codex.hook, true);
    assert.equal(saved.modules.claude.hook, false);

    await stopDaemonQuiet(sb);
    const beforeReconf = snapshotTree(sb.root);
    const reconfLines = [
      '', // understand
      '', // sources: keep
      '', // automatic Dreaming: default off
      '', // provider: keep
      '', // authorization: Enter keeps differing host values
      '', // cold start
      '', // limit
      '', // new project policy
      'q', // cancel at confirm
    ];
    const reconf = await runTerminal(cfg, reconfLines, { entry: 'setup' });
    assert.equal(reconf.code, 0, reconf.errorOutput + reconf.output);
    assert.equal(reconf.questions.filter((q) => q.includes('Enter 接受') && q.includes('e 按宿主设置')).length, 1, 'one authorization screen, not per module/host');
    const reconfPlan = reconf.plans[reconf.plans.length - 1];
    assert.equal(reconfPlan.draft.modules.codex.mcp, true);
    assert.equal(reconfPlan.draft.modules.claude.mcp, false, 'Enter must keep differing MCP authorization');
    assert.equal(reconfPlan.draft.modules.codex.hook, true);
    assert.equal(reconfPlan.draft.modules.claude.hook, false, 'Enter must keep differing hook authorization');
    assert.equal(reconf.applies.length, 0);
    assert.deepEqual(diffPaths(beforeReconf, snapshotTree(sb.root)), []);
  } finally {
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('confirm summary lists each landing root, session counts, write locations and changes once; wording and help cover three hosts', async () => {
  const sb = makeSandbox('terminal-confirm-multi');
  const restoreEnv = setEnv(sandboxEnv(sb, { SM_TEST_TERMINAL_KEY: 'sk-test-confirm-multi' }));
  const cfg = cfgFor(sb);
  const rootA = sb.projectDir;
  const rootB = path.join(sb.root, 'project-b');
  try {
    const now = Date.now();
    fs.mkdirSync(path.join(rootA, '.git'), { recursive: true });
    fs.writeFileSync(path.join(rootA, '.gitignore'), 'node_modules/\n');
    fs.mkdirSync(rootB, { recursive: true });
    writeRecentCodexSession(sb, 'confirm-a', now, 60_000, rootA);
    writeRecentCodexSession(sb, 'confirm-b', now, 30_000, rootB);
    const base = 'http://127.0.0.1:9/v1';
    const lines = [
      '', // understand
      '2,3', // default all -> keep codex only
      '', // continue
      'y', // turn on automatic Dreaming for both projects
      '4', // provider api
      base,
      'chosen',
      'SM_TEST_TERMINAL_KEY',
      '', // authorization accept all
      '', // cold start
      '', // limit
      '', // new project policy
      'v', // expand full file list
      'q', // cancel at confirm (preview only)
    ];
    const before = snapshotTree(sb.root);
    const run = await runTerminal(cfg, lines);
    assert.equal(run.code, 0, run.errorOutput + run.output);
    assert.ok(run.questions.some((q) => q.includes('p 按项目调整')), 'project adjustment stays an optional entry, not per-project questions');
    const plan = run.plans[run.plans.length - 1];
    assert.equal(plan.targets.length, 2);
    assert.ok(plan.targets.every((target) => target.dreaming_enabled));
    const confirmIndex = run.output.lastIndexOf('6/7  确认');
    assert.ok(confirmIndex >= 0);
    const confirmText = run.output.slice(confirmIndex);
    assert.ok(confirmText.includes(path.join(rootA, '.smemory')));
    assert.ok(confirmText.includes(path.join(rootB, '.smemory')));
    assert.doesNotMatch(confirmText, /写入同一个/);
    assert.match(confirmText, /分布写入 2 个落点/);
    assert.match(confirmText, /落点变更/);
    assert.match(confirmText, /修改 \.gitignore（追加 \.smemory\/）/);
    assert.match(confirmText, /跳过 \.gitignore（非 Git 项目）/);
    const configA = path.join(rootA, '.smemory', 'config.yaml');
    const configB = path.join(rootB, '.smemory', 'config.yaml');
    const gitignoreA = path.join(rootA, '.gitignore');
    assert.equal(confirmText.split(configA).length - 1, 1, 'project config path listed once in the confirm page');
    assert.equal(confirmText.split(configB).length - 1, 1, 'second landing config path listed once');
    assert.equal(confirmText.split(gitignoreA).length - 1, 1, 'git ignore path listed once, not repeated');
    assert.doesNotMatch(confirmText, /本次计划写入 \d+ 个路径：/);
    assert.equal(run.applies.length, 0);
    assert.deepEqual(diffPaths(before, snapshotTree(sb.root)), []);

    const options = buildSetupOptions(cfg);
    for (const stage of options.stages) {
      assert.doesNotMatch(stage.description, /说明本地存储|核对逐宿主|分开报告|逐项确认/, `${stage.id} uses direct functional wording`);
    }
    assert.match(options.stages[0].description, /Codex、Claude Code 与 Antigravity/);
    const guide = await runTerminal(cfg, [], { isTTY: false, entry: 'bare' });
    assert.match(guide.output, /把项目约定整理成长期记忆，供 Codex、Claude Code 与 Antigravity 共用/);
    assert.doesNotMatch(guide.output, /说明本地存储/);

    const cliJs = path.resolve(__dirname, '..', 'src', 'cli.js');
    const help = spawnSync(process.execPath, ['--no-warnings', cliJs, 'help'], {
      cwd: sb.projectDir,
      env: { ...process.env, ...sandboxEnv(sb) },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(help.status, 0, help.stderr ?? '');
    assert.match(help.stdout ?? '', /Codex, Claude Code and Antigravity/);
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('terminal color honors explicit switch and degrades to identical plain text', async () => {
  const sb = makeSandbox('terminal-color');
  const cfg = cfgFor(sb);
  try {
    const plain = await runTerminal(cfg, [], { isTTY: false, entry: 'bare', color: false });
    assert.equal(plain.code, 0, plain.errorOutput + plain.output);
    assert.equal(plain.output.includes('\x1b['), false, 'plain mode emits no ANSI escapes');
    const colored = await runTerminal(cfg, [], { isTTY: false, entry: 'bare', color: true });
    assert.equal(colored.code, 0, colored.errorOutput + colored.output);
    assert.ok(colored.output.includes('\x1b['), 'explicit color enables ANSI styling');
    assert.equal(stripAnsi(colored.output), plain.output, 'color changes presentation only');
  } finally {
    cleanupSandbox(sb);
  }
});
