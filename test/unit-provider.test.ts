import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { collectDoctorChecks } from '../src/doctor';
import { ApiRunner, checkProvider, probeProvider, runnerFor } from '../src/llm';
import { AgyRunner } from '../src/llm/agy-runner';
import { ClaudeRunner } from '../src/llm/claude-runner';
import { CodexRunner } from '../src/llm/codex-runner';
import { isUsageUnknown } from '../src/llm/runner';
import { defaultMemoryConfig } from '../src/memory-config';
import { defaults, saveSettings } from '../src/settings';
import type { Provider, Settings } from '../src/types';
import {
  cleanupSandbox,
  daemonCall,
  makeFakeCli,
  makeSandbox,
  stopDaemon,
  waitForDaemon,
  writeResolvedConfig,
  writeSession,
  type Sandbox,
} from './helpers';

const TEST_HOOK_JS = path.resolve(__dirname, '..', 'src', 'shell', 'hook.js');

interface StubRequest {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: any;
  model?: string;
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
      const captured: StubRequest = {
        url: req.url ?? '',
        method: req.method ?? '',
        headers: req.headers,
        body,
        model: body && typeof body === 'object' && typeof body.model === 'string' ? body.model : undefined,
      };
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

function chatCompletion(
  content: string | null,
  opts: { model?: string; usage?: unknown; omitUsage?: boolean } = {},
): unknown {
  const body: Record<string, unknown> = {
    id: 'chatcmpl-test',
    model: opts.model ?? 'served-model',
    choices: [{ index: 0, message: { role: 'assistant', content } }],
  };
  if (!opts.omitUsage) body.usage = opts.usage ?? { prompt_tokens: 12, completion_tokens: 5 };
  return body;
}

function apiProvider(
  baseUrl: string,
  model = 'chosen',
  keyEnv = 'SM_TEST_PROVIDER_KEY',
): Extract<Provider, { kind: 'api' }> {
  return { kind: 'api', baseUrl, model, keyEnv };
}

function settingsFor(provider: Provider): Settings {
  const d = defaults();
  return {
    sources: ['codex', 'antigravity', 'claude'],
    modules: d.modules,
    provider,
    autoEnable: d.autoEnable,
    windowDays: d.windowDays,
    // Provider tests drive explicit bootstrap; skip automatic cold history on the hook.
    coldStart: { mode: 'skip', limit: d.coldStart.limit },
    ignoreGit: d.ignoreGit,
    overrides: d.overrides,
  };
}

function withEnv(name: string, value: string | undefined): () => void {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  };
}

function daemonEnv(sb: Sandbox, keyEnv: string, key: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...sb.env,
    [keyEnv]: key,
    SMARTER_MEMORY_DREAM_AUTO: 'false',
    ...extra,
  };
  delete env.SMARTER_MEMORY_LLM;
  return env;
}

function spawnHook(
  harness: 'codex' | 'claude' | 'antigravity',
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    process.execPath,
    ['--no-warnings', TEST_HOOK_JS, 'SessionStart', '--harness', harness],
    { input: JSON.stringify(input), encoding: 'utf8', env, cwd, timeout: 10_000 },
  );
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function writeSingleConventionConfig(sb: Sandbox): void {
  const base = defaultMemoryConfig();
  const convention = base.pages.find((p) => p.id === 'convention')!;
  writeResolvedConfig(sb.projectDir, { ...base, pages: [convention] });
}

