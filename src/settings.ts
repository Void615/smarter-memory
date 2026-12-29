import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse, stringify } from 'yaml';
import type { HarnessId } from './adapters/types';
import type {
  ColdStartRule,
  HarnessModules,
  Provider,
  Settings,
  SetupDraft,
  SourceOverride,
} from './types';
import { atomicWriteFileSync } from './util';

export type {
  ColdStartRule,
  HarnessModules,
  Provider,
  Settings,
  SetupDraft,
  SourceOverride,
} from './types';

/**
 * User-level integration settings live at `<home>/config.yaml` (home is AppConfig.home,
 * default `~/.smarter-memory`). Contracts:
 *  - 1. Project generation config (`<project>/.smemory/config.yaml`) is never read or written here.
 *  - 2. Secrets are never stored: an api provider records only the env var name (`keyEnv`).
 *  - 3. Precedence: unselected harness (not in `sources`) is never enabled, even with a stale
 *       `on` override; explicit `off` beats `autoEnable`; explicit `on` enables in manual mode;
 *       otherwise `autoEnable` applies. Global disable stays the existing `<home>/disabled` flag.
 *  - 4. Cold start persists only the shared rule; one-off session selections are runtime input.
 */

export const SETTINGS_FILE_NAME = 'config.yaml';
export const DEFAULT_WINDOW_DAYS = 7;
export const DEFAULT_COLD_START_LIMIT = 5;

export const HARNESS_IDS: readonly HarnessId[] = ['codex', 'antigravity', 'claude'];
const MODULE_KEYS: readonly (keyof HarnessModules)[] = ['guidance', 'mcp', 'hook', 'dreaming', 'skill'];
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && (HARNESS_IDS as readonly string[]).includes(value);
}

function defaultModules(): HarnessModules {
  return { guidance: true, mcp: true, hook: true, dreaming: true, skill: true };
}

function defaultModulesByHarness(): Record<HarnessId, HarnessModules> {
  return {
    codex: defaultModules(),
    antigravity: defaultModules(),
    claude: defaultModules(),
  };
}

export function settingsFilePath(home: string): string {
  return path.resolve(home, SETTINGS_FILE_NAME);
}

/** Draft defaults; provider stays unset until the model selection step. */
export function defaults(): SetupDraft {
  return {
    sources: [],
    modules: defaultModulesByHarness(),
    autoEnable: true,
    windowDays: DEFAULT_WINDOW_DAYS,
    coldStart: { mode: 'recent', limit: DEFAULT_COLD_START_LIMIT },
    ignoreGit: true,
    overrides: {},
  };
}

function normalizeProvider(raw: unknown, where: string, required: boolean): Provider | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw new Error(`${where}: provider is required`);
    return undefined;
  }
  if (!isRecord(raw)) throw new Error(`${where}: provider must be an object`);
  const kind = raw.kind;
  if (kind === 'api') {
    const { baseUrl, model, keyEnv } = raw;
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
      throw new Error(`${where}: provider.baseUrl must be a non-empty string`);
    }
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error(`${where}: provider.baseUrl must be a valid URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`${where}: provider.baseUrl must use http or https`);
    }
    if (typeof model !== 'string' || !model.trim()) {
      throw new Error(`${where}: provider.model must be a non-empty string`);
    }
    if (typeof keyEnv !== 'string' || !ENV_NAME_RE.test(keyEnv)) {
      throw new Error(`${where}: provider.keyEnv must be an environment variable name, not a key value`);
    }
    return { kind: 'api', baseUrl: baseUrl.trim(), model: model.trim(), keyEnv };
  }
  if (isHarnessId(kind)) return { kind };
  throw new Error(`${where}: provider.kind must be codex, antigravity, claude or api`);
}

function normalizeSources(raw: unknown, where: string): HarnessId[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${where}: sources must be an array`);
  const out: HarnessId[] = [];
  for (const entry of raw) {
    if (!isHarnessId(entry)) throw new Error(`${where}: unknown source harness ${String(entry)}`);
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function normalizeModules(raw: unknown, where: string): Record<HarnessId, HarnessModules> {
  if (raw === undefined) return defaultModulesByHarness();
  if (!isRecord(raw)) throw new Error(`${where}: modules must be an object`);
  const out = {} as Record<HarnessId, HarnessModules>;
  for (const harness of HARNESS_IDS) {
    const entry = raw[harness];
    if (entry === undefined) {
      out[harness] = defaultModules();
      continue;
    }
    if (!isRecord(entry)) throw new Error(`${where}: modules.${harness} must be an object`);
    const mods = {} as HarnessModules;
    for (const key of MODULE_KEYS) {
      const value = entry[key];
      if (value === undefined) {
        mods[key] = true;
      } else if (typeof value === 'boolean') {
        mods[key] = value;
      } else {
        throw new Error(`${where}: modules.${harness}.${key} must be a boolean`);
      }
    }
    out[harness] = mods;
  }
  return out;
}

function normalizeBool(raw: unknown, fallback: boolean, where: string): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') throw new Error(`${where} must be a boolean`);
  return raw;
}

