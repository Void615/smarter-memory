import type { Provider } from '../types';
import { extractJsonFromText } from './codex-runner';
import { LLMRequest, LLMResult, LLMRunner, LLMUsage } from './runner';

export type ApiProvider = Extract<Provider, { kind: 'api' }>;

export interface ApiRunnerOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 180_000;

function safeUrlLabel(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return 'invalid-url';
  }
}

function schemaName(purpose: string): string {
  const cleaned = String(purpose || 'response')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'response';
}

function tokenCount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  return null;
}

function parseUsage(data: any): LLMUsage {
  const u = data && typeof data.usage === 'object' && data.usage !== null ? data.usage : null;
  if (!u) return { input_tokens: null, output_tokens: null };
  const cache = tokenCount(u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens);
  const thinking = tokenCount(u.completion_tokens_details?.reasoning_tokens ?? u.thinking_tokens);
  return {
    input_tokens: tokenCount(u.prompt_tokens ?? u.input_tokens),
    output_tokens: tokenCount(u.completion_tokens ?? u.output_tokens),
    ...(cache !== null ? { cache_read_tokens: cache } : {}),
    ...(thinking !== null ? { thinking_tokens: thinking } : {}),
  };
}

function extractContent(message: any): string | null {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
    if (text.trim()) return text;
  }
  return null;
}

/**
 * Direct HTTP runner for an OpenAI-compatible `/chat/completions` endpoint.
 * Reads the API key from `provider.keyEnv` at call time; errors never echo credentials.
 */
export class ApiRunner implements LLMRunner {
  name = 'api';

  constructor(
    private provider: ApiProvider,
    private opts: ApiRunnerOptions = {},
  ) {}

  async run(req: LLMRequest): Promise<LLMResult> {
    const started = Date.now();
    const env = this.opts.env ?? process.env;
    const apiKey = env[this.provider.keyEnv] ?? '';
    const redact = (input: string): string => {
      let text = input;
      if (apiKey) text = text.split(apiKey).join('[redacted]');
      return text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]');
    };
    const snippet = (input: string, max = 300): string => redact(input.replace(/\s+/g, ' ').trim()).slice(0, max);

    if (!this.provider.baseUrl || !this.provider.model || !this.provider.keyEnv) {
      throw new Error('api provider is missing baseUrl, model or keyEnv');
    }
    if (!apiKey) {
      throw new Error(`API key is not configured: set environment variable ${this.provider.keyEnv}`);
    }

    const base = this.provider.baseUrl.trim().replace(/\/+$/, '');
    const url = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const body = {
      model: this.provider.model.trim(),
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.prompt },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: schemaName(req.purpose),
          strict: true,
          schema: req.outputSchema,
        },
      },
      stream: false,
    };

    const fetchImpl = this.opts.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      const name = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err?.message ?? String(err);
      throw new Error(`API request failed: ${snippet(String(name), 240)}`);
    }

    const rawText = await res.text();
    if (!res.ok) {
      let detail = '';
      try {
        const parsed = JSON.parse(rawText);
        detail = typeof parsed?.error?.message === 'string' ? parsed.error.message : typeof parsed?.message === 'string' ? parsed.message : rawText;
      } catch {
        detail = rawText;
      }
      const statusText = res.statusText ? ` ${res.statusText}` : '';
      throw new Error(`API request failed (HTTP ${res.status}${statusText}): ${snippet(detail) || 'no response body'}`);
    }

    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`API returned invalid JSON: ${snippet(rawText, 200)}`);
    }

    const content = extractContent(data?.choices?.[0]?.message);
    if (content === null || !content.trim()) {
      throw new Error(`API response has no message content: ${snippet(rawText, 200)}`);
    }
    const raw = content.trim();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      try {
        json = extractJsonFromText(raw);
      } catch {
        throw new Error(`API response content is not valid JSON: ${snippet(raw, 200)}`);
      }
    }

    const model = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : this.provider.model;
    return {
      json,
      raw,
      usage: parseUsage(data),
      model,
      duration_ms: Math.max(0, Date.now() - started),
      channel: 'api',
    };
  }
}

export { safeUrlLabel };
