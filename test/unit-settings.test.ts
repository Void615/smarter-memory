import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { diagnosticSettings, defaults, isEnabled, loadSettings, saveSettings } from '../src/settings';
import type { Settings } from '../src/types';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sm-settings-${prefix}-`));
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function sourceKey(harness: string, projectId = '/work/shop'): string {
  return JSON.stringify([harness, projectId]);
}

function sampleSettings(provider: Settings['provider'] = { kind: 'codex' }): Settings {
  return {
    sources: ['codex', 'claude'],
    modules: {
      codex: { guidance: true, mcp: true, hook: true, dreaming: true, skill: true },
      antigravity: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false },
      claude: { guidance: true, mcp: false, hook: true, dreaming: false, skill: true },
    },
    provider,
    autoEnable: false,
    windowDays: 14,
    coldStart: { mode: 'window', limit: 8, windowDays: 10 },
    ignoreGit: false,
    overrides: {
      [sourceKey('codex', '/work/shop')]: 'off',
      [sourceKey('claude', '/work/other')]: 'on',
    },
  };
}

test('settings: defaults match the onboarding draft defaults', () => {
  const s = defaults();
  assert.deepEqual([s.autoEnable, s.windowDays, s.coldStart.limit, s.ignoreGit], [true, 7, 5, true]);
  assert.equal(s.coldStart.mode, 'recent');
  assert.deepEqual(s.sources, []);
  assert.equal(s.provider, undefined);
  assert.equal('provider' in s, false);
  assert.deepEqual(Object.keys(s.modules).sort(), ['antigravity', 'claude', 'codex']);
  for (const harness of ['codex', 'antigravity', 'claude'] as const) {
    assert.deepEqual(s.modules[harness], {
      guidance: true,
      mcp: true,
      hook: true,
      dreaming: true,
      skill: true,
    });
  }
  assert.deepEqual(s.overrides, {});
});

test('settings: missing user config returns null without writing to disk', () => {
  const root = makeTempDir('missing');
  try {
    const home = path.join(root, 'not-created-yet');
    assert.equal(loadSettings(home), null);
    assert.equal(fs.existsSync(home), false);

    const existingHome = path.join(root, 'empty-home');
    fs.mkdirSync(existingHome);
    assert.equal(loadSettings(existingHome), null);
    assert.deepEqual(fs.readdirSync(existingHome), []);
  } finally {
    cleanup(root);
  }
});

test('settings: save then load round-trips and leaves project config.yaml untouched', () => {
  const root = makeTempDir('roundtrip');
  try {
    const home = path.join(root, 'home');
    const project = path.join(root, 'repo');
    const projectConfig = path.join(project, '.smemory', 'config.yaml');
    fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
    fs.writeFileSync(projectConfig, 'version: 1\npages:\n  keep: {}\n');

    const value = sampleSettings({
      kind: 'api',
      baseUrl: 'https://api.example.org/v1',
      model: 'chosen-model',
      keyEnv: 'SMARTER_MEMORY_TEST_API_KEY',
    });
    saveSettings(home, value);

    assert.deepEqual(loadSettings(home), value);
    assert.equal(fs.readFileSync(projectConfig, 'utf8'), 'version: 1\npages:\n  keep: {}\n');

    const raw = fs.readFileSync(path.join(home, 'config.yaml'), 'utf8');
    assert.match(raw, /keyEnv: SMARTER_MEMORY_TEST_API_KEY/);
    assert.doesNotMatch(raw, /apiKey|secret/i);
  } finally {
    cleanup(root);
  }
});

test('settings: isEnabled gives explicit off priority and never auto-enables unselected harnesses', () => {
  const base = sampleSettings();
  // Selected harness: autoEnable controls unset source keys.
  const auto: Settings = { ...base, autoEnable: true, overrides: {} };
  assert.equal(isEnabled(auto, sourceKey('codex', '/work/a')), true);
  assert.equal(isEnabled(auto, sourceKey('antigravity', '/work/a')), false);
  assert.equal(isEnabled(auto, sourceKey('claude', '/work/b')), true);

  // Explicit off beats autoEnable; explicit on beats manual mode.
  const manual: Settings = { ...base, autoEnable: false, overrides: {} };
  assert.equal(isEnabled(manual, sourceKey('codex', '/work/a')), false);
  const offKey = sourceKey('codex', '/work/a');
  const explicitOff: Settings = {
    ...auto,
    overrides: { [offKey]: 'off', [sourceKey('claude', '/work/b')]: 'on' },
  };
  assert.equal(isEnabled(explicitOff, offKey), false);
  assert.equal(isEnabled(explicitOff, sourceKey('claude', '/work/b')), true);
  // Same harness, different project remains governed by autoEnable.
  assert.equal(isEnabled(explicitOff, sourceKey('codex', '/work/c')), true);
  assert.equal(isEnabled(manual, sourceKey('claude', '/work/b')), false);
  const manualOn: Settings = {
    ...manual,
    overrides: { [sourceKey('claude', '/work/b')]: 'on' },
  };
  assert.equal(isEnabled(manualOn, sourceKey('claude', '/work/b')), true);
  assert.equal(isEnabled(manualOn, sourceKey('codex', '/work/a')), false);

  // Unselected harness is never auto-enabled, even with a stale explicit on or autoEnable.
  const unselectedOn: Settings = {
    ...auto,
    autoEnable: true,
    overrides: { [sourceKey('antigravity', '/work/a')]: 'on' },
  };
  assert.equal(isEnabled(unselectedOn, sourceKey('antigravity', '/work/a')), false);
  assert.equal(isEnabled(auto, 'not-a-source-key'), false);
  assert.equal(isEnabled(auto, JSON.stringify(['unknown', '/work/a'])), false);
});

test('settings: overrides persist tri-state and modules stay separate from selected sources', () => {
  const root = makeTempDir('overrides');
  try {
    const home = path.join(root, 'home');
    const value = sampleSettings({ kind: 'claude' });
    saveSettings(home, value);
    const loaded = loadSettings(home)!;
    const offKey = sourceKey('codex', '/work/shop');
    const onKey = sourceKey('claude', '/work/other');
    const unsetKey = sourceKey('codex', '/work/unset');
    assert.equal(loaded.overrides[offKey], 'off');
    assert.equal(loaded.overrides[onKey], 'on');
    assert.equal(Object.prototype.hasOwnProperty.call(loaded.overrides, unsetKey), false);
    assert.equal(isEnabled(loaded, offKey), false);
    assert.equal(isEnabled(loaded, onKey), true);
    // autoEnable=false and unset override -> disabled.
    assert.equal(isEnabled(loaded, unsetKey), false);

    // Modules for a harness can be disabled while its sources remain selected.
    assert.deepEqual(loaded.sources, ['codex', 'claude']);
    assert.equal(loaded.modules.claude.mcp, false);
    assert.equal(loaded.modules.claude.hook, true);
    assert.equal(loaded.modules.antigravity.guidance, false);
    assert.equal(isEnabled(loaded, sourceKey('claude', '/work/unset')), false);
  } finally {
    cleanup(root);
  }
});

test('settings: coldStart persists the rule only, not one-off session selections', () => {
  const root = makeTempDir('coldstart');
  try {
    const home = path.join(root, 'home');
    const draft = {
      ...sampleSettings(),
      coldStart: {
        mode: 'window',
        limit: 3,
        windowDays: 30,
        selectedSessions: ['sess-a', 'sess-b'],
      },
    } as unknown as Settings;
    saveSettings(home, draft);
    const loaded = loadSettings(home)!;
    assert.deepEqual(loaded.coldStart, { mode: 'window', limit: 3, windowDays: 30 });
    assert.equal('selectedSessions' in loaded.coldStart, false);
  } finally {
    cleanup(root);
  }
});

test('settings: formal settings require a valid provider that only references a key env var', () => {
  const root = makeTempDir('provider');
  try {
    const home = path.join(root, 'home');
    const missingProvider = { ...sampleSettings() } as Record<string, unknown>;
    delete missingProvider.provider;
    assert.throws(() => saveSettings(home, missingProvider as unknown as Settings), /provider/i);

    const badEnv = {
      ...sampleSettings(),
      provider: { kind: 'api', baseUrl: 'https://api.example.org', model: 'm', keyEnv: 'sk-live-secret' },
    } as unknown as Settings;
    assert.throws(() => saveSettings(home, badEnv), /keyEnv/i);

    const secretField = {
      ...sampleSettings(),
      provider: {
        kind: 'api',
        baseUrl: 'https://api.example.org',
        model: 'm',
        keyEnv: 'SMARTER_MEMORY_TEST_API_KEY',
        apiKey: 'should-not-be-written',
      },
    } as unknown as Settings;
    saveSettings(home, secretField);
    const raw = fs.readFileSync(path.join(home, 'config.yaml'), 'utf8');
    assert.doesNotMatch(raw, /should-not-be-written/);
    assert.deepEqual(loadSettings(home)!.provider, {
      kind: 'api',
      baseUrl: 'https://api.example.org',
      model: 'm',
      keyEnv: 'SMARTER_MEMORY_TEST_API_KEY',
    });
  } finally {
    cleanup(root);
  }
});

test('settings: diagnostics expose keyEnv name and configured flag but never the key value', () => {
  const envName = 'SMARTER_MEMORY_SETTINGS_TEST_KEY';
  const secret = 'sk-super-secret-value-123';
  const previous = process.env[envName];
  process.env[envName] = secret;
  try {
    const value = sampleSettings({
      kind: 'api',
      baseUrl: 'https://api.example.org',
      model: 'chosen',
      keyEnv: envName,
    });
    const diagnostic = diagnosticSettings(value);
    const json = JSON.stringify(diagnostic);
    assert.doesNotMatch(json, new RegExp(secret));
    assert.equal((diagnostic.provider as any).keyEnv, envName);
    assert.equal((diagnostic.provider as any).keyConfigured, true);
    assert.equal('apiKey' in (diagnostic.provider as any), false);
  } finally {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
  }
});

test('settings: AppConfig derives settingsPath from home', () => {
  const root = makeTempDir('cfg');
  const previousHome = process.env.SMARTER_MEMORY_HOME;
  try {
    const home = path.join(root, 'home');
    process.env.SMARTER_MEMORY_HOME = home;
    const cfg = getConfig({ cwd: root });
    assert.equal(cfg.home, home);
    assert.equal(cfg.settingsPath, path.join(home, 'config.yaml'));
  } finally {
    if (previousHome === undefined) delete process.env.SMARTER_MEMORY_HOME;
    else process.env.SMARTER_MEMORY_HOME = previousHome;
    cleanup(root);
  }
});