function normalizePositiveInt(raw: unknown, fallback: number, where: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`${where} must be a positive integer`);
  }
  return raw;
}

function normalizeColdStart(raw: unknown, where: string): ColdStartRule {
  if (raw === undefined) return { mode: 'recent', limit: DEFAULT_COLD_START_LIMIT };
  if (!isRecord(raw)) throw new Error(`${where}: coldStart must be an object`);
  const mode = raw.mode === undefined ? 'recent' : raw.mode;
  if (mode !== 'recent' && mode !== 'window' && mode !== 'skip') {
    throw new Error(`${where}: coldStart.mode must be recent, window or skip`);
  }
  const rule: ColdStartRule = {
    mode,
    limit: normalizePositiveInt(raw.limit, DEFAULT_COLD_START_LIMIT, `${where}: coldStart.limit`),
  };
  if (raw.windowDays !== undefined) {
    rule.windowDays = normalizePositiveInt(raw.windowDays, DEFAULT_WINDOW_DAYS, `${where}: coldStart.windowDays`);
  }
  return rule;
}

function normalizeOverrides(raw: unknown, where: string): Record<string, SourceOverride> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new Error(`${where}: overrides must be an object`);
  const out: Record<string, SourceOverride> = {};
  for (const key of Object.keys(raw).sort()) {
    const value = raw[key];
    if (value === undefined) continue;
    if (value !== 'on' && value !== 'off') {
      throw new Error(`${where}: overrides[${JSON.stringify(key)}] must be "on" or "off"`);
    }
    out[key] = value;
  }
  return out;
}

function normalizeSettings(raw: unknown, where: string, requireProvider: boolean): Settings {
  if (!isRecord(raw)) throw new Error(`${where}: settings must be a YAML object`);
  return {
    sources: normalizeSources(raw.sources, where),
    modules: normalizeModules(raw.modules, where),
    provider: normalizeProvider(raw.provider, where, requireProvider) as Provider,
    autoEnable: normalizeBool(raw.autoEnable, true, `${where}: autoEnable`),
    windowDays: normalizePositiveInt(raw.windowDays, DEFAULT_WINDOW_DAYS, `${where}: windowDays`),
    coldStart: normalizeColdStart(raw.coldStart, where),
    ignoreGit: normalizeBool(raw.ignoreGit, true, `${where}: ignoreGit`),
    overrides: normalizeOverrides(raw.overrides, where),
  };
}

/** Load user settings; returns null without touching the disk when no config file exists. */
export function loadSettings(home: string): Settings | null {
  const file = settingsFilePath(home);
  if (!fs.existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = parse(fs.readFileSync(file, 'utf8'));
  } catch (err: any) {
    throw new Error(`Invalid user settings at ${file}: ${err?.message ?? String(err)}`);
  }
  if (parsed === null || parsed === undefined) {
    throw new Error(`Invalid user settings at ${file}: file is empty`);
  }
  return normalizeSettings(parsed, file, true);
}

/** Validate and atomically write user settings; never writes the project config.yaml. */
export function saveSettings(home: string, value: Settings): void {
  const canonical = normalizeSettings(value, 'settings', true);
  const file = settingsFilePath(home);
  atomicWriteFileSync(file, stringify(canonical, { lineWidth: 0 }));
}

function harnessFromSourceKey(sourceKey: string): HarnessId | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceKey);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [harness, projectId] = parsed;
  if (!isHarnessId(harness) || typeof projectId !== 'string') return null;
  return harness;
}

/**
 * Whether a discovered source is enabled under user settings.
 * `sourceKey` is `JSON.stringify([harness, projectId])` (see T02 discovery).
 */
export function isEnabled(
  s: Pick<Settings, 'sources' | 'autoEnable' | 'overrides'>,
  sourceKey: string,
): boolean {
  const harness = harnessFromSourceKey(sourceKey);
  if (!harness || !s.sources.includes(harness)) return false;
  const override = s.overrides[sourceKey];
  if (override === 'off') return false;
  if (override === 'on') return true;
  return s.autoEnable;
}

/**
 * Diagnostics view: safe to serialize. API provider exposes only keyEnv and whether it is configured.
 */
export function diagnosticSettings(value: Settings): Record<string, unknown> {
  const p = value.provider;
  const provider =
    p.kind === 'api'
      ? {
          kind: 'api',
          baseUrl: p.baseUrl,
          model: p.model,
          keyEnv: p.keyEnv,
          keyConfigured: Boolean(process.env[p.keyEnv]),
        }
      : { kind: p.kind };
  return {
    sources: [...value.sources],
    modules: normalizeModules(value.modules, 'settings'),
    provider,
    autoEnable: value.autoEnable,
    windowDays: value.windowDays,
    coldStart: { ...value.coldStart },
    ignoreGit: value.ignoreGit,
    overrides: { ...value.overrides },
  };
}