test('api runner: sends system, prompt and schema; maps JSON, usage and duration', async () => {
  const stub = await startStub((_req, res) =>
    respondJson(res, 200, chatCompletion(JSON.stringify({ operations: [{ op: 'create' }] }))),
  );
  const envName = 'SM_TEST_PROVIDER_RUNNER_KEY';
  const restoreEnv = withEnv(envName, 'sk-test-runner-secret');
  try {
    const provider = apiProvider(stub.baseUrl, 'chosen', envName);
    const runner = new ApiRunner(provider, { timeoutMs: 5000 });
    const schema = {
      type: 'object',
      properties: { operations: { type: 'array' } },
      required: ['operations'],
    };
    const result = await runner.run({
      purpose: 'deposit_extract',
      system: 'SYSTEM PROMPT',
      prompt: 'USER PROMPT',
      outputSchema: schema,
    });
    assert.deepEqual(result.json, { operations: [{ op: 'create' }] });
    assert.equal(result.raw, JSON.stringify({ operations: [{ op: 'create' }] }));
    assert.deepEqual(result.usage, { input_tokens: 12, output_tokens: 5 });
    assert.equal(result.model, 'served-model');
    assert.equal(result.channel, 'api');
    assert.ok(result.duration_ms >= 0 && Number.isFinite(result.duration_ms));

    assert.equal(stub.requests.length, 1);
    const req = stub.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer sk-test-runner-secret');
    assert.match(String(req.headers['content-type']), /application\/json/);
    assert.equal(req.body.model, 'chosen');
    assert.deepEqual(req.body.messages, [
      { role: 'system', content: 'SYSTEM PROMPT' },
      { role: 'user', content: 'USER PROMPT' },
    ]);
    assert.equal(req.body.response_format.type, 'json_schema');
    assert.equal(req.body.response_format.json_schema.strict, true);
    assert.equal(req.body.response_format.json_schema.name, 'deposit_extract');
    assert.deepEqual(req.body.response_format.json_schema.schema, schema);
    assert.equal(req.body.stream, false);
  } finally {
    restoreEnv();
    await stub.close();
  }
});

test('api runner: missing usage stays unknown; auth failure redacts secret; unstructured response fails', async () => {
  const envName = 'SM_TEST_PROVIDER_ERR_KEY';
  const secret = 'sk-test-err-secret-987654';
  let mode: 'missing' | 'auth' | 'unstructured' | 'badjson' = 'missing';
  const stub = await startStub((_req, res) => {
    if (mode === 'missing') {
      return respondJson(res, 200, chatCompletion(JSON.stringify({ ok: true }), { omitUsage: true }));
    }
    if (mode === 'auth') {
      return respondJson(res, 401, { error: { message: `bad key ${secret}` } });
    }
    if (mode === 'badjson') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
      return;
    }
    return respondJson(res, 200, chatCompletion('plain text, no structure'));
  });
  const restore = withEnv(envName, secret);
  try {
    const provider = apiProvider(stub.baseUrl, 'chosen', envName);
    const runner = new ApiRunner(provider, { timeoutMs: 5000 });
    const req = { purpose: 'dream_l3', system: 's', prompt: 'p', outputSchema: { type: 'object' } };

    const missing = await runner.run(req);
    assert.equal(missing.usage.input_tokens, null);
    assert.equal(missing.usage.output_tokens, null);
    assert.equal(isUsageUnknown(missing.usage), true);

    mode = 'auth';
    const beforeAuth = stub.requests.length;
    await assert.rejects(
      () => runner.run(req),
      (err: any) => {
        assert.match(String(err.message), /HTTP 401/);
        assert.equal(String(err.message).includes(secret), false, 'error must not echo the API key');
        assert.doesNotMatch(String(err.message), /Bearer /);
        return true;
      },
    );
    assert.equal(stub.requests.length, beforeAuth + 1, 'auth failure must not retry or switch channel');

    mode = 'unstructured';
    await assert.rejects(() => runner.run(req), /not valid JSON|structured/i);
    mode = 'badjson';
    await assert.rejects(() => runner.run(req), /invalid JSON/i);

    const restoreMissing = withEnv(envName, undefined);
    try {
      const before = stub.requests.length;
      await assert.rejects(
        () => runner.run(req),
        (err: any) => {
          assert.match(String(err.message), new RegExp(envName));
          assert.equal(String(err.message).includes(secret), false);
          return true;
        },
      );
      assert.equal(stub.requests.length, before, 'missing key must fail before sending a request');
    } finally {
      restoreMissing();
    }
  } finally {
    restore();
    await stub.close();
  }
});

