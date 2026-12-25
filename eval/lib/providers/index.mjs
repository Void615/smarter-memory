import { OpenAIProvider } from './openai.mjs';
import { AnthropicProvider } from './anthropic.mjs';
import { MockProvider } from './mock.mjs';

/**
 * Build a chat provider from config.
 * type=codex is a CLI agent backend (see agents/codex.mjs), not a chat provider.
 */
export function createProvider(cfg) {
  switch (cfg.type) {
    case 'openai':
      return new OpenAIProvider(cfg);
    case 'anthropic':
      return new AnthropicProvider(cfg);
    case 'mock':
      return new MockProvider(cfg);
    case 'codex':
      throw new Error('provider.type=codex is driven by agent.type=codex (Codex CLI); use agent.type=codex with condition=none|native|smarter-memory');
    default:
      throw new Error(`Unknown provider.type: ${cfg.type}`);
  }
}

/** Human-readable provider label for predictions/report (no secrets). */
export function providerLabel(providerCfg, agentType) {
  if (agentType === 'codex') return providerCfg?.model ? `codex-cli:${providerCfg.model}` : 'codex-cli:default';
  return `${providerCfg.type}:${providerCfg.model || 'default'}`;
}