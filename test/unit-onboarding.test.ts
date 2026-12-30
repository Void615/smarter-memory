import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getConfig, type AppConfig } from '../src/config';
import { rawRequest } from '../src/daemon/client';
import { sourceKeyFor } from '../src/discovery';
import { uninstall } from '../src/installer';
import { defaultIpcPath } from '../src/platform';
import { applySetup, inspectSetup, planSetup } from '../src/setup';
import { runSetupCli } from '../src/setup-cli';
import { runSetupTerminal, type SetupIO } from '../src/setup-terminal';
import { defaults, loadSettings, saveSettings } from '../src/settings';
import { Store } from '../src/store/store';
import type { SetupPlan } from '../src/protocol';
import type { SetupDraft } from '../src/types';
import { canonicalPath, sha256 } from '../src/util';
import {
  cleanupSandbox,
  daemonCall,
  HOOK_JS,
  makeSandbox,
  REPO_ROOT,
  runCli,
  runCliJson,
  stopDaemon,
  waitForDaemon,
  writeJsonl,
  writeSession,
  type Sandbox,
} from './helpers';

const DAY_MS = 24 * 60 * 60 * 1000;

function cfgForRoot(sb: Sandbox, root: string): AppConfig {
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

function touch(file: string, ms: number): void {
  fs.utimesSync(file, new Date(ms), new Date(ms));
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

function testProcessEnv(sb: Sandbox, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SMARTER_MEMORY_HOME: sb.home,
    SMARTER_MEMORY_CODEX_HOME: sb.codexHome,
    SMARTER_MEMORY_GEMINI_HOME: sb.geminiHome,
    SMARTER_MEMORY_CLAUDE_HOME: sb.claudeHome,
    SMARTER_MEMORY_AGENTS_HOME: path.join(sb.root, 'agents'),
    SMARTER_MEMORY_DREAM_AUTO: 'false',
    SMARTER_MEMORY_DEBOUNCE_MS: '20',
    SMARTER_MEMORY_IDLE_TIMEOUT_MS: '60000',
    SMARTER_MEMORY_START_WAIT_MS: '3000',
    ...extra,
  };
  delete env.SMARTER_MEMORY_LLM;
  delete env.SMARTER_MEMORY_SOCKET;
  return env;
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

interface StubRequest {
  url: string;
  body: any;
  prompt: string;
  schema: string;
}

interface Stub {
  baseUrl: string;
  requests: StubRequest[];
  close: () => Promise<void>;
}

async function startStub(handler: (req: StubRequest, res: http.ServerResponse) => void): Promise<Stub> {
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
      const schema = String(body?.response_format?.json_schema?.name ?? '');
      const captured: StubRequest = { url: req.url ?? '', body, prompt, schema };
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

function chatCompletion(content: string, model = 'chosen', usage = { prompt_tokens: 19, completion_tokens: 7 }): unknown {
  return {
    id: 'chatcmpl-onboarding',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content } }],
    usage,
  };
}

function capture() {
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
}

async function rpc<T = any>(cfg: AppConfig, method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
  return rawRequest<T>(cfg.socketPath, method, params, timeoutMs);
}

async function waitDaemon(cfg: AppConfig, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await rawRequest(cfg.socketPath, 'ping', {}, 250);
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return false;
}

