import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AppConfig } from '../config';
import { execCliSync, killProcessTree, spawnCli } from '../platform';
import { randomId } from '../util';
import { extractJsonFromText } from './codex-runner';
import { LLMRequest, LLMResult, LLMRunner } from './runner';

export const INTERNAL_PROMPT_MARKER = '[SMARTER_MEMORY_INTERNAL]';

export function resolveAgyEffort(purpose: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.SMARTER_MEMORY_AGY_EFFORT?.trim().toLowerCase();
  if (override !== undefined && override !== '') {
    if (override === 'default' || override === 'off') return undefined;
    return override;
  }
  if (purpose === 'deposit_extract' || purpose === 'deposit_reconcile') return 'low';
  if (purpose === 'dream_l3') return 'medium';
  return 'low';
}

export function buildAgyArgs(opts: {
  schemaPath: string;
  prompt: string;
  timeoutMs: number;
  model?: string;
  effort?: string;
}): string[] {
  const timeoutSec = Math.max(10, Math.ceil(opts.timeoutMs / 1000));
  const args = [
    '--output-format',
    'json',
    '--json-schema',
    opts.schemaPath,
    '--sandbox',
    '--disable-slash-commands',
    '--print-timeout',
    `${timeoutSec}s`,
  ];
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  // `-p` takes the prompt as its argument value in agy CLI.
  args.push('-p', opts.prompt);
  return args;
}

export function parseAgyJson(stdout: string): {
  json: unknown;
  raw: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens?: number;
    thinking_tokens?: number;
  };
} {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('agy returned empty stdout');

  let envelope: any = null;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    const lines = trimmed
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        envelope = JSON.parse(lines[i]);
        break;
      } catch {
        /* keep scanning backwards */
      }
    }
  }
  if (!envelope || typeof envelope !== 'object') {
    throw new Error(`Could not parse agy JSON envelope: ${trimmed.slice(0, 160)}`);
  }

  if (envelope.status && envelope.status !== 'SUCCESS' && envelope.structured_output === undefined) {
    throw new Error(`agy failed with status=${String(envelope.status)}: ${String(envelope.error ?? envelope.response ?? '').slice(0, 240)}`);
  }

  const cacheRead = Number(envelope.usage?.cache_read_tokens ?? envelope.usage?.cached_input_tokens ?? NaN);
  const thinking = Number(envelope.usage?.thinking_tokens ?? NaN);
  const usage = {
    input_tokens: Number(envelope.usage?.input_tokens ?? envelope.usage?.input ?? 0),
    output_tokens: Number(envelope.usage?.output_tokens ?? envelope.usage?.output ?? 0),
    ...(Number.isFinite(cacheRead) && cacheRead >= 0 ? { cache_read_tokens: cacheRead } : {}),
    ...(Number.isFinite(thinking) && thinking >= 0 ? { thinking_tokens: thinking } : {}),
  };

  if (envelope.structured_output !== undefined && envelope.structured_output !== null) {
    const json = envelope.structured_output;
    const raw = typeof json === 'string' ? json : JSON.stringify(json);
    return { json, raw, usage };
  }

  const responseText = typeof envelope.response === 'string' ? envelope.response : '';
  if (!responseText.trim()) throw new Error('agy returned no structured_output or response text');
  return {
    json: extractJsonFromText(responseText),
    raw: responseText,
    usage,
  };
}

export function isAgyRunnable(agyBin: string): boolean {
  try {
    return execCliSync(agyBin, ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

/**
 * LLM runner backed by the local Antigravity CLI (`agy -p --output-format json --json-schema ...`).
 * Sends SMARTER_MEMORY_INTERNAL=1 in env and prefixes the prompt with INTERNAL_PROMPT_MARKER
 * so Stop hooks and session discovery ignore internal generation calls.
 */
export class AgyRunner implements LLMRunner {
  name = 'agy';

  constructor(private cfg: AppConfig) {}

  async run(req: LLMRequest): Promise<LLMResult> {
    const started = Date.now();
    const timeoutMs = this.cfg.agyTimeoutMs || 180_000;
    const schemaPath = path.join(os.tmpdir(), `sm-agy-schema-${randomId('s', 4)}.json`);
    fs.writeFileSync(schemaPath, JSON.stringify(req.outputSchema));
    const prompt = `${INTERNAL_PROMPT_MARKER}\n[SYSTEM INSTRUCTIONS]\n${req.system}\n\n[TASK]\n${req.prompt}`;
    const args = buildAgyArgs({
      schemaPath,
      prompt,
      timeoutMs,
      model: process.env.SMARTER_MEMORY_AGY_MODEL || undefined,
      effort: resolveAgyEffort(req.purpose),
    });

    try {
      const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawnCli(this.cfg.agyBin, args, {
            env: {
              ...process.env,
              SMARTER_MEMORY_INTERNAL: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            killProcessTree(child);
            reject(new Error(`agy -p timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          child.stdout!.on('data', (d) => (out += d.toString('utf8')));
          child.stderr!.on('data', (d) => (err += d.toString('utf8')));
          child.on('error', (e: NodeJS.ErrnoException) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (e.code === 'ENOENT') {
              reject(
                new Error(
                  `agy binary not found (${this.cfg.agyBin}). Install Antigravity CLI or set SMARTER_MEMORY_LLM=codex|mock.`,
                ),
              );
            } else reject(e);
          });
          child.on('close', (c) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code: c, stdout: out, stderr: err });
          });
        },
      );
      if (code !== 0) {
        throw new Error(`agy -p exited with code ${code}: ${stderr.trim().slice(0, 300) || stdout.trim().slice(0, 300)}`);
      }
      const parsed = parseAgyJson(stdout);
      return {
        json: parsed.json,
        raw: parsed.raw,
        usage: parsed.usage,
        model: process.env.SMARTER_MEMORY_AGY_MODEL || 'agy',
        duration_ms: Date.now() - started,
        channel: 'agy',
      };
    } finally {
      try {
        fs.unlinkSync(schemaPath);
      } catch {
        /* ignore */
      }
    }
  }
}
