import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseTomlShallow,
  resolveLocalCodexProvider,
  mergeFeaturesMemories,
  buildIsolatedCodexConfig,
} from '../lib/codex-config.mjs';
import { createProvider, providerLabel } from '../lib/providers/index.mjs';

const LOCAL_CONFIG = `# local codex config
model = "gpt-5.1-codex"
model_provider = "mygw"

[model_providers.mygw]
name = "My Gateway"
base_url = "https://gw.example.com/v1"
wire_api = "responses"
env_key = "MYGW_API_KEY"

[model_providers.mygw.http_headers]
X-Tenant = "team-a"

[features]
memories = true
other = "keep-me"
`;

test('codex-config: parses provider tables, inline/comments, env_key and headers', () => {
  const parsed = parseTomlShallow(LOCAL_CONFIG);
  assert.equal(parsed.top.model, 'gpt-5.1-codex');
  assert.equal(parsed.top.model_provider, 'mygw');
  assert.equal(parsed.tables['model_providers.mygw'].base_url, 'https://gw.example.com/v1');
  assert.equal(parsed.tables['model_providers.mygw'].env_key, 'MYGW_API_KEY');
  assert.equal(parsed.tables['model_providers.mygw.http_headers']['X-Tenant'], 'team-a');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-codex-cfg-'));
  try {
    fs.writeFileSync(path.join(tmp, 'config.toml'), LOCAL_CONFIG);
    fs.writeFileSync(path.join(tmp, 'auth.json'), JSON.stringify({ tokens: { access: 'x' } }));
    const info = resolveLocalCodexProvider({ agent: { codex: { local_home: tmp } } }, {});
    assert.equal(info.providerId, 'mygw');
    assert.equal(info.model, 'gpt-5.1-codex');
    assert.equal(info.baseUrl, 'https://gw.example.com/v1');
    assert.equal(info.wireApi, 'responses');
    assert.equal(info.envKey, 'MYGW_API_KEY');
    assert.equal(info.ready, true);
    assert.equal(info.headers['X-Tenant'], 'team-a');
    const missing = resolveLocalCodexProvider({ agent: { codex: { local_home: tmp } } }, {});
    assert.equal(missing.envKeyPresent, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('codex-config: mergeFeaturesMemories preserves user provider config and never duplicates [features]', () => {
  const merged = mergeFeaturesMemories(LOCAL_CONFIG, false);
  assert.match(merged, /model_provider = "mygw"/);
  assert.match(merged, /base_url = "https:\/\/gw\.example\.com\/v1"/);
  assert.match(merged, /\[model_providers\.mygw\.http_headers\]\nX-Tenant = "team-a"/);
  assert.match(merged, /\[features\]\nmemories = false\nother = "keep-me"/);
  assert.equal((merged.match(/^\[features\]$/gm) || []).length, 1, 'one features table');
  assert.equal((merged.match(/^memories\s*=/gm) || []).length, 1, 'memories appears exactly once');
  assert.match(merged, /memories = false/);

  const noFeatures = mergeFeaturesMemories('model = "x"\n', true);
  assert.match(noFeatures, /model = "x"\n\n\[features\]\nmemories = true\n/);

  const empty = buildIsolatedCodexConfig({ localConfigText: LOCAL_CONFIG, memoriesOn: true, extraToml: '[mcp_servers.x]\ncommand = "node"\n' });
  assert.equal((empty.match(/^\[features\]$/gm) || []).length, 1);
  assert.match(empty, /memories = true/);
  assert.match(empty, /\[mcp_servers\.x\]/);
  assert.match(empty, /model_provider = "mygw"/);
});

test('providers: codex-local resolves the user config for the mini agent; labels stay explicit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-codex-provider-'));
  const prev = process.env.MYGW_API_KEY;
  try {
    fs.writeFileSync(path.join(tmp, 'config.toml'), LOCAL_CONFIG);
    process.env.MYGW_API_KEY = 'secret-test-key';
    const p = createProvider(
      { type: 'codex', model: null },
      { agentType: 'mini', agentCodex: { local_home: tmp } },
    );
    assert.equal(p.type, 'codex-local');
    assert.equal(p.model, 'gpt-5.1-codex');
    assert.equal(p.baseUrl, 'https://gw.example.com/v1');
    assert.equal(p.apiKey, 'secret-test-key');
    assert.equal(p.extraHeaders['X-Tenant'], 'team-a');
    assert.equal(providerLabel({ type: 'codex', model: null }, 'mini'), 'codex-local:default');
    assert.equal(providerLabel({ type: 'codex', model: 'gpt-x' }, 'mini'), 'codex-local:gpt-x');
    assert.throws(() => createProvider({ type: 'codex' }, { agentType: 'codex' }), /agent\.type=codex/);
    delete process.env.MYGW_API_KEY;
    assert.throws(
      () => createProvider({ type: 'codex', model: null }, { agentType: 'mini', agentCodex: { local_home: tmp } }),
      /Missing API key.*MYGW_API_KEY/,
    );
  } finally {
    if (prev !== undefined) process.env.MYGW_API_KEY = prev;
    else delete process.env.MYGW_API_KEY;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
