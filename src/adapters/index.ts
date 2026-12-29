import type { AppConfig } from '../config';
import { antigravityAdapter } from './antigravity';
import { claudeAdapter } from './claude';
import { codexAdapter } from './codex';
import type { HarnessAdapter, HarnessId, InstallTarget } from './types';

export * from './types';
export { codexAdapter } from './codex';
export { antigravityAdapter, antigravityPluginDir, AGY_PLUGIN_NAME } from './antigravity';
export { claudeAdapter, claudePluginDir, CLAUDE_PLUGIN_NAME } from './claude';

const ADAPTERS: Record<HarnessId, HarnessAdapter> = {
  codex: codexAdapter,
  antigravity: antigravityAdapter,
  claude: claudeAdapter,
};

export function getAdapter(id: HarnessId): HarnessAdapter {
  return ADAPTERS[id];
}

export function allAdapters(): HarnessAdapter[] {
  return [codexAdapter, antigravityAdapter, claudeAdapter];
}

export function resolveTargets(
  target: InstallTarget | undefined,
  cfg: AppConfig,
  opts: { codexHome?: string; geminiHome?: string; claudeHome?: string } = {},
): HarnessId[] {
  if (target === 'codex') return ['codex'];
  if (target === 'antigravity') return ['antigravity'];
  if (target === 'claude') return ['claude'];
  if (target === 'all') return ['codex', 'antigravity', 'claude'];
  if (target === 'auto') {
    const detected = allAdapters()
      .filter((a) => a.isDetected(cfg, opts))
      .map((a) => a.id);
    return detected.length ? detected : ['codex'];
  }
  if (opts.geminiHome && !opts.codexHome && !opts.claudeHome) return ['antigravity'];
  if (opts.claudeHome && !opts.codexHome && !opts.geminiHome) return ['claude'];
  return ['codex'];
}
