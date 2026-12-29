import { resolveCodexProvider } from '../codex-config';
import { AppConfig, getConfig } from '../config';
import { execCliSync, resolveCodexBin } from '../platform';
import { loadSettings } from '../settings';
import { Provider } from '../types';
import { AgyRunner, isAgyRunnable } from './agy-runner';
import { ApiRunner, safeUrlLabel } from './api-runner';
import { ClaudeRunner, isClaudeRunnable } from './claude-runner';
import { CodexRunner } from './codex-runner';
import { MockRunner } from './mock-runner';
import { isUsageUnknown, LLMRunner } from './runner';

export interface ProviderCheckResult {
  ok: boolean;
  detail: string;
}

export interface ProviderSelection {
  source: 'mock' | 'settings' | 'legacy';
  provider?: Provider;
  mode: string;
}

function isCodexRunnable(codexBin: string): boolean {
  try {
    return execCliSync(resolveCodexBin(codexBin), ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

export function modeForProvider(p: Provider): string {
  return p.kind === 'antigravity' ? 'agy' : p.kind;
}

/**
 * Effective generation/Dreaming provider selection for formal tasks:
 *  - explicit test/offline mock (`SMARTER_MEMORY_LLM=mock` or `cfg.llmMode === 'mock'`) wins;
 *  - otherwise user-level `<home>/config.yaml` provider, re-read on every call;
 *  - legacy `SMARTER_MEMORY_LLM` / cfg.llmMode only when no user settings file exists.
 * Invalid settings throw instead of falling back to another channel.
 */
export function selectProvider(cfg: AppConfig): ProviderSelection {
  const envMode = (process.env.SMARTER_MEMORY_LLM ?? '').trim().toLowerCase();
  if (cfg.llmMode === 'mock' || envMode === 'mock') {
    return { source: 'mock', mode: 'mock' };
  }
  const settings = loadSettings(cfg.home);
  if (settings) {
    return { source: 'settings', provider: settings.provider, mode: modeForProvider(settings.provider) };
  }
  return { source: 'legacy', mode: cfg.llmMode };
}

export function createRunner(cfg: AppConfig): LLMRunner {
  if (cfg.llmMode === 'mock') return new MockRunner();
  if (cfg.llmMode === 'agy') return new AgyRunner(cfg);
  if (cfg.llmMode === 'claude') return new ClaudeRunner(cfg);
  if (cfg.llmMode === 'auto') {
    if (isCodexRunnable(cfg.codexBin)) return new CodexRunner(cfg);
    if (isAgyRunnable(cfg.agyBin)) return new AgyRunner(cfg);
    if (isClaudeRunnable(cfg.claudeBin)) return new ClaudeRunner(cfg);
    return new CodexRunner(cfg);
  }
  return new CodexRunner(cfg);
}

export function runnerFor(p: Provider, cfg: AppConfig = getConfig()): LLMRunner {
  switch (p.kind) {
    case 'codex':
      return new CodexRunner(cfg);
    case 'antigravity':
      return new AgyRunner(cfg);
    case 'claude':
      return new ClaudeRunner(cfg);
    case 'api':
      return new ApiRunner(p, { timeoutMs: cfg.apiTimeoutMs });
    default: {
      const kind = (p as { kind?: unknown })?.kind;
      throw new Error(`Unsupported provider kind: ${String(kind)}`);
    }
  }
}

/** Resolve the runner for one formal task; callers invoke this per task so config updates take effect. */
export function resolveRunner(cfg: AppConfig): LLMRunner {
  const selection = selectProvider(cfg);
  if (selection.source === 'mock') return new MockRunner();
  if (selection.source === 'settings' && selection.provider) return runnerFor(selection.provider, cfg);
  return createRunner(cfg);
}

function checkLocalProvider(p: Provider, cfg: AppConfig): ProviderCheckResult {
  if (p.kind === 'api') {
    if (typeof p.baseUrl !== 'string' || !p.baseUrl.trim()) {
      return { ok: false, detail: 'api provider: baseUrl must be a non-empty URL' };
    }
    let url: URL;
    try {
      url = new URL(p.baseUrl);
    } catch {
      return { ok: false, detail: 'api provider: baseUrl must be a valid URL' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, detail: 'api provider: baseUrl must use http or https' };
    }
    if (typeof p.model !== 'string' || !p.model.trim()) {
      return { ok: false, detail: 'api provider: model must be a non-empty string' };
    }
    if (typeof p.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(p.keyEnv)) {
      return { ok: false, detail: 'api provider: keyEnv must be an environment variable name' };
    }
    if (!process.env[p.keyEnv]) {
      return {
        ok: false,
        detail: `api provider ${safeUrlLabel(p.baseUrl)} model=${p.model} requires environment variable ${p.keyEnv} (not set)`,
      };
    }
    return {
      ok: true,
      detail: `api provider ${safeUrlLabel(p.baseUrl)} model=${p.model} keyEnv=${p.keyEnv} (local configuration only; no request sent)`,
    };
  }
  if (p.kind === 'codex') {
    if (!isCodexRunnable(cfg.codexBin)) {
      return { ok: false, detail: `codex CLI not runnable (${cfg.codexBin})` };
    }
    const info = resolveCodexProvider(cfg.codexHome, process.env);
    if (!info.ready) {
      return {
        ok: false,
        detail: `codex CLI ${cfg.codexBin} found but local provider "${info.providerId}" is not ready`,
      };
    }
    return {
      ok: true,
      detail: `codex CLI ${cfg.codexBin} · provider=${info.providerId}${info.model ? ` model=${info.model}` : ''} (local configuration only; no model call)`,
    };
  }
  if (p.kind === 'antigravity') {
    if (!isAgyRunnable(cfg.agyBin)) {
      return { ok: false, detail: `agy CLI not runnable (${cfg.agyBin})` };
    }
    return {
      ok: true,
      detail: `agy CLI ${cfg.agyBin}${process.env.SMARTER_MEMORY_AGY_MODEL ? ` model=${process.env.SMARTER_MEMORY_AGY_MODEL}` : ''} (local configuration only; no model call)`,
    };
  }
  if (p.kind === 'claude') {
    if (!isClaudeRunnable(cfg.claudeBin)) {
      return { ok: false, detail: `claude CLI not runnable (${cfg.claudeBin})` };
    }
    return {
      ok: true,
      detail: `claude CLI ${cfg.claudeBin}${process.env.SMARTER_MEMORY_CLAUDE_MODEL ? ` model=${process.env.SMARTER_MEMORY_CLAUDE_MODEL}` : ''} (local configuration only; no model call)`,
    };
  }
  return { ok: false, detail: `Unsupported provider kind: ${String((p as { kind?: unknown })?.kind)}` };
}

function redactProviderError(err: unknown, p: Provider): string {
  let text = String((err as { message?: unknown })?.message ?? err);
  if (p.kind === 'api') {
    const key = process.env[p.keyEnv] ?? '';
    if (key) text = text.split(key).join('[redacted]');
  }
  text = text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]');
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

const PROBE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
};

/** Local configuration check only: never calls the model and never echoes secrets. */
export async function checkProvider(p: Provider, cfg: AppConfig = getConfig()): Promise<ProviderCheckResult> {
  return checkLocalProvider(p, cfg);
}

/** Explicit user-triggered model call used to distinguish local config pass from a real round-trip. */
export async function probeProvider(p: Provider, cfg: AppConfig = getConfig()): Promise<ProviderCheckResult> {
  const local = checkLocalProvider(p, cfg);
  if (!local.ok) return local;
  const started = Date.now();
  try {
    const runner = runnerFor(p, cfg);
    const res = await runner.run({
      purpose: 'probe',
      system: 'Connectivity probe. Reply only with JSON matching the schema.',
      prompt: 'Return {"ok": true}.',
      outputSchema: PROBE_OUTPUT_SCHEMA,
    });
    if (res.json === undefined || res.json === null) {
      return { ok: false, detail: 'model call returned no structured output' };
    }
    const tokens = isUsageUnknown(res.usage) ? 'unknown' : `${res.usage.input_tokens}/${res.usage.output_tokens}`;
    const model = p.kind === 'api' ? p.model : res.model;
    const served =
      p.kind === 'api' && res.model && res.model !== p.model ? ` served_model=${res.model}` : '';
    return {
      ok: true,
      detail: `model call succeeded in ${Date.now() - started}ms (channel=${res.channel}${model ? ` model=${model}` : ''}${served} tokens_in/out=${tokens})`,
    };
  } catch (err) {
    return { ok: false, detail: `model call failed: ${redactProviderError(err, p)}` };
  }
}

export * from './runner';
export * from './prompts';
export { MockRunner } from './mock-runner';
export { CodexRunner, buildCodexArgs, parseCodexJsonl, extractJsonFromText, detectCodexCaps } from './codex-runner';
export { AgyRunner, buildAgyArgs, parseAgyJson, INTERNAL_PROMPT_MARKER } from './agy-runner';
export { ClaudeRunner, buildClaudeArgs, parseClaudeJson, isClaudeRunnable } from './claude-runner';
export { ApiRunner, safeUrlLabel } from './api-runner';