async function stopDaemonAt(cfg: AppConfig): Promise<void> {
  try {
    await rawRequest(cfg.socketPath, 'shutdown', {}, 800);
  } catch {
    /* ignore */
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try {
      await rawRequest(cfg.socketPath, 'ping', {}, 150);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
}

function spawnHook(
  sb: Sandbox,
  harness: 'codex' | 'claude' | 'antigravity',
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ['--no-warnings', HOOK_JS, 'SessionStart', '--harness', harness], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env,
    cwd,
    timeout: 10_000,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function makeAgySession(sb: Sandbox, id: string, workspace: string, lastActiveMs: number): void {
  const dir = path.join(sb.geminiHome, 'antigravity');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        preview TEXT NOT NULL DEFAULT "",
        workspace_uris TEXT NOT NULL,
        last_modified_time TEXT NOT NULL,
        app_data_dir TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT ""
      );
    `);
    const transcript = path.join(sb.geminiHome, 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '约定：未选择来源' }) + '\n');
    db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time, app_data_dir, parent_conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, 'Antigravity session', 'preview', JSON.stringify([pathToFileURL(workspace).toString()]), new Date(lastActiveMs).toISOString(), 'antigravity', '');
  } finally {
    db.close();
  }
}

// --------------------------------------------------------------------------- tests

test('retired TUI: help and dist hide tui, old onboarding RPC/status/markers are removed, v2 databases rebuild under new setup', async () => {
  const sb = makeSandbox('onboarding-retired');
  try {
    const helpRes = runCli(sb, ['help']);
    assert.equal(helpRes.status, 0);
    const help = helpRes.stdout;
    assert.doesNotMatch(help, /\btui\b/);
    assert.equal(help.includes('onboarding_'), false);

    const tui = runCli(sb, ['tui']);
    assert.equal(tui.status, 2);
    assert.match(tui.stderr, /Unknown command: tui/);

    const distHasTui =
      fs.existsSync(path.join(REPO_ROOT, 'dist', 'tui')) || fs.existsSync(path.join(REPO_ROOT, 'dist-test', 'tui'));
    assert.equal(distHasTui, false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src', 'tui')), false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'docs', 'tui.md')), false);
    for (const ref of ['onboarding.md', 'configuration.md', 'memory.md', 'troubleshooting.md']) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, 'skills', 'smarter-memory', 'references', ref)), true, ref);
    }

    // A TUI-era v2 database with the old completion marker opens, drops the marker, and rebuilds progress.
    const cfg = cfgForRoot(sb, sb.projectDir);
    fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true });
    const old = new DatabaseSync(cfg.dbPath);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES ('schema_version', '2');
      INSERT INTO meta(key, value) VALUES ('onboarding_completed_at', '2026-12-25T00:00:00.000Z');
      INSERT INTO meta(key, value) VALUES ('onboarding_version', '1');
      CREATE TABLE revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        action TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        reason TEXT,
        session_id TEXT,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        cwd TEXT,
        transcript_path TEXT,
        transcript_hash TEXT,
        deposit_count INTEGER NOT NULL DEFAULT 1,
        first_deposited_at INTEGER NOT NULL,
        last_deposited_at INTEGER NOT NULL
      );
      INSERT INTO revisions(item_id, project_key, action, session_id, source, created_at)
        VALUES ('itm_legacy', 'p_old', 'create', 'raw-session', 'bootstrap', 1);
      INSERT INTO sessions(session_id, project_key, transcript_hash, deposit_count, first_deposited_at, last_deposited_at)
        VALUES ('raw-session', 'p_old', 'legacy-hash', 1, 1, 1);
    `);
    old.close();

    const status = runCliJson(sb, ['status']);
    assert.equal('onboarding' in status, false);
    assert.equal(await waitForDaemon(sb), true);
    for (const method of ['onboarding_status', 'onboarding_plan', 'onboarding_complete', 'onboarding_reset']) {
      await assert.rejects(
        () => daemonCall(sb, method, { cwd: sb.projectDir }),
        (err: any) => err?.code === 'UNKNOWN_METHOD',
        `${method} must be retired`,
      );
    }
    await stopDaemon(sb);
    await new Promise((r) => setTimeout(r, 150));

    const store = new Store(cfg.dbPath);
    try {
      assert.equal(store.getMeta('schema_version'), '3');
      assert.equal(store.getMeta('onboarding_completed_at'), null, 'old TUI completion marker is removed');
      assert.equal(store.getMeta('onboarding_version'), null);
      const legacyCount = (store.db.prepare('SELECT COUNT(*) AS n FROM legacy_v2_sessions').get() as { n: number }).n;
      assert.equal(legacyCount, 1, 'v2 session progress is preserved aside and rebuilt');
      assert.equal(
        (store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n,
        0,
        'progress is rebuilt under source-qualified keys',
      );
      const rev = store.listRevisions('itm_legacy')[0];
      assert.equal(rev.session_id, 'raw-session');
      assert.deepEqual(rev.session_keys, []);
    } finally {
      store.close();
    }

    // The old install is detected as a legacy install and can be reconfigured through the shared setup path.
    const inspect = inspectSetup(cfg);
    assert.equal(inspect.setup_state, 'legacy_install');
    assert.equal(inspect.existing_install, true);
  } finally {
    await stopDaemon(sb).catch(() => {});
    cleanupSandbox(sb);
  }
});

