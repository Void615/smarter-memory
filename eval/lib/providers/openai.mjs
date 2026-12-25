import { parseToolArguments } from './util.mjs';

/**
 * OpenAI-compatible Chat Completions provider (OpenAI, DeepSeek, Qwen/DashScope,
 * OpenRouter, vLLM, Ollama's /v1 endpoint, …). Zero dependencies: uses global fetch.
 */
export class OpenAIProvider {
  constructor(cfg) {
    this.type = 'openai';
    this.model = cfg.model;
    if (!this.model) throw new Error('provider.model is required for type=openai');
    this.baseUrl = String(cfg.base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.apiKey = cfg.api_key || (cfg.api_key_env ? process.env[cfg.api_key_env] : '') || process.env.OPENAI_API_KEY || '';
    if (!this.apiKey) {
      throw new Error(
        `Missing API key for provider.type=openai: set ${cfg.api_key_env || 'OPENAI_API_KEY'} (or provider.api_key) in the environment`,
      );
    }
    this.temperature = cfg.temperature ?? 0;
    this.maxTokens = cfg.max_tokens ?? 4096;
    this.timeoutMs = cfg.timeout_ms ?? 120000;
    this.extraHeaders = cfg.extra_headers || {};
  }

  static toMessages(messages) {
    return messages.map((m) => {
      if (m.role === 'system') return { role: 'system', content: m.content };
      if (m.role === 'user') return { role: 'user', content: m.content };
      if (m.role === 'tool') {
        return { role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content ?? '') };
      }
      // assistant
      const out = { role: 'assistant', content: m.content || null };
      if (m.tool_calls?.length) {
        out.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
        }));
      }
      return out;
    });
  }

  async chat(req) {
    const body = {
      model: req.model || this.model,
      messages: OpenAIProvider.toMessages(req.messages),
      temperature: this.temperature,
      max_tokens: this.maxTokens,
      stream: false,
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters || { type: 'object', properties: {} } },
      }));
      body.tool_choice = 'auto';
    }
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...this.extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`OpenAI-compatible API error ${res.status}: ${rawText.slice(0, 600)}`);
    }
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      throw new Error(`OpenAI-compatible API returned non-JSON: ${rawText.slice(0, 300)}`);
    }
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error(`OpenAI-compatible API response has no choices[0].message: ${rawText.slice(0, 300)}`);
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls
          .filter((tc) => tc && tc.function && tc.function.name)
          .map((tc, i) => ({
            id: tc.id || `call_${i + 1}`,
            name: tc.function.name,
            arguments: parseToolArguments(tc.function.arguments),
          }))
      : [];
    return {
      text: typeof msg.content === 'string' ? msg.content : '',
      toolCalls,
      usage: {
        input_tokens: data.usage?.prompt_tokens ?? 0,
        output_tokens: data.usage?.completion_tokens ?? 0,
      },
      raw: data,
    };
  }
}