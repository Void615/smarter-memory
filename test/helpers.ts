import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { rawRequest } from '../src/daemon/client';

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const CLI_JS = path.join(REPO_ROOT, 'dist', 'cli.js');
export const HOOK_JS = path.join(REPO_ROOT, 'dist', 'shell', 'hook.js');
export const MCP_JS = path.join(REPO_ROOT, 'dist', 'shell', 'mcp.js');

export interface Sandbox {
  root: string;
  home: string;
  codexHome: string;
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `smtest-${name}-`));
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'codex');
  const projectDir = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    SMARTER_MEMORY_HOME: home,
    SMARTER_MEMORY_CODEX_HOME: codexHome,
    SMARTER_MEMORY_AGENTS_HOME: path.join(root, 'agents'),
    SMARTER_MEMORY_LLM: 'mock',
    SMARTER_MEMORY_DEBOUNCE_MS: '60',
    SMARTER_MEMORY_IDLE_TIMEOUT_MS: '60000',
    SMARTER_MEMORY_START_WAIT_MS: '3000',
  };
  const socketPath = path.join(os.tmpdir(), `sm-${sha1Hex(home).slice(0, 12)}.sock`);
  return { root, home, codexHome, projectDir, env, socketPath };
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

export function createFakeCodexState(
  codexHome: string,
  data: {
    projects: Array<{ id: string; name: string; roots: string[] }>;
    threads: Array<{
      id: string;
      project_id: string | null;
      cwd: string;
      rollout_path: string;
      recency_at_ms: number;
      archived?: number;
    }>;
  },
  file = 'state_1.sqlite',
): string {
  const dbPath = path.join(codexHome, file);
  try {
    fs.unlinkSync(dbPath);
  } catch {
    /* ignore */
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE project_roots (project_id TEXT, root_path TEXT);
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      cwd TEXT,
      rollout_path TEXT,
      recency_at_ms INTEGER,
      archived INTEGER DEFAULT 0
    );
  `);
  const insP = db.prepare('INSERT INTO projects(id, name) VALUES (?, ?)');
  const insR = db.prepare('INSERT INTO project_roots(project_id, root_path) VALUES (?, ?)');
  for (const p of data.projects) {
    insP.run(p.id, p.name);
    for (const r of p.roots) insR.run(p.id, r);
  }
  const insT = db.prepare(
    'INSERT INTO threads(id, project_id, cwd, rollout_path, recency_at_ms, archived) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const t of data.threads) {
    insT.run(t.id, t.project_id, t.cwd, t.rollout_path, t.recency_at_ms, t.archived ?? 0);
  }
  db.close();
  return dbPath;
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
  try {
    await rawRequest(sb.socketPath, 'shutdown', {}, 800);
  } catch {
    /* ignore */
  }
  await waitForDaemonDown(sb, 2500);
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
        try {
          this.proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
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