test('joint acceptance: two hosts share one shop landing, agree on 5+3 preview, trial once, keep cross-host corrections, skip old history, close a source, auto/manual new projects and uninstall cleanly', async () => {
  const sb = makeSandbox('onboarding-acceptance');
  const shop = path.join(sb.root, 'shop');
  fs.mkdirSync(path.join(shop, '.git'), { recursive: true });
  fs.writeFileSync(path.join(shop, '.gitignore'), '# user rules\nnode_modules/\n');

  // User-owned host files and a standalone pre-installed Skill that uninstall must restore exactly.
  const origHooks = {
    description: 'user hooks',
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep' }] }] },
  };
  const origConfig = '# user config\nmodel = "gpt-5"\n';
  const origAgents = '# user agents\nkeep this line\n';
  const origClaude = '# user claude\nkeep this line\n';
  fs.writeFileSync(path.join(sb.codexHome, 'hooks.json'), JSON.stringify(origHooks, null, 2) + '\n');
  fs.writeFileSync(path.join(sb.codexHome, 'config.toml'), origConfig);
  fs.writeFileSync(path.join(sb.codexHome, 'AGENTS.md'), origAgents);
  fs.writeFileSync(path.join(sb.claudeHome, 'CLAUDE.md'), origClaude);
  const standaloneSkillDir = path.join(sb.root, 'agents', 'skills', 'smarter-memory');
  const skillSourceDir = path.join(REPO_ROOT, 'skills', 'smarter-memory');
  const copyDir = (rel = '') => {
    const src = path.join(skillSourceDir, rel);
    const dest = path.join(standaloneSkillDir, rel);
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.isDirectory()) copyDir(path.join(rel, entry.name));
      else fs.copyFileSync(path.join(src, entry.name), path.join(dest, entry.name));
    }
  };
  copyDir();
  const standaloneSkillBefore = snapshotTree(standaloneSkillDir);

  const state = { mode: 'trial' as 'trial' | 'formal' | 'overwrite' | 'auto-project' | 'idle' };
  const stub = await startStub((req, res) => {
    const op = (title: string, rule: string, scope: string, why: string) => ({
      page: 'convention',
      op: 'create',
      title,
      fields: { rule, scope, why },
    });
    let operations: unknown[] = [];
    if (state.mode === 'trial') {
      operations = [op('试用样例约定', '单次提取只做预览', 'trial', '试用')];
    } else if (state.mode === 'formal') {
      if (req.prompt.includes('CODEX_FACT_MARKER')) {
        operations.push(op('Codex 侧约定', '所有导出必须流式写入（Codex）', 'src/export.ts', 'Codex 来源'));
      }
      if (req.prompt.includes('CLAUDE_FACT_MARKER')) {
        operations.push(op('Claude 侧约定', '共享知识可跨宿主检索（Claude）', 'src/shared.ts', 'Claude 来源'));
      }
    } else if (state.mode === 'overwrite') {
      operations = [op('跨宿主主动约定', '自动沉淀不应覆盖保护条目', 'src/shared', '自动')];
    } else if (state.mode === 'auto-project') {
      operations = [op('自动新项目约定', '自动启用的新项目会处理历史', 'src', '自动')];
    }
    respondJson(res, 200, chatCompletion(JSON.stringify({ operations })));
  });
  const keyEnv = 'SM_TEST_ONBOARDING_KEY';
  const procEnv = testProcessEnv(sb, { [keyEnv]: 'sk-test-onboarding-acceptance' });
  const restoreEnv = setEnv({
    SMARTER_MEMORY_HOME: sb.home,
    SMARTER_MEMORY_CODEX_HOME: sb.codexHome,
    SMARTER_MEMORY_GEMINI_HOME: sb.geminiHome,
    SMARTER_MEMORY_CLAUDE_HOME: sb.claudeHome,
    SMARTER_MEMORY_AGENTS_HOME: path.join(sb.root, 'agents'),
    SMARTER_MEMORY_DREAM_AUTO: 'false',
    SMARTER_MEMORY_DEBOUNCE_MS: '20',
    SMARTER_MEMORY_IDLE_TIMEOUT_MS: '60000',
    SMARTER_MEMORY_START_WAIT_MS: '3000',
    SMARTER_MEMORY_LLM: undefined,
    SMARTER_MEMORY_SOCKET: undefined,
    [keyEnv]: 'sk-test-onboarding-acceptance',
  });
  try {
    const now = Date.now();
    const codexKey = sourceKeyFor('codex', canonicalPath(shop));
    const claudeKey = sourceKeyFor('claude', canonicalPath(shop));

    // Codex: 8 eligible candidates (including a shared ID), one current session, one exact-7-day boundary record.
    const codexIds = ['shared-1', ...Array.from({ length: 7 }, (_, i) => `codex-${i + 2}`)];
    codexIds.forEach((id, idx) => {
      const marker = id === 'shared-1' ? 'CODEX_FACT_MARKER' : 'ordinary';
      const file = writeSession(sb, {
        id,
        cwd: shop,
        user: `约定：${marker} ${id} 必须流式写入`,
        assistant: `决定：按约定处理 ${id}`,
        commands: [{ cmd: 'npm test', output: 'Tests: 2 passed', exit: 0 }],
        files: [`src/${id}.ts`],
      });
      touch(file, now - (idx + 1) * 60_000);
    });
    const currentFile = writeSession(sb, {
      id: 'current-1',
      cwd: shop,
      user: '当前触发会话的内容不应被整理',
      assistant: '当前会话',
      commands: [],
      files: [],
    });
    touch(currentFile, now - 20 * 60_000);
    const boundaryFile = writeSession(sb, {
      id: 'boundary-old',
      cwd: shop,
      user: '约定：恰好七天的旧记录必须排除',
      assistant: '旧记录',
      commands: [],
      files: [],
    });
    touch(boundaryFile, now - 7 * DAY_MS - 5_000);

    // Claude: 3 eligible candidates including the same host-native ID as Codex.
    writeClaudeSession(sb, 'shared-1', shop, now - 30_000, '约定：CLAUDE_FACT_MARKER 共享知识必须跨宿主可查');
    writeClaudeSession(sb, 'claude-2', shop, now - 3.5 * 60_000, '约定：claude-2 使用共享项目记忆');
    writeClaudeSession(sb, 'claude-3', shop, now - 4.5 * 60_000, '约定：claude-3 使用共享项目记忆');

    // Unselected Antigravity source with a recent session.
    makeAgySession(sb, 'agy-unselected', shop, now - 10_000);

    const cfg = cfgForRoot(sb, shop);
    const d = defaults();
    const draft: SetupDraft = {
      sources: ['codex', 'claude'],
      provider: { kind: 'api', baseUrl: stub.baseUrl, model: 'chosen', keyEnv },
      modules: d.modules,
      autoEnable: true,
      windowDays: 7,
      coldStart: { mode: 'recent', limit: 5 },
      ignoreGit: true,
      overrides: {},
      dreaming: false,
    };
    const currentSession = { sourceKey: codexKey, sessionId: 'current-1' };

    // --- entry 1: interactive terminal (plan only, cancel at confirm) vs entry 2: CLI JSON plan ---
    const beforePreview = snapshotTree(sb.root);
    const questions: string[] = [];
    const plans: SetupPlan[] = [];
    let termOut = '';
    let termErr = '';
    const io: SetupIO = {
      cfg,
      lines: [
        '', // understand
        '3', // default all -> keep codex + claude
        '', // continue
        '', // automatic Dreaming: default off
        '4', // provider: api
        stub.baseUrl,
        'chosen',
        keyEnv,
        '', // authorization accept all
        '', // cold start mode: default recent
        '', // limit: default 5
        '', // new project policy: default auto
        'q', // cancel at confirm (preview only)
      ],
      isTTY: true,
      color: false,
      write: (s) => {
        termOut += s;
      },
      writeErr: (s) => {
        termErr += s;
      },
      questions,
      onPlan: (p) => plans.push(p),
    };
    assert.equal(await runSetupTerminal(io), 0, termErr + termOut);
    assert.equal(plans.length, 1);
    const terminalPlan = plans[plans.length - 1];

    const planCapture = capture();
    assert.equal(
      await runSetupCli(cfg, ['plan'], {
        ...planCapture.opts,
        stdinText: JSON.stringify({ ...draft, currentSession }),
      }),
      0,
      planCapture.stderr(),
    );
    const cliPlan = JSON.parse(planCapture.stdout()) as SetupPlan;

    const selected = cliPlan.selection.selected;
    assert.equal(selected.length, 8);
    assert.equal(selected.filter((s) => s.sourceKey === codexKey).length, 5);
    assert.equal(selected.filter((s) => s.sourceKey === claudeKey).length, 3);
    const shared = selected.filter((s) => s.sessionId === 'shared-1');
    assert.equal(shared.length, 2);
    assert.notEqual(shared[0].sourceKey, shared[1].sourceKey);
    assert.equal(cliPlan.selection.skipped.find((s) => s.sessionId === 'current-1')?.reason, 'current_session');
    assert.equal(cliPlan.selection.selected.some((s) => s.sessionId === 'boundary-old'), false);
    const selectedKey = (s: { sourceKey: string; sessionId: string }) => `${s.sourceKey}|${s.sessionId}`;
    assert.deepEqual(
      terminalPlan.selection.selected.map(selectedKey).sort(),
      selected.map(selectedKey).sort(),
      'both entries select the same 5 + 3 sessions',
    );
    assert.equal(terminalPlan.selection.selected.length, 8);
    assert.equal(cliPlan.summary.per_source.length, 2);
    for (const src of cliPlan.summary.per_source) {
      assert.equal(src.projects.length, 1);
      assert.equal(src.projects[0].name, 'shop');
      assert.equal(src.projects[0].root, shop, 'both hosts land in the same shop directory');
    }
    const gitChanges = cliPlan.project_changes.filter((c) => c.kind === 'git-ignore' && (c.action === 'create' || c.action === 'update'));
    assert.equal(gitChanges.length, 1);
    assert.equal(gitChanges[0].path, path.join(shop, '.gitignore'));
    const termGit = terminalPlan.project_changes.filter((c) => c.kind === 'git-ignore' && (c.action === 'create' || c.action === 'update'));
    assert.deepEqual(termGit, gitChanges);
    assert.equal(cliPlan.confirmation.model_calls, 0);
    assert.equal(terminalPlan.confirmation.model_calls, 0);
    assert.deepEqual(terminalPlan.targets, cliPlan.targets);
    assert.equal(stub.requests.length, 0, 'preview makes zero model calls');
    assert.deepEqual(diffPaths(beforePreview, snapshotTree(sb.root)), [], 'preview writes nothing');
    const inspectDraft = inspectSetup(cfg, { draft });
    assert.equal(inspectDraft.agents.find((a) => a.harness === 'codex')!.selected, true);
    assert.equal(inspectDraft.agents.find((a) => a.harness === 'claude')!.selected, true);
    assert.equal(inspectDraft.agents.find((a) => a.harness === 'antigravity')!.selected, false);

    // --- trial one session before formal generation: one extraction, usage, no Dreaming, no writes ---
    state.mode = 'trial';
    const trialCapture = capture();
    assert.equal(
      await runSetupCli(cfg, ['trial'], {
        ...trialCapture.opts,
        stdinText: JSON.stringify({ draft, session: { sourceKey: codexKey, sessionId: 'shared-1' }, confirm: true }),
      }),
      0,
      trialCapture.stderr(),
    );
    const trial = JSON.parse(trialCapture.stdout());
    assert.equal(trial.ok, true);
    assert.equal(trial.status, 'extracted');
    assert.deepEqual(trial.calls, ['deposit_extract']);
    assert.equal(trial.call_count, 1);
    assert.equal(trial.dreaming_calls, 0);
    assert.equal(trial.usage_known, true);
    assert.equal(trial.tokens_in, 19);
    assert.equal(trial.tokens_out, 7);
    assert.deepEqual(trial.writes, []);
    assert.equal(trial.items.length, 1);
    assert.equal(stub.requests.length, 1);
    assert.equal(stub.requests[0].schema, 'deposit_extract');
    assert.equal(stub.requests[0].body.model, 'chosen');
    assert.deepEqual(diffPaths(beforePreview, snapshotTree(sb.root)), [], 'trial writes nothing');
    assert.equal(fs.existsSync(path.join(shop, '.smemory')), false);
    const afterTrialPlan = await planSetup(cfg, { draft: { ...draft, currentSession } });
    assert.equal(afterTrialPlan.selection.selected.length, 8, 'formal preview still selects 8 after trial');
    assert.equal(stub.requests.length, 1);

    // --- confirmed formal apply through CLI JSON ---
    state.mode = 'formal';
    const applyCapture = capture();
    assert.equal(
      await runSetupCli(cfg, ['apply'], {
        ...applyCapture.opts,
        stdinText: JSON.stringify({ plan: cliPlan, confirm: true }),
      }),
      0,
      applyCapture.stderr() + applyCapture.stdout(),
    );
    const applied = JSON.parse(applyCapture.stdout());
    assert.equal(applied.ok, true, JSON.stringify(applied.error ?? applied.steps));
    assert.deepEqual(
      applied.steps.map((s: any) => [s.id, s.status]),
      [
        ['settings', 'applied'],
        ['install', 'applied'],
        ['project', 'applied'],
        ['generate', 'applied'],
        ['activation', 'applied'],
      ],
    );
    assert.equal(applied.verification.generation.status, 'done');
    assert.equal(applied.verification.generation.failed, 0);
    assert.ok(applied.verification.generation.processed >= 1);
    assert.equal(applied.verification.retrieval.status, 'available');
    assert.ok(applied.verification.retrieval.active_items >= 2);
    assert.equal(fs.readFileSync(path.join(shop, '.gitignore'), 'utf8'), '# user rules\nnode_modules/\n.smemory/\n');
    assert.equal(fs.existsSync(cfg.configPath), true);
    assert.equal(fs.existsSync(cfg.dbPath), true);
    const skillTargets = [
      path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'references', 'onboarding.md'),
      path.join(sb.claudeHome, 'skills', 'smarter-memory', 'skills', 'smarter-memory', 'references', 'onboarding.md'),
    ];
    for (const target of skillTargets) assert.equal(fs.existsSync(target), true, target);
    assert.equal(fs.existsSync(path.join(sb.geminiHome, 'config', 'plugins', 'smarter-memory')), false, 'unselected Antigravity stays untouched');

    // Shared database: facts from both hosts; recent_jobs still exposes generation history.
    const itemsAfter = (await rpc(cfg, 'list_items', { cwd: shop, page: 'convention' })).items as any[];
    assert.ok(itemsAfter.some((it) => it.title === 'Codex 侧约定' && /Codex/.test(it.fields.rule)));
    assert.ok(itemsAfter.some((it) => it.title === 'Claude 侧约定' && /Claude/.test(it.fields.rule)));
    const recentAfterApply = await rpc(cfg, 'recent_jobs', { cwd: shop, limit: 5 });
    assert.ok(recentAfterApply.jobs.length >= 1);
    assert.ok(recentAfterApply.jobs[0].result?.totals || recentAfterApply.jobs[0].usage);
    assert.equal(Array.isArray(recentAfterApply.jobs[0].result?.pages ?? []), true);

    // --- cross-host active memory: add from one host, edit from the other, immediately searchable ---
    const added = await rpc(cfg, 'memory_add', {
      cwd: shop,
      page: 'convention',
      title: '跨宿主主动约定',
      fields: { rule: '用户明确要求记住的约定', scope: 'src/shared', why: '用户确认' },
      reason: '用户明确要求记住',
    });
    assert.equal(added.protection, 1);
    const addedId = added.item.id as string;
    const corrected = await rpc(cfg, 'memory_edit', {
      cwd: shop,
      id: addedId,
      fields: { rule: '用户明确要求记住的约定（另一宿主已纠偏）' },
      reason: '另一宿主核对代码后纠偏',
    });
    assert.equal(corrected.protection, 1);
    assert.equal(corrected.item.version, 2);
    const found = await rpc(cfg, 'memory_search', { cwd: shop, page: 'convention', query: '跨宿主主动约定' });
    assert.ok(found.items.some((it: any) => it.id === addedId && it.fields.rule.includes('另一宿主已纠偏')));
    const showAdded = await rpc(cfg, 'show_item', { item_id: addedId });
    assert.equal(showAdded.revisions.length, 2);
    assert.equal(showAdded.revisions[1].source, 'agent');

    // --- new session triggers incremental generation; skipped old history is not backfilled; protected memory wins ---
    state.mode = 'overwrite';
    const freshMs = Date.now() + 1000;
    const freshFile = writeSession(sb, {
      id: 'fresh-codex',
      cwd: shop,
      user: '约定：新会话里的规则进入增量整理',
      assistant: '决定：记录新会话事实',
      commands: [],
      files: [],
    });
    touch(freshFile, freshMs);
    const freshHook = spawnHook(sb, 'codex', { session_id: 'trigger-fresh', cwd: shop }, procEnv, shop);
    assert.equal(freshHook.status, 0, freshHook.stderr);
    assert.equal(freshHook.stdout, '');
    assert.equal(await waitDaemon(cfg), true);
    await rpc(cfg, 'drain', {}, 30_000);
    const recentAfterFresh = await rpc(cfg, 'recent_jobs', { cwd: shop, limit: 10 });
    const freshJob = recentAfterFresh.jobs.find((j: any) => j.kind === 'catchup');
    assert.ok(freshJob, 'new session enqueues catchup');
    assert.equal(freshJob.status, 'done');
    const processedFresh = (freshJob.result.sessions ?? []).filter((s: any) => s.status === 'processed');
    assert.deepEqual(processedFresh.map((s: any) => s.session_id), ['fresh-codex']);
    const processedIds = (freshJob.result.sessions ?? []).map((s: any) => s.session_id);
    for (const skippedId of ['boundary-old', 'current-1', 'codex-6', 'codex-7', 'codex-8']) {
      assert.equal(processedIds.includes(skippedId), false, `${skippedId} must not be backfilled`);
    }
    const freshConvention = (freshJob.result.pages ?? []).find((p: any) => p.page === 'convention');
    assert.ok(freshConvention?.guards?.includes(`blocked_protected:${addedId}`), JSON.stringify(freshConvention));
    const protectedNow = await rpc(cfg, 'show_item', { item_id: addedId });
    assert.equal(protectedNow.item.fields.rule, '用户明确要求记住的约定（另一宿主已纠偏）');
    assert.equal(protectedNow.item.version, 2);
    const afterIncremental = runCliJson(sb, ['list', '--cwd', shop]);
    assert.ok(afterIncremental.items.some((it: any) => it.id === addedId));
    assert.equal(
      afterIncremental.items.filter((it: any) => it.title === '跨宿主主动约定').length,
      1,
      'automatic deposit does not duplicate a protected title',
    );
    assert.ok(afterIncremental.items.some((it: any) => it.title === 'Codex 侧约定'));
    assert.ok(afterIncremental.items.some((it: any) => it.title === 'Claude 侧约定'));

    // --- close the Claude source: Codex triggers no longer read new Claude sessions; shared knowledge remains ---
    const currentSettings = loadSettings(sb.home)!;
    const offDraft: SetupDraft = {
      sources: currentSettings.sources,
      provider: currentSettings.provider,
      modules: currentSettings.modules,
      autoEnable: currentSettings.autoEnable,
      windowDays: currentSettings.windowDays,
      coldStart: currentSettings.coldStart,
      ignoreGit: currentSettings.ignoreGit,
      overrides: { ...currentSettings.overrides, [claudeKey]: 'off' },
    };
    const offPlan = await planSetup(cfg, { draft: offDraft });
    assert.equal(offPlan.ready, true);
    assert.ok(offPlan.selection.skipped.some((s) => s.sourceKey === claudeKey && s.reason === 'source_disabled') || offPlan.selection.selected.length === 0);
    const offApplied = await applySetup(cfg, { plan: offPlan, confirm: true });
    assert.equal(offApplied.ok, true, JSON.stringify(offApplied.error ?? offApplied.steps));
    const knowledgeBeforeCloseTrigger = (await rpc(cfg, 'list_items', { cwd: shop })).count;
    const claudeAfterClose = Date.now() + 2000;
    writeClaudeSession(sb, 'claude-after-close', shop, claudeAfterClose, '约定：关闭后新增的 Claude 会话不应被读取');
    const closedHook = spawnHook(sb, 'codex', { session_id: 'trigger-after-close', cwd: shop }, procEnv, shop);
    assert.equal(closedHook.status, 0, closedHook.stderr);
    await rpc(cfg, 'drain', {}, 20_000);
    const recentAfterClose = await rpc(cfg, 'recent_jobs', { cwd: shop, limit: 10 });
    const closeJob = recentAfterClose.jobs.find((j: any) => j.kind === 'catchup');
    assert.ok(closeJob);
    const closeProcessed = (closeJob.result.sessions ?? []).map((s: any) => s.session_id);
    assert.equal(closeProcessed.includes('claude-after-close'), false, 'closed source is not read by another host trigger');
    const knowledgeAfterCloseTrigger = (await rpc(cfg, 'list_items', { cwd: shop })).count;
    assert.equal(knowledgeAfterCloseTrigger, knowledgeBeforeCloseTrigger, 'closing a source keeps shared knowledge');
    assert.ok((await rpc(cfg, 'memory_search', { cwd: shop, page: 'convention', query: '跨宿主主动约定' })).items.length >= 1);

    // --- auto vs manual new-project policy: only the authorized auto path records processing ---
    const autoProject = path.join(sb.root, 'auto-project');
    fs.mkdirSync(autoProject, { recursive: true });
    state.mode = 'auto-project';
    const autoHistFile = writeSession(sb, {
      id: 'auto-hist',
      cwd: autoProject,
      user: '约定：自动启用的新项目处理历史',
      assistant: '已确认自动新项目',
      commands: [],
      files: [],
    });
    touch(autoHistFile, Date.now() - 10_000);
    const autoHook = spawnHook(sb, 'codex', { session_id: 'auto-current', cwd: autoProject }, procEnv, autoProject);
    assert.equal(autoHook.status, 0, autoHook.stderr);
    assert.equal(autoHook.stdout, '');
    const autoCfg = cfgForRoot(sb, autoProject);
    assert.equal(await waitDaemon(autoCfg, 6000), true);
    await rpc(autoCfg, 'drain', {}, 20_000);
    const autoItems = await rpc(autoCfg, 'list_items', { cwd: autoProject });
    assert.ok(autoItems.count >= 1, 'auto-enabled fresh project processes history');
    const autoJobs = await rpc(autoCfg, 'recent_jobs', { cwd: autoProject, limit: 5 });
    assert.ok(autoJobs.jobs.some((j: any) => j.kind === 'catchup'));
    await stopDaemonAt(autoCfg);

    const manualSettings = loadSettings(sb.home)!;
    saveSettings(sb.home, { ...manualSettings, autoEnable: false });
    const manualProject = path.join(sb.root, 'manual-project');
    fs.mkdirSync(manualProject, { recursive: true });
    const manualSession = writeSession(sb, {
      id: 'manual-hist',
      cwd: manualProject,
      user: '约定：手动策略的新项目不应自动处理',
      assistant: '不应处理',
      commands: [],
      files: [],
    });
    touch(manualSession, Date.now() - 10_000);
    const manualHook = spawnHook(sb, 'codex', { session_id: 'manual-current', cwd: manualProject }, procEnv, manualProject);
    assert.equal(manualHook.status, 0, manualHook.stderr);
    assert.equal(manualHook.stdout, '');
    assert.equal(fs.existsSync(path.join(manualProject, '.smemory')), false, 'manual policy does not create project memory');
    assert.equal(fs.existsSync(defaultIpcPath(path.join(manualProject, '.smemory'))), false, 'manual policy does not start a daemon');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(fs.existsSync(path.join(manualProject, '.smemory', 'memory.db')), false);

    // --- uninstall: restore user config, standalone Skill and keep project knowledge ---
    const un = uninstall(cfg, { target: 'all' });
    assert.equal(un.hooksRemoved, 1);
    assert.equal(un.configBlockRemoved, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.codexHome, 'hooks.json'), 'utf8')), origHooks);
    assert.equal(fs.readFileSync(path.join(sb.codexHome, 'config.toml'), 'utf8'), origConfig);
    assert.equal(fs.readFileSync(path.join(sb.codexHome, 'AGENTS.md'), 'utf8'), origAgents);
    assert.equal(fs.readFileSync(path.join(sb.claudeHome, 'CLAUDE.md'), 'utf8'), origClaude);
    assert.deepEqual(snapshotTree(standaloneSkillDir), standaloneSkillBefore, 'standalone Skill restored exactly');
    assert.equal(fs.existsSync(cfg.manifestPath), false);
    assert.equal(fs.existsSync(path.join(sb.claudeHome, 'skills', 'smarter-memory')), false);
    assert.equal(fs.existsSync(path.join(sb.geminiHome, 'config', 'plugins', 'smarter-memory')), false);
    assert.equal(fs.readFileSync(path.join(shop, '.gitignore'), 'utf8').split('.smemory/').length - 1, 1);
    assert.equal(fs.existsSync(cfg.configPath), true);
    assert.equal(fs.existsSync(cfg.dbPath), true, 'uninstall keeps project knowledge');

    await stopDaemonAt(cfg);
    await new Promise((r) => setTimeout(r, 150));
    const store = new Store(cfg.dbPath);
    try {
      const projectKey = store.listProjects()[0].project_key;
      const items = store.listItems(projectKey, {});
      assert.ok(items.some((it) => it.id === addedId && it.protection === 1));
      assert.ok(items.some((it) => it.title === 'Codex 侧约定'));
      assert.ok(items.some((it) => it.title === 'Claude 侧约定'));
      const sessionIds = (store.db.prepare('SELECT session_id FROM sessions').all() as Array<{ session_id: string }>).map(
        (r) => r.session_id,
      );
      assert.ok(sessionIds.includes('fresh-codex'));
      assert.ok(sessionIds.includes('shared-1'));
      for (const skippedId of ['boundary-old', 'current-1', 'codex-6', 'codex-7', 'codex-8', 'claude-after-close']) {
        assert.equal(sessionIds.includes(skippedId), false, `${skippedId} must not be recorded as processed`);
      }
    } finally {
      store.close();
    }
  } finally {
    await stopDaemonAt(cfgForRoot(sb, shop)).catch(() => {});
    await stopDaemon(sb).catch(() => {});
    restoreEnv();
    await stub.close();
    cleanupSandbox(sb);
  }
});
