#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getAdapter, type HarnessId } from '../adapters';
import { antigravityPluginDir } from '../adapters/antigravity';
import { claudePluginDir } from '../adapters/claude';
import { resolveActivation } from '../activation';
import { getConfig } from '../config';
import { rawRequest, spawnDaemon } from '../daemon/client';
import { sourceKeyFor } from '../discovery';
import { loadSettings } from '../settings';
import { HookPayload } from '../types';
import { atomicWriteFileSync, canonicalPath, isPathWithin, safeJsonParse } from '../util';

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

function parseHookArgv(argv: string[]): { eventArg: string; harnessArg?: HarnessId } {
  let eventArg = '';
  let harnessArg: HarnessId | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--harness' && argv[i + 1]) {
      const v = argv[++i].toLowerCase();
      if (v === 'codex' || v === 'antigravity' || v === 'claude') harnessArg = v;
      continue;
    }
    if (a.startsWith('--harness=')) {
      const v = a.slice('--harness='.length).toLowerCase();
      if (v === 'codex' || v === 'antigravity' || v === 'claude') harnessArg = v;
      continue;
    }
    if (!a.startsWith('--') && !eventArg) {
      eventArg = a;
    }
  }
  return { eventArg, harnessArg };
}

function detectHarness(harnessArg: HarnessId | undefined, input: Record<string, unknown>): HarnessId {
  if (harnessArg) return harnessArg;
  if (input.conversationId !== undefined || input.workspacePaths !== undefined) return 'antigravity';
  return 'codex';
}

function emitOutput(output: string): void {
  if (!output) return;
  try {
    fs.writeSync(1, output + '\n');
  } catch {
    /* ignore broken stdout */
  }
}

/**
 * Decide whether this source may trigger a daemon before any spool file or daemon is created.
 * No user settings file keeps the legacy hook behavior; invalid settings fail closed (silent).
 */
function isSourceAllowed(cfg: ReturnType<typeof getConfig>, sourceKey: string | undefined): boolean {
  let settings;
  try {
    settings = loadSettings(cfg.home);
  } catch {
    return false;
  }
  if (!settings) return true;
  if (!sourceKey) return false;
  return resolveActivation(settings, sourceKey) !== 'off';
}

function spoolHookEvent(cfg: ReturnType<typeof getConfig>, payload: HookPayload): void {
  try {
    const file = path.join(cfg.spoolDir, `${Date.now()}-${process.pid}.json`);
    atomicWriteFileSync(file, JSON.stringify(payload));
  } catch {
    /* fail-open */
  }
}

/**
 * SessionStart-only hook bridge supporting both Codex and Antigravity (zero injection).
 * - Codex SessionStart: silent (no stdout).
 * - Antigravity SessionStart (and legacy Stop): always emits `{}` so strict protojson parsing succeeds even when skipped/disabled.
 */
async function main(): Promise<void> {
  const { eventArg: rawEventArg, harnessArg } = parseHookArgv(process.argv.slice(2));
  const eventArg = String(rawEventArg || process.env.SMARTER_MEMORY_EVENT || '');
  const raw = readStdin();
  const input = safeJsonParse<Record<string, unknown>>(raw) ?? {};
  const harness = detectHarness(harnessArg, input);
  const adapter = getAdapter(harness);
  const parsed = adapter.parseHookInput(eventArg, input);
  if (!parsed) return;

  const output = adapter.formatHookOutput(parsed.event);

  if (process.env.SMARTER_MEMORY_INTERNAL === '1') {
    emitOutput(output);
    return;
  }

  const cfg = getConfig({ cwd: parsed.payload.cwd });
  const inPluginOrHome =
    isPathWithin(cfg.projectRoot, antigravityPluginDir(cfg.geminiHome)) ||
    isPathWithin(cfg.projectRoot, claudePluginDir(cfg.claudeHome)) ||
    isPathWithin(cfg.projectRoot, cfg.home);
  const workspace = canonicalPath(parsed.payload.cwd || process.cwd());
  const sourceKey = sourceKeyFor(harness, workspace);
  parsed.payload.harness = harness;
  parsed.payload.sourceKey = sourceKey;
  if (
    fs.existsSync(cfg.disableFlagPath) ||
    parsed.skipEnqueue ||
    inPluginOrHome ||
    !isSourceAllowed(cfg, sourceKey)
  ) {
    emitOutput(output);
    return;
  }

  try {
    await rawRequest<HookRpcResult>(
      cfg.socketPath,
      'hook',
      parsed.payload as unknown as Record<string, unknown>,
      cfg.hookBudgetStopMs,
    );
  } catch (err: any) {
    // Daemon unreachable: fail-open. Spool the SessionStart event and lazily start the daemon.
    if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED' || err?.code === 'TIMEOUT') {
      spoolHookEvent(cfg, parsed.payload);
      spawnDaemon(cfg);
    }
  } finally {
    emitOutput(output);
  }
}

main()
  .catch(() => {
    /* fail-open: hooks must never break the host session */
  })
  .finally(() => process.exit(0));
