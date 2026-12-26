import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Lightweight resolver for the user's local Codex configuration.
 *
 * Smarter Memory never carries its own model credentials: memory generation and the
 * evaluation harness reuse whatever provider the local Codex CLI is configured with
 * (`$CODEX_HOME/config.toml` + `$CODEX_HOME/auth.json` / env-key credentials).
 * This module only reads that configuration for status, doctor and UI display.
 */

export interface CodexProviderInfo {
  configPath: string;
  configExists: boolean;
  model: string | null;
  providerId: string;
  providerName: string | null;
  baseUrl: string | null;
  wireApi: string | null;
  envKey: string | null;
  envKeyPresent: boolean;
  authFile: string;
  authFileExists: boolean;
  authCommand: boolean;
  bearerTokenPresent?: boolean;
  ready: boolean;
  source: 'config.toml' | 'default' | 'missing';
}

type TomlValue = string | number | boolean | Record<string, string> | string[] | null;

interface ParsedToml {
  top: Record<string, TomlValue>;
  tables: Record<string, Record<string, TomlValue>>;
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let quote: string | null = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (ch === sep && depth === 0) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function unquoteKey(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseString(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t) as string;
    } catch {
      return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
    }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1);
  return t;
}

function parseTomlValue(raw: string): TomlValue {
  const t = raw.trim();
  if (!t) return '';
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^[+-]?\d+$/.test(t)) return Number(t);
  if (/^[+-]?\d*\.\d+$/.test(t)) return Number(t);
  if (t.startsWith('"') || t.startsWith("'")) return parseString(t);
  if (t.startsWith('{') && t.endsWith('}')) {
    const out: Record<string, string> = {};
    for (const part of splitTopLevel(t.slice(1, -1), ',')) {
      if (!part.trim()) continue;
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const k = unquoteKey(part.slice(0, eq));
      const v = parseTomlValue(part.slice(eq + 1));
      out[k] = typeof v === 'string' ? v : String(v);
    }
    return out;
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    return splitTopLevel(t.slice(1, -1), ',')
      .map((p) => parseTomlValue(p))
      .filter((v): v is string => typeof v === 'string');
  }
  return t;
}

/** Minimal TOML subset parser: enough for top-level keys and [model_providers.<id>] tables. */
export function parseTomlShallow(text: string): ParsedToml {
  const top: Record<string, TomlValue> = {};
  const tables: Record<string, Record<string, TomlValue>> = {};
  let current: Record<string, TomlValue> | null = null;
  for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      let name = line;
      if (name.startsWith('[[') && name.endsWith(']]')) name = name.slice(2, -2);
      else name = name.slice(1, -1);
      name = splitTopLevel(name, '.')
        .map((s) => unquoteKey(s))
        .join('.');
      if (!tables[name]) tables[name] = {};
      current = tables[name];
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = unquoteKey(line.slice(0, eq));
    if (!key) continue;
    const value = parseTomlValue(line.slice(eq + 1));
    if (current) current[key] = value;
    else top[key] = value;
  }
  return { top, tables };
}

function str(v: TomlValue | undefined): string | null {
  return typeof v === 'string' && v.length ? v : null;
}

export function resolveCodexProvider(codexHome: string, env: NodeJS.ProcessEnv = process.env): CodexProviderInfo {
  const configPath = path.join(codexHome, 'config.toml');
  const authFile = path.join(codexHome, 'auth.json');
  let configExists = false;
  let parsed: ParsedToml = { top: {}, tables: {} };
  try {
    if (fs.existsSync(configPath)) {
      configExists = true;
      parsed = parseTomlShallow(fs.readFileSync(configPath, 'utf8'));
    }
  } catch {
    /* unreadable config → fall back to defaults */
  }
  let authFileExists = false;
  try {
    authFileExists = fs.existsSync(authFile);
  } catch {
    /* ignore */
  }

  const top = parsed.top;
  const model = str(top.model);
  const providerId = str(top.model_provider) || 'openai';
  const providerTable = parsed.tables[`model_providers.${providerId}`] || null;
  const authTable = parsed.tables[`model_providers.${providerId}.auth`] || null;
  const isBuiltinOpenai = providerId === 'openai';

  let baseUrl: string | null = providerTable ? str(providerTable.base_url) : null;
  if (isBuiltinOpenai && !baseUrl) {
    baseUrl = str(top.openai_base_url) || 'https://api.openai.com/v1';
  }
  const wireApi = providerTable ? str(providerTable.wire_api) || (isBuiltinOpenai ? 'responses' : null) : isBuiltinOpenai ? 'responses' : null;
  const envKey = providerTable ? str(providerTable.env_key) : isBuiltinOpenai ? 'OPENAI_API_KEY' : null;
  const envKeyPresent = envKey ? Boolean(env[envKey]) : false;
  const authCommand = Boolean(authTable && str(authTable.command));
  const bearerTokenPresent = Boolean(providerTable && str(providerTable.experimental_bearer_token));
  const providerName = providerTable ? str(providerTable.name) || providerId : isBuiltinOpenai ? 'openai' : providerId;

  let ready: boolean;
  if (bearerTokenPresent) ready = true;
  else if (envKey) ready = envKeyPresent || authFileExists || authCommand;
  else if (authCommand) ready = true;
  else if (isBuiltinOpenai) ready = authFileExists || Boolean(env.OPENAI_API_KEY);
  else ready = Boolean(baseUrl) || providerId === 'amazon-bedrock';

  return {
    configPath,
    configExists,
    model,
    providerId,
    providerName,
    baseUrl,
    wireApi,
    envKey,
    envKeyPresent,
    authFile,
    authFileExists,
    authCommand,
    bearerTokenPresent,
    ready,
    source: configExists ? 'config.toml' : 'default',
  };
}

export function describeCodexProvider(info: CodexProviderInfo): string {
  const auth = info.authCommand
    ? 'auth-command'
    : info.bearerTokenPresent
      ? 'bearer-token'
      : info.envKey
        ? `${info.envKey}${info.envKeyPresent ? ' (set)' : ' (unset)'}${info.authFileExists ? ' / auth.json' : ''}`
        : info.authFileExists
          ? 'auth.json'
          : 'none';
  return `provider=${info.providerId}${info.providerName && info.providerName !== info.providerId ? ` (${info.providerName})` : ''} model=${info.model || 'default'} base_url=${info.baseUrl || '-'} wire_api=${info.wireApi || '-'} auth=${auth}`;
}