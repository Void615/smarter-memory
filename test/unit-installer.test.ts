import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupSandbox, makeSandbox } from './helpers';
import { getConfig } from '../src/config';
import { install, installStatus, uninstall } from '../src/installer';

test('installer: incremental install preserves user hooks/config and uninstall restores them exactly', () => {
  const sb = makeSandbox('installer');
  const hooksPath = path.join(sb.codexHome, 'hooks.json');
  const configPath = path.join(sb.codexHome, 'config.toml');
  const originalHooks = {
    description: 'my own hooks',
    customKey: 1,
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-guard' }] },
      ],
    },
  };
  const originalConfig = '# my config\nmodel = "gpt-5"\n';
  fs.writeFileSync(hooksPath, JSON.stringify(originalHooks, null, 2) + '\n');
  fs.writeFileSync(configPath, originalConfig);

  const cfg = getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });

  // dry-run must not touch files
  const dry = install(cfg, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), originalHooks);
  assert.equal(fs.readFileSync(configPath, 'utf8'), originalConfig);
  assert.ok(dry.preview?.configToml.includes('mcp_servers.smarter-memory'));

  // real install
  const res = install(cfg);
  assert.deepEqual(res.hooksAdded, ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);
  const installedHooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(installedHooks.customKey, 1);
  assert.equal(installedHooks.description, 'my own hooks');
  assert.equal(installedHooks.hooks.PreToolUse.length, 2, 'user hook preserved + ours appended');
  assert.deepEqual(installedHooks.hooks.PreToolUse[0], originalHooks.hooks.PreToolUse[0]);
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
    const ours = installedHooks.hooks[ev].filter((e: any) => e.hooks?.[0]?.statusMessage === 'smarter-memory');
    assert.equal(ours.length, 1, `${ev} should contain exactly one managed entry`);
    assert.equal(installedHooks.hooks[ev].length, ev === 'PreToolUse' ? 2 : 1);
    const entry = ours[0];
    assert.equal(entry.hooks[0].type, 'command');
    assert.match(entry.hooks[0].command, /shell\/hook\.js/);
    assert.match(entry.hooks[0].command, new RegExp(ev));
    assert.equal(entry.hooks[0].statusMessage, 'smarter-memory');
  }
  const installedConfig = fs.readFileSync(configPath, 'utf8');
  assert.ok(installedConfig.startsWith(originalConfig.trimEnd()));
  assert.ok(installedConfig.includes('[mcp_servers.smarter-memory]'));
  assert.ok(installedConfig.includes('shell/mcp.js'));

  // idempotent re-install: no duplicate entries / blocks
  install(cfg);
  const installedAgain = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(installedAgain.hooks.PreToolUse.length, 2);
  assert.equal(installedAgain.hooks.SessionStart.length, 1);
  const configAgain = fs.readFileSync(configPath, 'utf8');
  assert.equal((configAgain.match(/\[mcp_servers\.smarter-memory\]/g) ?? []).length, 1);

  const status = installStatus(cfg);
  assert.equal(status.hooksInstalled, true);
  assert.equal(status.mcpConfigured, true);
  assert.equal(status.hookEvents.length, 5);

  // uninstall restores the exact prior data
  const un = uninstall(cfg);
  assert.equal(un.hooksRemoved, 5);
  assert.equal(un.hooksFileDeleted, false);
  assert.equal(un.configBlockRemoved, true);
  assert.equal(un.configFileDeleted, false);
  assert.equal(un.manifestRemoved, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), originalHooks);
  assert.equal(fs.readFileSync(configPath, 'utf8').trimEnd(), originalConfig.trimEnd());
  assert.equal(installStatus(cfg).hooksInstalled, false);
  cleanupSandbox(sb);
});

test('installer: on a fresh Codex home, uninstall deletes the files it created', () => {
  const sb = makeSandbox('installer-fresh');
  const cfg = getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
  const hooksPath = path.join(sb.codexHome, 'hooks.json');
  const configPath = path.join(sb.codexHome, 'config.toml');
  assert.equal(fs.existsSync(hooksPath), false);
  assert.equal(fs.existsSync(configPath), false);

  install(cfg);
  assert.equal(fs.existsSync(hooksPath), true);
  assert.equal(fs.existsSync(configPath), true);

  const un = uninstall(cfg);
  assert.equal(un.hooksRemoved, 5);
  assert.equal(un.hooksFileDeleted, true);
  assert.equal(un.configBlockRemoved, true);
  assert.equal(un.configFileDeleted, true);
  assert.equal(un.skillRemoved, true);
  assert.equal(fs.existsSync(path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md')), false);
  assert.equal(fs.existsSync(hooksPath), false);
  assert.equal(fs.existsSync(configPath), false);
  assert.equal(fs.existsSync(cfg.manifestPath), false);
  cleanupSandbox(sb);
});

test('installer: refuses to clobber an invalid hooks.json', () => {
  const sb = makeSandbox('installer-bad');
  fs.writeFileSync(path.join(sb.codexHome, 'hooks.json'), '{ invalid json');
  const cfg = getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
  assert.throws(() => install(cfg), /hooks\.json is not valid JSON/);
  cleanupSandbox(sb);
});