test('provider checks: checkProvider validates local config only; probeProvider performs one real call', async () => {
  const envName = 'SM_TEST_PROVIDER_PROBE_KEY';
  const secret = 'sk-test-probe-secret-12345';
  let fail = false;
  const stub = await startStub((_req, res) => {
    if (fail) return respondJson(res, 401, { error: { message: `unauthorized ${secret}` } });
    respondJson(res, 200, chatCompletion(JSON.stringify({ ok: true }), { usage: { prompt_tokens: 4, completion_tokens: 2 } }));
  });
  const provider = apiProvider(stub.baseUrl, 'probe-model', envName);
  const restore = withEnv(envName, undefined);
  const sb = makeSandbox('provider-check');
  const cfg = getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
  });
  try {
    const missing = await checkProvider(provider, cfg);
    assert.equal(missing.ok, false);
    assert.match(missing.detail, new RegExp(envName));
    assert.equal(stub.requests.length, 0);

    const restoreSet = withEnv(envName, secret);
    try {
      const ok = await checkProvider(provider, cfg);
      assert.equal(ok.ok, true);
      assert.match(ok.detail, /probe-model/);
      assert.match(ok.detail, /127\.0\.0\.1/);
      assert.match(ok.detail, /no request sent/i);
      assert.equal(ok.detail.includes(secret), false);
      assert.equal(stub.requests.length, 0, 'checkProvider must not call the model');

      const probed = await probeProvider(provider, cfg);
      assert.equal(probed.ok, true);
      assert.match(probed.detail, /probe-model/);
      assert.equal(probed.detail.includes(secret), false);
      assert.equal(stub.requests.length, 1);
      assert.equal(stub.requests[0].model, 'probe-model');
      assert.equal(stub.requests[0].body.response_format.json_schema.name, 'probe');

      fail = true;
      const failed = await probeProvider(provider, cfg);
      assert.equal(failed.ok, false);
      assert.match(failed.detail, /401/);
      assert.equal(failed.detail.includes(secret), false);
      assert.equal(stub.requests.length, 2);
    } finally {
      restoreSet();
    }
  } finally {
    restore();
    await stub.close();
    cleanupSandbox(sb);
  }
});

test('provider: doctor reports configured provider locally without probing the model', async () => {
  const stub = await startStub((_req, res) => respondJson(res, 200, chatCompletion(JSON.stringify({ ok: true }))));
  const envName = 'SM_TEST_PROVIDER_DOCTOR_KEY';
  const secret = 'sk-test-doctor-secret-123';
  const restore = withEnv(envName, secret);
  const restoreLlm = withEnv('SMARTER_MEMORY_LLM', undefined);
  const sb = makeSandbox('provider-doctor');
  try {
    saveSettings(sb.home, settingsFor(apiProvider(stub.baseUrl, 'doctor-model', envName)));
    const fakeCodex = makeFakeCli(sb.root, 'fake-doctor-codex', 'console.log("codex 0.0.0");');
    const cfg = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
      codexBin: fakeCodex,
      llmMode: 'codex',
    });
    const checks = await collectDoctorChecks(cfg, { probeDaemon: false, target: 'codex' });
    const llm = checks.find((c) => c.name === 'llm_provider');
    assert.ok(llm, 'doctor should expose llm_provider check');
    assert.equal(llm!.status, 'PASS');
    assert.match(llm!.detail, /doctor-model/);
    assert.equal(llm!.detail.includes(secret), false);
    assert.equal(stub.requests.length, 0, 'doctor must only check local configuration');
  } finally {
    restoreLlm();
    restore();
    await stub.close();
    cleanupSandbox(sb);
  }
});

test('provider: runnerFor reuses existing local runners and builds the API runner', () => {
  const sb = makeSandbox('provider-runner-for');
  try {
    const cfg = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
      llmMode: 'codex',
    });
    const codex = runnerFor({ kind: 'codex' }, cfg);
    const agy = runnerFor({ kind: 'antigravity' }, cfg);
    const claude = runnerFor({ kind: 'claude' }, cfg);
    const api = runnerFor(apiProvider('http://127.0.0.1:9/v1', 'm', 'SM_TEST_UNUSED_KEY'), cfg);
    assert.ok(codex instanceof CodexRunner);
    assert.ok(agy instanceof AgyRunner);
    assert.ok(claude instanceof ClaudeRunner);
    assert.equal(codex.name, 'codex');
    assert.equal(agy.name, 'agy');
    assert.equal(claude.name, 'claude');
    assert.equal(api.name, 'api');
  } finally {
    cleanupSandbox(sb);
  }
});

