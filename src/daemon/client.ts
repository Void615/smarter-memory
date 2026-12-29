import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { AppConfig } from '../config';
import { DaemonResponse } from '../protocol';
import { ensureDir, sleep } from '../util';
import { VERSION } from '../version';

let reqCounter = 0;

export interface ClientError extends Error {
  code?: string;
}

function makeClientError(code: string, message: string): ClientError {
  const e = new Error(message) as ClientError;
  e.code = code;
  return e;
}

/** One request/response over the daemon's IPC endpoint (Unix socket or Windows Named Pipe, NDJSON). */
export function rawRequest<T = unknown>(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 5000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++reqCounter;
    let settled = false;
    let buf = '';
    const sock = net.createConnection(socketPath);
    const finish = (err: ClientError | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(value as T);
    };
    const timer = setTimeout(() => finish(makeClientError('TIMEOUT', `daemon request timed out (${method})`)), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      try {
        sock.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (e: any) {
        finish(makeClientError('WRITE_FAILED', String(e?.message ?? e)));
      }
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      try {
        const resp = JSON.parse(line) as DaemonResponse;
        if (resp.ok) finish(null, resp.result as T);
        else finish(makeClientError(resp.error?.code ?? 'DAEMON_ERROR', resp.error?.message ?? 'daemon error'));
      } catch (e: any) {
        finish(makeClientError('BAD_RESPONSE', String(e?.message ?? e)));
      }
    });
    sock.on('error', (e: NodeJS.ErrnoException) => finish(makeClientError(e.code ?? 'SOCKET_ERROR', e.message)));
    sock.on('close', () => {
      if (!settled) finish(makeClientError('CLOSED', 'socket closed before response'));
    });
  });
}

export function daemonEntryPath(): string {
  return path.join(__dirname, 'entry.js');
}

/** Read-only check for an initialized project store; never creates directories or the database. */
export function hasProjectStore(cfg: AppConfig): boolean {
  return fs.existsSync(cfg.dbPath);
}

export function spawnDaemon(cfg: AppConfig): void {
  try {
    ensureDir(cfg.projectRoot);
    const child = spawn(process.execPath, [daemonEntryPath()], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        SMARTER_MEMORY_PROJECT: cfg.projectRoot,
        SMARTER_MEMORY_LLM: process.env.SMARTER_MEMORY_LLM || cfg.llmMode,
      },
      cwd: cfg.projectRoot,
    });
    child.unref();
  } catch {
    /* fail-open: hooks must never break the caller */
  }
}

export async function pingDaemon(
  cfg: AppConfig,
  timeoutMs = 250,
): Promise<{ pong: boolean; pid?: number; version?: string; uptime_ms?: number } | null> {
  try {
    return await rawRequest<{ pong: boolean; pid?: number; version?: string; uptime_ms?: number }>(
      cfg.socketPath,
      'ping',
      {},
      timeoutMs,
    );
  } catch {
    return null;
  }
}

export async function isDaemonAlive(cfg: AppConfig, timeoutMs = 250): Promise<boolean> {
  return (await pingDaemon(cfg, timeoutMs)) !== null;
}

/** Lazy-start the daemon (single instance, guarded by socket liveness; restarts on version upgrade). */
export async function ensureDaemon(cfg: AppConfig, waitMs?: number): Promise<boolean> {
  const alive = await pingDaemon(cfg, 200);
  if (alive) {
    if (!alive.version || alive.version === VERSION) return true;
    try {
      await rawRequest(cfg.socketPath, 'shutdown', {}, 800);
    } catch {
      /* ignore */
    }
    const stopDeadline = Date.now() + 1500;
    while (Date.now() < stopDeadline) {
      if (!(await isDaemonAlive(cfg, 120))) break;
      await sleep(25);
    }
  }
  spawnDaemon(cfg);
  const deadline = Date.now() + (waitMs ?? cfg.daemonStartWaitMs);
  while (Date.now() < deadline) {
    await sleep(15);
    if (await isDaemonAlive(cfg, 150)) return true;
  }
  return false;
}

export async function callDaemon<T = unknown>(
  cfg: AppConfig,
  method: string,
  params: Record<string, unknown> = {},
  opts: { timeoutMs?: number; autoStart?: boolean; waitMs?: number } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  try {
    return await rawRequest<T>(cfg.socketPath, method, params, timeoutMs);
  } catch (err: any) {
    if (opts.autoStart === false) throw err;
    if (err?.code !== 'ENOENT' && err?.code !== 'ECONNREFUSED') throw err;
    const ok = await ensureDaemon(cfg, opts.waitMs ?? cfg.daemonStartWaitMs);
    if (!ok) throw makeClientError('DAEMON_UNAVAILABLE', 'failed to start smarter-memory daemon');
    return await rawRequest<T>(cfg.socketPath, method, params, timeoutMs);
  }
}
