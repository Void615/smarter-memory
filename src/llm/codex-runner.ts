import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AppConfig } from '../config';
import { execCliSync, killProcessTree, resolveCodexBin, spawnCli } from '../platform';
import { randomId } from '../util';
import { LLMRequest, LLMResult, LLMRunner } from './runner';

export interface CodexCaps {
  noReadMemories: boolean;
  skipGitRepoCheck: boolean;
}

const capsCache = new Map<string, CodexCaps>();

export function detectCodexCaps(codexBin: string): CodexCaps {
  const resolved = resolveCodexBin(codexBin);
  const cached = capsCache.get(resolved);
  if (cached) return cached;
  let help = '';
  try {
    const res = execCliSync(resolved, ['exec', '--help'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    help = res.status === 0 ? res.stdout ?? '' : '';
  } catch {
    help = '';
  }
  const caps: CodexCaps = {
    noReadMemories: /--no-read-memories\b/.test(help),
    skipGitRepoCheck: /--skip-git-repo-check\b/.test(help),
  };
  capsCache.set(resolved, caps);
  return caps;
}

/**
 * Build the isolated `codex exec` argv.
 * Non-negotiable for recursion safety: --ephemeral, --disable hooks, read-only sandbox,
 * structured output schema, JSONL events, and native memory reads disabled.
 * The prompt is delivered via stdin (`-`) to avoid Windows command-line length limits.
 */
export function resolveCodexEffort(purpose: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.SMARTER_MEMORY_CODEX_EFFORT?.trim().toLowerCase();
  if (override !== undefined && override !== '') {
    if (override === 'default' || override === 'off') return undefined;
    return override;
  }
  if (purpose === 'deposit_extract' || purpose === 'deposit_reconcile') return 'low';
  if (purpose === 'dream_l3') return 'medium';
  return undefined;
}

export function buildCodexArgs(opts: {
  schemaPath: string;
  caps: CodexCaps;
  model?: string;
  effort?: string;
}): string[] {
  const args = [
    'exec',
    '--ephemeral',
    '--disable',
    'hooks',
    '--sandbox',
    'read-only',
    '--output-schema',
    opts.schemaPath,
    '--json',
  ];
  if (opts.caps.noReadMemories) args.push('--no-read-memories');
  else args.push('-c', 'features.memories=false');
  if (opts.caps.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (opts.model) args.push('-m', opts.model);
  if (opts.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(opts.effort)}`);
  args.push('-');
  return args;
}

export interface ParsedCodexOutput {
  text: string;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens?: number };
  eventCount: number;
}

/** Parse `codex exec --json` JSONL events into final agent text + token usage. */
export function parseCodexJsonl(stdout: string): ParsedCodexOutput {
  const texts: string[] = [];
  let input = 0;
  let output = 0;
  let cacheRead: number | undefined;
  let eventCount = 0;
  let sawJsonEvent = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    sawJsonEvent = true;
    eventCount++;
    if (ev.type === 'item.completed' && ev.item) {
      if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') texts.push(ev.item.text);
      else if (ev.item.type === 'message' && typeof ev.item.text === 'string') texts.push(ev.item.text);
    }
    if (ev.type === 'turn.completed' && ev.usage) {
      input = Number(ev.usage.input_tokens ?? ev.usage.input ?? 0);
      output = Number(ev.usage.output_tokens ?? ev.usage.output ?? 0);
      const cr = Number(ev.usage.cached_input_tokens ?? ev.usage.cache_read_tokens ?? NaN);
      if (Number.isFinite(cr) && cr >= 0) cacheRead = cr;
    }
  }
  if (!sawJsonEvent) {
    return { text: stdout.trim(), usage: { input_tokens: 0, output_tokens: 0 }, eventCount: 0 };
  }
  return {
    text: texts.join('\n').trim(),
    usage: {
      input_tokens: input,
      output_tokens: output,
      ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
    },
    eventCount,
  };
}

export function extractJsonFromText(text: string): unknown {
  let t = text.trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(t);
  } catch {
    /* try substring */
  }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(t.slice(start, end + 1));
  }
  throw new Error(`Could not extract JSON from LLM output: ${t.slice(0, 120)}`);
}

/**
 * Real runner backed by the local `codex exec` channel (reuses the user's Codex login).
 * Child processes carry SMARTER_MEMORY_INTERNAL=1 so hooks / MCP bridges stay silent and
 * can never recurse back into the daemon.
 */
export class CodexRunner implements LLMRunner {
  name = 'codex';

  constructor(private cfg: AppConfig) {}

  async run(req: LLMRequest): Promise<LLMResult> {
    const started = Date.now();
    const schemaPath = path.join(os.tmpdir(), `sm-schema-${randomId('s', 4)}.json`);
    fs.writeFileSync(schemaPath, JSON.stringify(req.outputSchema));
    const codexBin = resolveCodexBin(this.cfg.codexBin);
    const caps = detectCodexCaps(codexBin);
    const prompt = `[SYSTEM INSTRUCTIONS]\n${req.system}\n\n[TASK]\n${req.prompt}`;
    const args = buildCodexArgs({
      schemaPath,
      caps,
      model: process.env.SMARTER_MEMORY_CODEX_MODEL || undefined,
      effort: resolveCodexEffort(req.purpose),
    });

    try {
      const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawnCli(codexBin, args, {
            env: {
              ...process.env,
              // Reuse the same local Codex configuration (provider / gateway / auth) that
              // Smarter Memory is installed against; the child never invents its own provider.
              CODEX_HOME: this.cfg.codexHome,
              SMARTER_MEMORY_INTERNAL: '1',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            killProcessTree(child);
            reject(new Error(`codex exec timed out after ${this.cfg.codexTimeoutMs}ms`));
          }, this.cfg.codexTimeoutMs);
          child.stdout!.on('data', (d) => (out += d.toString('utf8')));
          child.stderr!.on('data', (d) => (err += d.toString('utf8')));
          child.stdin!.on('error', () => {
            /* ignore EPIPE if child fails to spawn or exits early */
          });
          child.stdin!.end(prompt);
          child.on('error', (e: NodeJS.ErrnoException) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (e.code === 'ENOENT') {
              reject(
                new Error(
                  `codex binary not found (${codexBin}). Install Codex CLI or set SMARTER_MEMORY_LLM=mock for offline use.`,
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
        throw new Error(`codex exec exited with code ${code}: ${stderr.trim().slice(0, 300) || stdout.trim().slice(0, 300)}`);
      }
      const parsed = parseCodexJsonl(stdout);
      if (!parsed.text) throw new Error('codex exec returned no agent message');
      const json = extractJsonFromText(parsed.text);
      return {
        json,
        raw: parsed.text,
        usage: parsed.usage,
        model: 'codex',
        duration_ms: Date.now() - started,
        channel: 'codex',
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