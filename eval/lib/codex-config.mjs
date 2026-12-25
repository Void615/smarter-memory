import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from './config.mjs';

/**
 * Resolve the user's local Codex configuration (config.toml + auth.json).
 *
 * Smarter Memory and the eval harness must use the same local Codex provider a normal
 * `codex` session uses: official ChatGPT login, API key env, or a custom gateway
 * configured through `[model_providers.<id>]` / `openai_base_url`.
 */
export function resolveLocalCodexHome(cfg, env = process.env) {
  const explicit = cfg?.agent?.codex?.local_home;
  return path.resolve(expandHome(explicit || env.CODEX_HOME || '~/.codex'));
}

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function splitTopLevel(input, sep) {
  const out = [];
  let quote = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function unquoteKey(raw) {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseString(raw) {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
    }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1);
  return t;
}

function parseValue(raw) {
  const t = raw.trim();
  if (!t) return '';
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^[+-]?\d+$/.test(t)) return Number(t);
  if (/^[+-]?\d*\.\d+$/.test(t)) return Number(t);
  if (t.startsWith('"') || t.startsWith("'")) return parseString(t);
  if (t.startsWith('{') && t.endsWith('}')) {
    const out = {};
    for (const part of splitTopLevel(t.slice(1, -1), ',')) {
      if (!part.trim()) continue;
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const k = unquoteKey(part.slice(0, eq));
      const v = parseValue(part.slice(eq + 1));
      out[k] = typeof v === 'string' ? v : String(v);
    }
    return out;
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    return splitTopLevel(t.slice(1, -1), ',')
      .map((p) => parseValue(p))
      .filter((v) => typeof v === 'string');
  }
  return t;
}

export function parseTomlShallow(text) {
  const top = {};
  const tables = {};
  let current = null;
  for (const rawLine of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      let name = line.startsWith('[[') && line.endsWith(']]') ? line.slice(2, -2) : line.slice(1, -1);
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
    const value = parseValue(line.slice(eq + 1));
    if (current) current[key] = value;
    else top[key] = value;
  }
  return { top, tables };
}

function str(v) {
  return typeof v === 'string' && v.length ? v : null;
}

export function resolveLocalCodexProvider(cfg, env = process.env) {
  const codexHome = resolveLocalCodexHome(cfg, env);
  const configPath = path.join(codexHome, 'config.toml');
  const authFile = path.join(codexHome, 'auth.json');
  let configText = '';
  let configExists = false;
  try {
    if (fs.existsSync(configPath)) {
      configExists = true;
      configText = fs.readFileSync(configPath, 'utf8');
    }
  } catch {
    /* unreadable */
  }
  let authExists = false;
  let authJson = null;
  try {
    if (fs.existsSync(authFile)) {
      authExists = true;
      try {
        authJson = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      } catch {
        authJson = null;
      }
    }
  } catch {
    /* ignore */
  }
  const parsed = parseTomlShallow(configText);
  const top = parsed.top;
  const model = str(top.model);
  const providerId = str(top.model_provider) || 'openai';
  const table = parsed.tables[`model_providers.${providerId}`] || null;
  const authTable = parsed.tables[`model_providers.${providerId}.auth`] || null;
  const isBuiltinOpenai = providerId === 'openai';
  let baseUrl = table ? str(table.base_url) : null;
  if (isBuiltinOpenai && !baseUrl) baseUrl = str(top.openai_base_url) || 'https://api.openai.com/v1';
  const wireApi = table ? str(table.wire_api) || (isBuiltinOpenai ? 'responses' : null) : isBuiltinOpenai ? 'responses' : null;
  const envKey = table ? str(table.env_key) : isBuiltinOpenai ? 'OPENAI_API_KEY' : null;
  const envKeyPresent = envKey ? Boolean(env[envKey]) : false;
  const authCommand = Boolean(authTable && str(authTable.command));
  const providerName = table ? str(table.name) || providerId : isBuiltinOpenai ? 'openai' : providerId;
  const authFileKey = authJson && typeof authJson.OPENAI_API_KEY === 'string' ? authJson.OPENAI_API_KEY : null;

  let headers = {};
  if (table && table.http_headers && typeof table.http_headers === 'object') headers = { ...table.http_headers };
  const headersTable = parsed.tables[`model_providers.${providerId}.http_headers`];
  if (headersTable) for (const [k, v] of Object.entries(headersTable)) if (typeof v === 'string') headers[k] = v;
  const envHeaders = table && table.env_http_headers && typeof table.env_http_headers === 'object' ? table.env_http_headers : {};
  for (const [k, envName] of Object.entries(envHeaders)) {
    if (typeof envName === 'string' && env[envName]) headers[k] = env[envName];
  }

  let ready;
  if (envKey) ready = envKeyPresent || Boolean(authFileKey) || authExists || authCommand;
  else if (authCommand) ready = true;
  else if (isBuiltinOpenai) ready = authExists || Boolean(env.OPENAI_API_KEY);
  else ready = Boolean(baseUrl) || providerId === 'amazon-bedrock';

  return {
    codexHome,
    configPath,
    configExists,
    configText,
    model,
    providerId,
    providerName,
    baseUrl,
    wireApi,
    envKey,
    envKeyPresent,
    authFile,
    authExists,
    authFileKey,
    authCommand,
    headers,
    ready,
  };
}

