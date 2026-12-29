import { AppConfig } from '../config';
import { execCliSync, killProcessTree, spawnCli } from '../platform';
import { extractJsonFromText } from './codex-runner';
import { LLMRequest, LLMResult, LLMRunner } from './runner';

/**
 * Build the isolated `claude -p` argv. The prompt is delivered via stdin to avoid
 * command-line length limits; `--no-session-persistence` keeps generation runs out of
 * `~/.claude/projects`, and `--strict-mcp-config` / `--disable-slash-commands` keep the
 * user's MCP servers and skills out of the extraction context.
 *
 * --bare is deliberately NOT used: it disables OAuth/keychain reads, which most Claude
 * Code installs rely on for auth.
 */
export function buildClaudeArgs(opts: { schemaJson: string; model?: string }): string[] {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--json-schema',
    opts.schemaJson,
    '--no-session-persistence',
    '--strict-mcp-config',
    '--disable-slash-commands',
  ];
  if (opts.model) args.push('--model', opts.model);
  return args;
}

export function parseClaudeJson(stdout: string): {
  json: unknown;
  raw: string;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens?: number };
} {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('claude returned empty stdout');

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
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object') {
          envelope = parsed;
          break;
        }
      } catch {
        /* keep scanning backwards */
      }
    }
  }
  if (!envelope || typeof envelope !== 'object') {
    throw new Error(`Could not parse claude JSON envelope: ${trimmed.slice(0, 160)}`);
  }
  if (envelope.is_error === true) {
    throw new Error(`claude failed: ${String(envelope.result ?? envelope.subtype ?? 'error').slice(0, 240)}`);
  }

  const u = envelope.usage ?? {};
  const cacheRead = Number(u.cache_read_input_tokens ?? u.cache_read_tokens ?? NaN);
  const usage = {
    input_tokens: Number(u.input_tokens ?? 0),
    output_tokens: Number(u.output_tokens ?? 0),
    ...(Number.isFinite(cacheRead) && cacheRead >= 0 ? { cache_read_tokens: cacheRead } : {}),
  };

  if (envelope.structured_output !== undefined && envelope.structured_output !== null) {
    const json = envelope.structured_output;
    const raw = typeof json === 'string' ? json : JSON.stringify(json);
    return { json, raw, usage };
  }

  const resultText = typeof envelope.result === 'string' ? envelope.result : '';
  if (!resultText.trim()) throw new Error('claude returned no structured_output or result text');
  return { json: extractJsonFromText(resultText), raw: resultText, usage };
}

export function isClaudeRunnable(claudeBin: string): boolean {
  try {
    return execCliSync(claudeBin, ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

/** Child env for headless `claude -p`: mark internal and strip nested-session markers. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, SMARTER_MEMORY_INTERNAL: '1' };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SSE_PORT']) {
    delete env[key];
  }
  return env;
}

/** LLM runner backed by the local Claude Code CLI (`claude -p --output-format json --json-schema ...`). */
export class ClaudeRunner implements LLMRunner {
  name = 'claude';

  constructor(private cfg: AppConfig) {}

  async run(req: LLMRequest): Promise<LLMResult> {
    const started = Date.now();
    const timeoutMs = this.cfg.claudeTimeoutMs || 180_000;
    const prompt = `[SYSTEM INSTRUCTIONS]\n${req.system}\n\n[TASK]\n${req.prompt}`;
    const args = buildClaudeArgs({
      schemaJson: JSON.stringify(req.outputSchema),
      model: process.env.SMARTER_MEMORY_CLAUDE_MODEL || undefined,
    });

    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawnCli(this.cfg.claudeBin, args, {
          env: childEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          killProcessTree(child);
          reject(new Error(`claude -p timed out after ${timeoutMs}ms`));
        }, timeoutMs);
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
                `claude binary not found (${this.cfg.claudeBin}). Install Claude Code CLI or set SMARTER_MEMORY_LLM=codex|agy|mock.`,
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
      throw new Error(`claude -p exited with code ${code}: ${stderr.trim().slice(0, 300) || stdout.trim().slice(0, 300)}`);
    }
    const parsed = parseClaudeJson(stdout);
    return {
      json: parsed.json,
      raw: parsed.raw,
      usage: parsed.usage,
      model: process.env.SMARTER_MEMORY_CLAUDE_MODEL || 'claude',
      duration_ms: Date.now() - started,
      channel: 'claude',
    };
  }
}
