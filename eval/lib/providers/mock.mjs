import { parseToolArguments, clipText } from './util.mjs';

/**
 * Deterministic scripted provider used by `eval/cli.mjs smoke`, tests and dry runs.
 * Script entries: { text?, tool_calls?: [{ id?, name, arguments?: object|string }], usage?: { input_tokens?, output_tokens? } }
 * `cfg.script` may also be a function (callCount, req) => entry, used by programmatic tests.
 */
export class MockProvider {
  constructor(cfg) {
    this.type = 'mock';
    this.model = cfg.model || 'mock-1';
    this.script = Array.isArray(cfg.script) ? [...cfg.script] : cfg.script || null;
    this.calls = 0;
  }

  async chat(req) {
    this.calls++;
    let entry;
    if (typeof this.script === 'function') entry = await this.script(this.calls, req);
    else if (Array.isArray(this.script)) entry = this.script.shift();
    if (!entry) {
      throw new Error(
        'MockProvider script is exhausted — add more entries to provider.script (mock provider is only for smoke/tests; use type=openai|anthropic|codex for real runs)',
      );
    }
    if (entry instanceof Error) throw entry;
    const toolCalls = (entry.tool_calls || entry.toolCalls || []).map((tc, i) => ({
      id: tc.id || `mock_call_${this.calls}_${i + 1}`,
      name: tc.name,
      arguments: parseToolArguments(tc.arguments),
    }));
    const text = entry.text ?? entry.content ?? '';
    const usage = {
      input_tokens: entry.usage?.input_tokens ?? 50,
      output_tokens: entry.usage?.output_tokens ?? 20,
    };
    return {
      text: typeof text === 'string' ? clipText(text, 200000) : '',
      toolCalls,
      usage,
      raw: entry,
    };
  }
}