export function describeLocalCodexProvider(info) {
  const auth = info.authCommand
    ? 'auth-command'
    : info.envKey
      ? `${info.envKey}${info.envKeyPresent ? ' (set)' : ' (unset)'}${info.authFileKey ? ' / auth.json key' : info.authExists ? ' / auth.json' : ''}`
      : info.authExists
        ? 'auth.json'
        : 'none';
  return `provider=${info.providerId}${info.providerName && info.providerName !== info.providerId ? ` (${info.providerName})` : ''} model=${info.model || 'default'} base_url=${info.baseUrl || '-'} wire_api=${info.wireApi || '-'} auth=${auth}`;
}

/**
 * Upsert `memories = true|false` inside `[features]` without duplicating the table
 * (TOML forbids defining the same table twice). All other user config is preserved.
 */
export function mergeFeaturesMemories(configText, memoriesOn) {
  const key = 'memories';
  const value = memoriesOn ? 'true' : 'false';
  const lines = String(configText || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inFeatures = false;
  let sawSection = false;
  let wrote = false;
  const keyRe = new RegExp(`^\\s*${key}\\s*=`);
  for (const line of lines) {
    const m = line.match(/^\s*\[\[?([^\]]+)\]\]?\s*(#.*)?$/);
    if (m) {
      if (inFeatures && !wrote) {
        out.push(`${key} = ${value}`);
        wrote = true;
      }
      const name = m[1].trim();
      inFeatures = name === 'features';
      if (inFeatures) sawSection = true;
      out.push(line);
      continue;
    }
    if (inFeatures && keyRe.test(line)) {
      if (!wrote) {
        out.push(`${key} = ${value}`);
        wrote = true;
      }
      continue;
    }
    out.push(line);
  }
  if (inFeatures && !wrote) {
    out.push(`${key} = ${value}`);
    wrote = true;
  }
  if (!sawSection) {
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    if (out.length) out.push('');
    out.push('[features]');
    out.push(`${key} = ${value}`);
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

/** Build the isolated CODEX_HOME config: inherit local provider/model/auth config + condition flags. */
export function buildIsolatedCodexConfig({ localConfigText, memoriesOn, extraToml }) {
  let text = mergeFeaturesMemories(localConfigText || '', memoriesOn);
  if (extraToml && String(extraToml).trim()) {
    text += `\n${String(extraToml).trim()}\n`;
  }
  return text;
}