test('provider: daemon uses one configured API model for extract and dream regardless of host', async () => {
  const envName = 'SM_TEST_PROVIDER_DAEMON_KEY';
  const secret = 'sk-test-daemon-secret-abcdef';
  const stub = await startStub((req, res) => {
    const name = String(req.body?.response_format?.json_schema?.name ?? '');
    if (name === 'deposit_extract') {
      return respondJson(
        res,
        200,
        chatCompletion(
          JSON.stringify({
            operations: [
              { op: 'create', title: '导出约定', fields: { rule: '所有导出必须具名', scope: 'src' }, reason: 'api' },
            ],
          }),
          { model: 'chosen', usage: { prompt_tokens: 21, completion_tokens: 8 } },
        ),
      );
    }
    if (name === 'dream_l3') {
      return respondJson(
        res,
        200,
        chatCompletion(
          JSON.stringify({
            memory_md: '# Shop · MEMORY.md\n\n## 项目脉络\n- 所有导出必须具名。',
            wiki_ops: [],
            cited_item_ids: [],
            summary: 'api dream',
          }),
          { model: 'chosen', usage: { prompt_tokens: 31, completion_tokens: 9 } },
        ),
      );
    }
    return respondJson(res, 400, { error: { message: `unexpected purpose ${name}` } });
  });
  const sb = makeSandbox('provider-daemon-shared');
  const agentCounter = path.join(sb.root, 'agent-starts.log');
  const fakeAgent = makeFakeCli(
    sb.root,
    'fake-agent-provider',
    `require('node:fs').appendFileSync(${JSON.stringify(agentCounter)}, process.argv.slice(2).join(' ') + '\\n'); console.log('fake agent');`,
  );
  const env = daemonEnv(sb, envName, secret, {
    SMARTER_MEMORY_CODEX_BIN: fakeAgent,
    SMARTER_MEMORY_AGY_BIN: fakeAgent,
    SMARTER_MEMORY_CLAUDE_BIN: fakeAgent,
  });
  const agentStarts = (): number => {
    if (!fs.existsSync(agentCounter)) return 0;
    return fs.readFileSync(agentCounter, 'utf8').split('\n').filter(Boolean).length;
  };
  try {
    saveSettings(sb.home, settingsFor(apiProvider(stub.baseUrl, 'chosen', envName)));
    writeSingleConventionConfig(sb);
    writeSession(sb, {
      id: 'sess-provider-1',
      cwd: sb.projectDir,
      user: '约定：所有导出必须具名。',
      assistant: '已按约定在 src/index.ts 改为具名导出。',
      commands: [],
      files: ['src/index.ts'],
    });

    const first = spawnHook(
      'claude',
      { session_id: 'sess-provider-1', cwd: sb.projectDir },
      env,
      sb.projectDir,
    );
    assert.equal(first.status, 0, first.stderr);
    assert.equal(await waitForDaemon(sb, 6000), true);
    await daemonCall(sb, 'drain', {}, 15_000);

    const boot = await daemonCall<any>(
      sb,
      'bootstrap',
      { session_id: 'sess-provider-1', cwd: sb.projectDir },
      15_000,
    );
    assert.equal(boot.sessions_processed, 1);
    assert.equal(boot.totals.created, 1);
    const dream = await daemonCall<any>(sb, 'dream', { force: true, cwd: sb.projectDir }, 15_000);
    assert.equal(dream.skipped, false);
    assert.equal(dream.written, true);

    assert.deepEqual(stub.requests.map((x) => x.model), ['chosen', 'chosen']);
    assert.equal(agentStarts(), 0);
    assert.equal(stub.requests.length, 2);
    const [extractReq, dreamReq] = stub.requests;
    assert.equal(extractReq.url, '/v1/chat/completions');
    assert.equal(extractReq.headers.authorization, `Bearer ${secret}`);
    assert.equal(extractReq.body.response_format.json_schema.name, 'deposit_extract');
    assert.equal(extractReq.body.messages[0].role, 'system');
    assert.ok(extractReq.body.messages[0].content.length > 0);
    assert.ok(extractReq.body.messages[1].content.length > 0);
    assert.equal(dreamReq.headers.authorization, `Bearer ${secret}`);
    assert.equal(dreamReq.body.response_format.json_schema.name, 'dream_l3');
    assert.equal(dreamReq.body.model, 'chosen');

    const status1 = await daemonCall<any>(sb, 'status', {}, 5000);
    assert.equal(status1.llm.mode, 'api');
    assert.equal(status1.llm.configured_provider.model, 'chosen');

    // Restart the daemon through a different host harness: the selected model must not change.
    await stopDaemon(sb);
    const second = spawnHook(
      'antigravity',
      {
        conversationId: 'sess-other-host',
        workspacePaths: [sb.projectDir],
        hookEventName: 'SessionStart',
      },
      env,
      sb.projectDir,
    );
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout || '{}'), {});
    assert.equal(await waitForDaemon(sb, 6000), true);
    await daemonCall(sb, 'drain', {}, 15_000);
    const status2 = await daemonCall<any>(sb, 'status', {}, 5000);
    assert.equal(status2.llm.mode, 'api');
    assert.equal(status2.llm.configured_provider.model, 'chosen');
    assert.deepEqual(stub.requests.map((x) => x.model), ['chosen', 'chosen']);
    assert.equal(agentStarts(), 0);
  } finally {
    await stopDaemon(sb);
    await stub.close();
    cleanupSandbox(sb);
  }
});

