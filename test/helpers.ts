import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stringify } from 'yaml';
import { rawRequest } from '../src/daemon/client';
import { defaultIpcPath, isWindows, killProcessTree } from '../src/platform';
import { MemoryConfig } from '../src/types';

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const CLI_JS = path.join(REPO_ROOT, 'dist', 'cli.js');
export const HOOK_JS = path.join(REPO_ROOT, 'dist', 'shell', 'hook.js');
export const MCP_JS = path.join(REPO_ROOT, 'dist', 'shell', 'mcp.js');

export interface Sandbox {
  root: string;
  home: string;
  codexHome: string;
  geminiHome: string;
  claudeHome: string;
  projectDir: string;
  env: NodeJS.ProcessEnv;
  socketPath: string;
}

export function sha1Hex(s: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require('node:crypto') as typeof import('node:crypto');
  return crypto.createHash('sha1').update(s).digest('hex');
}

export function makeSandbox(name: string): Sandbox {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), `smtest-${name}-`));
  const root = (fs.realpathSync.native ?? fs.realpathSync)(rawRoot);
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex');
  const geminiHome = path.join(root, 'gemini');
  const claudeHome = path.join(root, 'claude');
  const projectDir = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(geminiHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    SMARTER_MEMORY_HOME: home,
    SMARTER_MEMORY_CODEX_HOME: codexHome,
    SMARTER_MEMORY_GEMINI_HOME: geminiHome,
    SMARTER_MEMORY_CLAUDE_HOME: claudeHome,
    SMARTER_MEMORY_AGENTS_HOME: path.join(root, 'agents'),
    SMARTER_MEMORY_LLM: 'mock',
    SMARTER_MEMORY_DEBOUNCE_MS: '60',
    SMARTER_MEMORY_IDLE_TIMEOUT_MS: '60000',
    SMARTER_MEMORY_START_WAIT_MS: '3000',
  };
  // IPC endpoint is derived from <projectRoot>/.smemory (one daemon per project directory).
  const socketPath = defaultIpcPath(path.join(projectDir, '.smemory'));
  return { root, home, codexHome, geminiHome, claudeHome, projectDir, env, socketPath };
}

/**
 * Create a cross-platform fake CLI executable backed by a Node.js script.
 * On Windows, returns a `.cmd` shim invoking `process.execPath`; on POSIX, returns an executable script.
 */
