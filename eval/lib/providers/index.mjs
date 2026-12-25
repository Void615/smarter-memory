import { OpenAIProvider } from './openai.mjs';
import { AnthropicProvider } from './anthropic.mjs';
import { MockProvider } from './mock.mjs';
import { resolveLocalCodexProvider } from '../codex-config.mjs';

/**
 * Build a chat provider from config.
 *
 * type=codex resolves the user's local Codex config (~/.codex/config.toml, or
 * $CODEX_HOME / agent.codex.local_home): model_provider / [model_providers.<id>] /
 * openai_base_url / env_key / http_headers. The resolved provider is then driven
 * over the OpenAI-compatible chat/completions protocol (used by the mini agent).
 * For full Codex auth (ChatGPT login, auth commands, Responses API) use
 * agent.type=codex, which runs the real `codex exec` with an isolated CODEX_HOME
 * that inherits the same local config.toml + auth.json.
 */
export function createProvider(cfg, opts = {}) {
  switch (cfg.type) {
    case 'openai':
      return new OpenAIProvider(cfg);
    case 'anthropic':
      return new AnthropicProvider(cfg);
    case 'mock':
      return new MockProvider(cfg);
    case 'codex':
      if (opts.agentType !== 'mini' && !opts.allowLocalCodex) {
        throw new Error(
          'provider.type=codex is driven by agent.type=codex (Codex CLI); use agent.type=codex with condition=none|native|smarter-memory, or --agent mini for the local-config codex provider',
        );
      }
      return createLocalCodexProvider(cfg, opts);
    default:
      throw new Error(`Unknown provider.type: ${cfg.type}`);
  }
}

export function createLocalCodexProvider(cfg, opts = {}) {
  const info = resolveLocalCodexProvider({ agent: { codex: opts.agentCodex || {} } }, process.env);
  const model = cfg.model || info.model;
  const baseUrl = cfg.base_url || info.baseUrl;
  if (!model) {
    throw new Error(
      `No model for local Codex provider: set model in ${info.configPath} or provider.model in the eval config`,
    );
  }
  if (!baseUrl) {
    throw new Error(
      `No base_url for local Codex provider "${info.providerId}": add [model_providers.${info.providerId}] base_url in ${info.configPath} or set provider.base_url`,
    );
  }
  const envKey = cfg.api_key_env || info.envKey || 'OPENAI_API_KEY';
  const apiKey = cfg.api_key || process.env[envKey] || info.authFileKey || '';
  if (!apiKey) {
    throw new Error(
      `Missing API key for local Codex provider "${info.providerId}" (${baseUrl}): export ${envKey}` +
        (info.envKey ? ` (env_key in ${info.configPath})` : '') +
        ', or use agent.type=codex to reuse your local Codex login/auth.json directly',
    );
  }
  const provider = new OpenAIProvider({
    ...cfg,
    type: 'openai',
    model,
    base_url: baseUrl,
    api_key: apiKey,
    extra_headers: { ...(info.headers || {}), ...(cfg.extra_headers || {}) },
  });
  provider.type = 'codex-local';
  provider.providerId = info.providerId;
  provider.wireApi = info.wireApi;
  return provider;
}

/** Human-readable provider label for predictions/report (no secrets). */
export function providerLabel(providerCfg, agentType) {
  if (agentType === 'codex') return providerCfg?.model ? `codex-cli:${providerCfg.model}` : 'codex-cli:default';
  if (providerCfg?.type === 'codex') return `codex-local:${providerCfg.model || 'default'}`;
  return `${providerCfg.type}:${providerCfg.model || 'default'}`;
}