test('provider: local harness provider completes extract and dream through the shared runner', async () => {
  const sb = makeSandbox('provider-local-claude');
  const callLog = path.join(sb.root, 'claude-calls.log');
  const fakeClaude = makeFakeCli(
    sb.root,
    'fake-claude-provider',
    `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + '\\n');
const i = args.indexOf('--json-schema');
const schema = i >= 0 ? args[i + 1] : '';
let out;
if (schema.includes('memory_md')) {
  out = {
    memory_md: '# Local · MEMORY.md\\n\\n## 项目脉络\\n- 本地通道生成。',
    wiki_ops: [],
    cited_item_ids: [],
    summary: 'local dream',
  };
} else {
  out = {
    operations: [
      { op: 'create', title: '本地约定', fields: { rule: '本地通道可用', scope: 'src' }, reason: 'local' },
    ],
  };
}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  structured_output: out,
  usage: { input_tokens: 7, output_tokens: 3 },
}));`,
  );
  const env = daemonEnv(sb, 'SM_TEST_LOCAL_UNUSED_KEY', 'unused', {
    SMARTER_MEMORY_CLAUDE_BIN: fakeClaude,
  });
  try {
    saveSettings(sb.home, settingsFor({ kind: 'claude' }));
    writeSingleConventionConfig(sb);
    writeSession(sb, {
      id: 'sess-local-1',
      cwd: sb.projectDir,
      user: '约定：本地通道可用。',
      assistant: '已确认 src/local.ts。',
      commands: [],
      files: ['src/local.ts'],
    });

    const cfg = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
      claudeBin: fakeClaude,
      llmMode: 'codex',
    });
    const localCheck = await checkProvider({ kind: 'claude' }, cfg);
    assert.equal(localCheck.ok, true);
    assert.match(localCheck.detail, /claude CLI/);
    assert.match(localCheck.detail, /no model call/i);

    const hook = spawnHook('claude', { session_id: 'sess-local-1', cwd: sb.projectDir }, env, sb.projectDir);
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(await waitForDaemon(sb, 6000), true);
    await daemonCall(sb, 'drain', {}, 15_000);
    const boot = await daemonCall<any>(
      sb,
      'bootstrap',
      { session_id: 'sess-local-1', cwd: sb.projectDir },
      15_000,
    );
    assert.equal(boot.sessions_processed, 1);
    assert.equal(boot.totals.created, 1);
    const dream = await daemonCall<any>(sb, 'dream', { force: true, cwd: sb.projectDir }, 15_000);
    assert.equal(dream.skipped, false);
    assert.equal(dream.written, true);
    assert.match(fs.readFileSync(path.join(sb.projectDir, '.smemory', 'MEMORY.md'), 'utf8'), /本地通道生成/);

    const status = await daemonCall<any>(sb, 'status', {}, 5000);
    assert.equal(status.llm.mode, 'claude');
    assert.equal(status.llm.configured_provider.source, 'settings');
    assert.equal(status.llm.configured_provider.kind, 'claude');

    const calls = fs
      .readFileSync(callLog, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    const modelCalls = calls.filter((args) => !args.includes('--version'));
    assert.equal(modelCalls.length, 2, 'extract and dream should each invoke the local claude CLI');
    assert.ok(modelCalls.every((args) => args.includes('--json-schema')));
  } finally {
    await stopDaemon(sb);
    cleanupSandbox(sb);
  }
});