export function makeFakeCli(dir: string, name: string, jsSource: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const jsPath = path.join(dir, `${name}.js`);
  if (isWindows) {
    fs.writeFileSync(jsPath, jsSource);
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "%~dp0${name}.js" %*\r\n`);
    return cmdPath;
  }
  const content = jsSource.startsWith('#!') ? jsSource : `#!/usr/bin/env node\n${jsSource}`;
  fs.writeFileSync(jsPath, content, { mode: 0o755 });
  return jsPath;
}

export function cleanupSandbox(sb: Sandbox): void {
  try {
    fs.rmSync(sb.root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

export function applySandboxEnv(sb: Sandbox): void {
  for (const [k, v] of Object.entries(sb.env)) {
    if (typeof v === 'string') process.env[k] = v;
  }
}

export function runCli(
  sb: Sandbox,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number } = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ['--no-warnings', CLI_JS, ...args], {
    env: { ...process.env, ...sb.env, ...(opts.env ?? {}) },
    cwd: opts.cwd ?? sb.projectDir,
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

export function runCliJson<T = any>(
  sb: Sandbox,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): T {
  const res = runCli(sb, [...args, '--json'], opts);
  if (res.status !== 0) {
    throw new Error(`cli ${args.join(' ')} failed (${res.status}): ${res.stderr}\n${res.stdout}`);
  }
  try {
    return JSON.parse(res.stdout) as T;
  } catch (e: any) {
    throw new Error(`cli ${args.join(' ')} did not return JSON: ${res.stdout.slice(0, 300)} / ${res.stderr.slice(0, 300)}`);
  }
}

export interface HookRunResult {
  status: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  parsed?: any;
  additionalContext?: string;
}

export function runHook(
  sb: Sandbox,
  event: string,
  input: Record<string, unknown>,
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): HookRunResult {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, ['--no-warnings', HOOK_JS, event], {
    input: JSON.stringify(input),
    env: { ...process.env, ...sb.env, ...(opts.env ?? {}) },
    cwd: opts.cwd ?? sb.projectDir,
    encoding: 'utf8',
    timeout: 15_000,
  });
  const elapsedMs = Date.now() - t0;
  const stdout = res.stdout ?? '';
  let parsed: any;
  if (stdout.trim()) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = undefined;
    }
  }
  return {
    status: res.status ?? -1,
    stdout,
    stderr: res.stderr ?? '',
    elapsedMs,
    parsed,
    additionalContext: parsed?.hookSpecificOutput?.additionalContext,
  };
}

/** Write `.smemory/config.yaml` from a resolved MemoryConfig object (test fixture helper). */
export function writeResolvedConfig(projectRoot: string, cfg: MemoryConfig): string {
  const pages: Record<string, unknown> = {};
  for (const p of cfg.pages) {
    const fields: Record<string, string> = {};
    for (const f of p.fields) fields[f.name] = f.description ?? '';
    const entry: Record<string, unknown> = { title: p.title, description: p.description, fields };
    if (p.include !== undefined) entry.include = p.include;
    if (p.exclude !== undefined) entry.exclude = p.exclude;
    if (p.signals !== undefined) entry.signals = p.signals;
    pages[p.id] = entry;
  }
  const raw = { version: 1, limits: cfg.limits, pages, dream: cfg.dream };
  const file = path.join(projectRoot, '.smemory', 'config.yaml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, stringify(raw, { lineWidth: 0 }));
  return file;
}

// ---------------------------------------------------------------- fixtures
export function writeJsonl(file: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

export interface SessionSpec {
  id: string;
  cwd: string;
  user: string;
  assistant: string;
  commands: Array<{ cmd: string; output: string; exit?: number }>;
  files: string[];
}

/** Write a Codex-style rollout JSONL (session_meta + messages + shell calls + outputs). */
export function writeSession(sb: Sandbox, spec: SessionSpec, dir?: string): string {
  const file = path.join(dir ?? path.join(sb.codexHome, 'sessions'), `rollout-${spec.id}.jsonl`);
  const records: unknown[] = [
    { timestamp: '2026-12-24T10:00:00.000Z', type: 'session_meta', payload: { id: spec.id, cwd: spec.cwd } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: spec.user }] },
    },
  ];
  let n = 0;
  for (const c of spec.commands) {
    n++;
    const callId = `call-${n}`;
    const exit = c.exit ?? (/AssertionError|TypeError|Error:/i.test(c.output) ? 1 : 0);
    records.push({
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', call_id: callId, arguments: JSON.stringify({ command: [c.cmd] }) },
    });
    records.push({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: callId,
        output: `exit code: ${exit}\n${c.output}`,
      },
    });
  }
  records.push({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: `${spec.assistant} 涉及文件: ${spec.files.join(' ')}` }],
    },
  });
  writeJsonl(file, records);
  return file;
}

// ------------------------------------------------------------- daemon RPC
export function daemonCall<T = any>(
  sb: Sandbox,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 15_000,
): Promise<T> {
  return rawRequest<T>(sb.socketPath, method, params, timeoutMs);
}

export async function waitForDaemon(sb: Sandbox, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await rawRequest(sb.socketPath, 'ping', {}, 250);
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return false;
}

export async function waitForDaemonDown(sb: Sandbox, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await rawRequest(sb.socketPath, 'ping', {}, 200);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

export async function stopDaemon(sb: Sandbox): Promise<void> {
  // The IPC endpoint closes before SQLite finishes checkpointing the WAL.
  const pidFile = path.join(sb.projectDir, '.smemory', 'runtime', 'daemon.pid');
  const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
  try {
    await rawRequest(sb.socketPath, 'shutdown', {}, 800);
  } catch {
    /* ignore */
  }
  await waitForDaemonDown(sb, 2500);
  if (pid > 0 && pid !== process.pid) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Sandbox daemon ${pid} did not exit after shutdown`);
  }
}

// ------------------------------------------------------------ MCP client
export class McpClient {
  private proc: ReturnType<typeof spawn>;
  private buf = '';
  private nextId = 1;
  private waiters = new Map<number, (msg: any) => void>();
  private stderr = '';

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
        if (msg.id !== undefined && this.waiters.has(msg.id)) {
          const w = this.waiters.get(msg.id)!;
          this.waiters.delete(msg.id);
          w(msg);
        }
      }
    });
    this.proc.stderr!.setEncoding('utf8');
    this.proc.stderr!.on('data', (d: string) => (this.stderr += d));
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`mcp request timeout: ${method} (stderr=${this.stderr.slice(0, 300)})`));
      }, timeoutMs);
      this.waiters.set(id, (msg) => {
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

  async callTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; payload: any; text: string }> {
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

export const BIG_NOISE = 'log line: compiling module chunk\n'.repeat(90); // ~3KB per tool output
