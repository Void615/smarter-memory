#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../config';
import { rawRequest, spawnDaemon } from '../daemon/client';
import { HookPayload } from '../types';
import { atomicWriteFileSync, nowMs, safeJsonParse } from '../util';

interface HookRpcResult {
  hit: boolean;
  note?: string;
}

function readStdin(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function normalizeEvent(raw: string): 'Stop' | null {
  const s = raw.replace(/[_\-.\s]/g, '').toLowerCase();
  return s === 'stop' ? 'Stop' : null;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function spoolStop(cfg: ReturnType<typeof getConfig>, payload: HookPayload): void {
  try {
    const file = path.join(cfg.spoolDir, `${Date.now()}-${process.pid}.json`);
    atomicWriteFileSync(file, JSON.stringify(payload));
  } catch {
    /* fail-open */
  }
}

/**
 * 一期只保留 Stop 钩子：会话结束时把 session 入队等待生成（spool → daemon job）。
 * 不再向会话注入任何上下文（无 hookSpecificOutput），默认也不做指令文件侵入。
 */
async function main(): Promise<void> {
  if (process.env.SMARTER_MEMORY_INTERNAL === '1') return;

  const eventArg = String(process.argv[2] || process.env.SMARTER_MEMORY_EVENT || '');
  const raw = readStdin();
  const input = safeJsonParse<Record<string, unknown>>(raw) ?? {};
  const event = normalizeEvent(
    eventArg || String(input.hook_event_name ?? input.hookEventName ?? input.event ?? ''),
  );
  if (!event) return; // only Stop is handled; anything else is ignored silently

  const payload: HookPayload = {
    event,
    session_id: asString(input.session_id ?? input.sessionId),
    cwd: asString(input.cwd) || process.cwd(),
    transcript_path: asString(input.transcript_path ?? input.transcriptPath),
    received_at: nowMs(),
  };
  const cfg = getConfig({ cwd: payload.cwd });
  if (fs.existsSync(cfg.disableFlagPath)) return;

  try {
    await rawRequest<HookRpcResult>(cfg.socketPath, 'hook', payload as unknown as Record<string, unknown>, cfg.hookBudgetStopMs);
  } catch (err: any) {
    // Daemon unreachable: fail-open. Spool the Stop event and lazily start the daemon.
    if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED' || err?.code === 'TIMEOUT') {
      spoolStop(cfg, payload);
      spawnDaemon(cfg);
    }
  }
}

main()
  .catch(() => {
    /* fail-open: hooks must never break the Codex session */
  })
  .finally(() => process.exit(0));