test('provider: daemon re-reads user config on the next task and blocks invalid config without fallback', async () => {
  const envName = 'SM_TEST_PROVIDER_RELOAD_KEY';
  const secret = 'sk-test-reload-secret-xyz';
  const stub = await startStub((req, res) => {
    const name = String(req.body?.response_format?.json_schema?.name ?? '');
    if (name === 'deposit_extract') {
      return respondJson(
        res,
        200,
        chatCompletion(
          JSON.stringify({
            operations: [
              { op: 'create', title: '资源约定', fields: { rule: '必须显式关闭资源', scope: 'src' }, reason: 'api' },
            ],
          }),
          { model: String(req.body.model), usage: { prompt_tokens: 10, completion_tokens: 4 } },
        ),
      );
    }
    return respondJson(
      res,
      200,
      chatCompletion(
        JSON.stringify({
          memory_md: '# Reload · MEMORY.md\n\n## 项目脉络\n- 必须显式关闭资源。',
          wiki_ops: [],
          cited_item_ids: [],
          summary: 'reload dream',
        }),
        { model: String(req.body.model), usage: { prompt_tokens: 20, completion_tokens: 6 } },
      ),
    );
  });
  const sb = makeSandbox('provider-daemon-reload');
  const env = daemonEnv(sb, envName, secret);
  try {
    saveSettings(sb.home, settingsFor(apiProvider(stub.baseUrl, 'first-model', envName)));
    writeSingleConventionConfig(sb);
    writeSession(sb, {
      id: 'sess-reload-1',
      cwd: sb.projectDir,
      user: '约定：必须显式关闭资源。',
      assistant: '已按约定修复 src/resource.ts。',
      commands: [],
      files: ['src/resource.ts'],
    });

    const hook = spawnHook('codex', { session_id: 'sess-reload-1', cwd: sb.projectDir }, env, sb.projectDir);
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(await waitForDaemon(sb, 6000), true);
    await daemonCall(sb, 'drain', {}, 15_000);
    const boot = await daemonCall<any>(
      sb,
      'bootstrap',
      { session_id: 'sess-reload-1', cwd: sb.projectDir },
      15_000,
    );
    assert.equal(boot.sessions_processed, 1);

    // Update the user-level provider while the daemon is still running.
    saveSettings(sb.home, settingsFor(apiProvider(stub.baseUrl, 'second-model', envName)));
    const dream = await daemonCall<any>(sb, 'dream', { force: true, cwd: sb.projectDir }, 15_000);
    assert.equal(dream.skipped, false);
    assert.deepEqual(stub.requests.map((x) => x.model), ['first-model', 'second-model']);
    const status = await daemonCall<any>(sb, 'status', {}, 5000);
    assert.equal(status.llm.configured_provider.model, 'second-model');

    // Invalid user settings block the task instead of silently switching channels.
    fs.writeFileSync(
      path.join(sb.home, 'config.yaml'),
      `provider:\n  kind: api\n  model: second-model\n  keyEnv: ${envName}\n`,
    );
    const before = stub.requests.length;
    await assert.rejects(
      () => daemonCall(sb, 'dream', { force: true, cwd: sb.projectDir }, 15_000),
      (err: any) => {
        assert.match(String(err.message), /baseUrl/i);
        assert.equal(String(err.message).includes(secret), false);
        return true;
      },
    );
    assert.equal(stub.requests.length, before, 'invalid config must not call any model');
    const ping = await daemonCall<any>(sb, 'ping', {}, 2000);
    assert.equal(ping.pong, true);
  } finally {
    await stopDaemon(sb);
    await stub.close();
    cleanupSandbox(sb);
  }
});
