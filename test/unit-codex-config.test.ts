import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describeCodexProvider, parseTomlShallow, resolveCodexProvider } from '../src/codex-config';

test('codex-config: parses custom model provider, headers, comments and inline tables', () => {
  const text = `# comment
model = "gpt-5.1-codex" # trailing
model_provider = "gw"
openai_base_url = "https://ignored.example/v1"

[model_providers.gw]
name = "Gateway"
base_url = "https://gw.example/v1"
wire_api = "responses"
env_key = "GW_KEY"
http_headers = { "X-A" = "1", X-B = "two" }

[model_providers.gw.env_http_headers]
X-Token = "TOKEN_ENV"
`;
  const parsed = parseTomlShallow(text);
  assert.equal(parsed.top.model, 'gpt-5.1-codex');
  assert.equal(parsed.top.model_provider, 'gw');
  assert.equal(parsed.tables['model_providers.gw'].base_url, 'https://gw.example/v1');
  const gw = parsed.tables['model_providers.gw'] as any;
  assert.equal(gw.http_headers['X-A'], '1');
  assert.equal((parsed.tables['model_providers.gw.env_http_headers'] as any)['X-Token'], 'TOKEN_ENV');
});

test('codex-config: resolves local provider readiness for gateway env_key and builtin openai', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-codexconfig-'));
  try {
    fs.writeFileSync(path.join(tmp, 'config.toml'), 'model = "m1"\nmodel_provider = "gw"\n[model_providers.gw]\nbase_url = "https://gw/v1"\nenv_key = "GW_KEY"\n');
    const unready = resolveCodexProvider(tmp, {});
    assert.equal(unready.providerId, 'gw');
    assert.equal(unready.model, 'm1');
    assert.equal(unready.baseUrl, 'https://gw/v1');
    assert.equal(unready.envKeyPresent, false);
    assert.equal(unready.ready, false);
    assert.match(describeCodexProvider(unready), /provider=gw.*model=m1.*GW_KEY \(unset\)/);

    const ready = resolveCodexProvider(tmp, { GW_KEY: 'secret' });
    assert.equal(ready.envKeyPresent, true);
    assert.equal(ready.ready, true);

    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-codexconfig-empty-'));
    const openai = resolveCodexProvider(empty, {});
    assert.equal(openai.providerId, 'openai');
    assert.equal(openai.baseUrl, 'https://api.openai.com/v1');
    assert.equal(openai.configExists, false);
    fs.rmSync(empty, { recursive: true, force: true });

    const bearerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-codexconfig-bearer-'));
    try {
      fs.writeFileSync(
        path.join(bearerDir, 'config.toml'),
        'model = "m2"\nmodel_provider = "localgw"\n[model_providers.localgw]\nbase_url = "http://127.0.0.1:1234/v1"\nexperimental_bearer_token = "tok-should-not-leak"\n',
      );
      const bearer = resolveCodexProvider(bearerDir, {});
      assert.equal(bearer.bearerTokenPresent, true);
      assert.equal(bearer.ready, true);
      const desc = describeCodexProvider(bearer);
      assert.match(desc, /auth=bearer-token/);
      assert.ok(!desc.includes('tok-should-not-leak'));
    } finally {
      fs.rmSync(bearerDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
