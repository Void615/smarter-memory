import type { AppConfig } from '../config';
import { antigravityAdapter } from './antigravity';
import { codexAdapter } from './codex';
import type { HarnessAdapter, HarnessId, InstallTarget } from './types';

export * from './types';
export { codexAdapter } from './codex';
export { antigravityAdapter, antigravityPluginDir, AGY_PLUGIN_NAME } from './antigravity';

const ADAPTERS: Record<HarnessId, HarnessAdapter> = {
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};

export function getAdapter(id: HarnessId): HarnessAdapter {
  return ADAPTERS[id];
}

export function allAdapters(): HarnessAdapter[] {
  return [codexAdapter, antigravityAdapter];
}

export function resolveTargets(
  target: InstallTarget | undefined,
  cfg: AppConfig,
  opts: { codexHome?: string; geminiHome?: string } = {},
): HarnessId[] {
  if (target === 'codex') return ['codex'];
  if (target === 'antigravity') return ['antigravity'];
  if (target === 'all') return ['codex', 'antigravity'];
  if (target === 'auto') {
    const detected = allAdapters()
      .filter((a) => a.isDetected(cfg, opts))
      .map((a) => a.id);
    return detected.length ? detected : ['codex'];
  }
  if (opts.geminiHome && !opts.codexHome) return ['antigravity'];
  return ['codex'];
}
