/**
 * Anthropic Messages API provider (tool use). Zero dependencies: uses global fetch.
 */
export class AnthropicProvider {
  constructor(cfg) {
    this.type = 'anthropic';
    this.model = cfg.model;
    if (!this.model) throw new Error('provider.model is required for type=anthropic (e.g. claude-sonnet-4-5)');
    this.baseUrl = String(cfg.base_url || 'https://api.anthropic.com').replace(/\/+$/, '');
    this.apiKey = cfg.api_key || (cfg.api_key_env ? process.env[cfg.api_key_env] : '') || process.env.ANTHROPIC_API_KEY || '';
    if (!this.apiKey) {
      throw new Error(
        `Missing API key for provider.type=anthropic: set ${cfg.api_key_env || 'ANTHROPIC_API_KEY'} (or provider.api_key) in the environment`,
      );
    }
    this.version = cfg.anthropic_version || '2023-06-01';
    this.temperature = cfg.temperature ?? 0;
    this.maxTokens = cfg.max_tokens ?? 4096;
    this.timeoutMs = cfg.timeout_ms ?? 120000;
    this.extraHeaders = cfg.extra_headers || {};
  }

  static toRequest(messages) {
    const systemParts = [];
    const out = [];
    const push = (role, blocks) => {
      if (!blocks.length) return;
      const last = out[out.length - 1];
      if (last && last.role === role) last.content.push(...blocks);
      else out.push({ role, content: blocks });
    };
    for (const m of messages) {
      if (m.role === 'system') {
        if (m.content) systemParts.push(m.content);
      } else if (m.role === 'user') {
        push('user', [{ type: 'text', text: String(m.content ?? '') }]);
      } else if (m.role === 'assistant') {
        const blocks = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.tool_calls || []) {
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments || {} });
        }
        push('assistant', blocks);
      } else if (m.role === 'tool') {
        push('user', [
          {
            type: 'tool_result',
            tool_use_id: m.tool_call_id,
            content: String(m.content ?? ''),
          },
        ]);
      }
    }
    // Messages API expects the first message to be from user.
    if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });
    return { system: systemParts.join('\n\n'), messages: out };
  }

  async chat(req) {
    const { system, messages } = AnthropicProvider.toRequest(req.messages);
    const body = {
      model: req.model || this.model,
      max_tokens: this.maxTokens,
      temperature: this.temperature,
      messages,
    };
    if (system) body.system = system;
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters || { type: 'object', properties: {} },
      }));
    }
    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': this.version,
        ...this.extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const rawText = await res.text();
    if (!res.ok) throw new Error(`Anthropic API error ${res.status}: ${rawText.slice(0, 600)}`);
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`Anthropic API returned non-JSON: ${rawText.slice(0, 300)}`);
    }
    const blocks = Array.isArray(data.content) ? data.content : [];
    const textParts = [];
    const toolCalls = [];
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string') textParts.push(b.text);
      else if (b.type === 'tool_use') {
        toolCalls.push({ id: b.id, name: b.name, arguments: b.input && typeof b.input === 'object' ? b.input : {} });
      }
    }
    return {
      text: textParts.join(''),
      toolCalls,
      usage: {
        input_tokens: data.usage?.input_tokens ?? 0,
        output_tokens: data.usage?.output_tokens ?? 0,
      },
      raw: data,
    };
  }
}