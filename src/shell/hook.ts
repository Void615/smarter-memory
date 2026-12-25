#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../config';
import { rawRequest, spawnDaemon } from '../daemon/client';
import { HookEvent, HookPayload } from '../types';
import { atomicWriteFileSync, nowMs, safeJsonParse } from '../util';

interface HookRpcResult {
  hit: boolean;
  additionalContext?: string;
  note?: string;
}

function readStdin(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function normalizeEvent(raw: string): HookEvent | null {
  const s = raw.replace(/[_\-.\s]/g, '').toLowerCase();
  if (s === 'sessionstart' || s === 'session-start') return 'SessionStart';
  if (s === 'userpromptsubmit' || s === 'user-prompt-submit') return 'UserPromptSubmit';
  if (s === 'pretooluse' || s === 'pre-tool-use') return 'PreToolUse';
  if (s === 'posttooluse' || s === 'post-tool-use') return 'PostToolUse';
  if (s === 'stop') return 'Stop';
  return null;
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

async function main(): Promise<void> {
  // Recursion guard: child processes spawned by LLMRunner (codex exec) never re-enter hooks.
  if (process.env.SMARTER_MEMORY_INTERNAL === '1') return;

  const eventArg = String(process.argv[2] || process.env.SMARTER_MEMORY_EVENT || '');
  const raw = readStdin();
  const input = safeJsonParse<Record<string, unknown>>(raw) ?? {};
  const event = normalizeEvent(
    eventArg || String(input.hook_event_name ?? input.hookEventName ?? input.event ?? ''),
  );
  if (!event) return;

  const cfg = getConfig();
  if (fs.existsSync(cfg.disableFlagPath)) return;

  const payload: HookPayload = {
    event,
    session_id: asString(input.session_id ?? input.sessionId),
    cwd: asString(input.cwd) || process.cwd(),
    transcript_path: asString(input.transcript_path ?? input.transcriptPath),
    prompt:
      typeof input.prompt === 'string'
        ? input.prompt
        : typeof input.user_prompt === 'string'
          ? input.user_prompt
          : undefined,
    tool_name: asString(input.tool_name ?? input.toolName),
    tool_input: input.tool_input ?? input.toolInput ?? input.input,
    tool_response: input.tool_response ?? input.toolResponse ?? input.output,
    received_at: nowMs(),
  };

  const budget = cfg.hookBudgetsMs[event] ?? 20;
  try {
    const res = await rawRequest<HookRpcResult>(cfg.socketPath, 'hook', payload as unknown as Record<string, unknown>, budget);
    if (event === 'Stop') return;
    if (res && res.additionalContext) {
      const out = JSON.stringify({
        hookSpecificOutput: { hookEventName: event, additionalContext: res.additionalContext },
      });
      try {
        fs.writeSync(1, out);
      } catch {
        /* ignore */
      }
    }
  } catch (err: any) {
    // Daemon unreachable: fail-open. Try to lazily start it; spool Stop so no deposit is lost.
    if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED' || err?.code === 'TIMEOUT') {
      spawnDaemon(cfg);
      if (event === 'Stop') spoolStop(cfg, payload);
    }
  }
}

main()
  .catch(() => {
    /* fail-open: hooks must never break the Codex session */
  })
  .finally(() => process.exit(0));