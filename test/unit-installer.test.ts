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
  const agentsMdPath = path.join(sb.codexHome, 'AGENTS.md');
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
  const originalAgents = '# My Global Codex Rules\n\nAlways write tests.\n';
  fs.writeFileSync(hooksPath, JSON.stringify(originalHooks, null, 2) + '\n');
  fs.writeFileSync(configPath, originalConfig);
  fs.writeFileSync(agentsMdPath, originalAgents);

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
  assert.ok(dry.preview?.agentsMd?.includes('<!-- >>> smarter-memory (managed) >>> -->'));
  assert.equal(fs.readFileSync(agentsMdPath, 'utf8'), originalAgents);

  // real install
  const res = install(cfg);
  assert.deepEqual(res.hooksAdded, ['SessionStart']);
  const installedHooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(installedHooks.customKey, 1);
  assert.equal(installedHooks.description, 'my own hooks');
  // user hook preserved untouched; only SessionStart gets a managed entry
  assert.deepEqual(installedHooks.hooks.PreToolUse, originalHooks.hooks.PreToolUse);
  assert.deepEqual(Object.keys(installedHooks.hooks).sort(), ['PreToolUse', 'SessionStart']);
  assert.equal(installedHooks.hooks.SessionStart.length, 1);
  {
    const entry = installedHooks.hooks.SessionStart[0];
    assert.equal(entry.hooks[0].type, 'command');
    assert.match(entry.hooks[0].command, /shell[\\/]hook\.js/);
    assert.match(entry.hooks[0].command, /SessionStart/);
    assert.equal(entry.hooks[0].statusMessage, 'smarter-memory');
  }
  const installedConfig = fs.readFileSync(configPath, 'utf8');
  assert.ok(installedConfig.startsWith(originalConfig.trimEnd()));
  assert.ok(installedConfig.includes('[mcp_servers.smarter-memory]'));
  assert.match(installedConfig, /shell[\\/]+mcp\.js/);
  const installedAgents = fs.readFileSync(agentsMdPath, 'utf8');
  assert.ok(installedAgents.startsWith(originalAgents.trimEnd()));
  assert.ok(installedAgents.includes('<!-- >>> smarter-memory (managed) >>> -->'));
  assert.ok(installedAgents.includes('memory_pages'));

  // idempotent re-install: no duplicate entries / blocks
  install(cfg);
  const installedAgain = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(installedAgain.hooks.PreToolUse.length, 1);
  assert.equal(installedAgain.hooks.SessionStart.length, 1);
  assert.equal(installedAgain.hooks.Stop, undefined);
  const configAgain = fs.readFileSync(configPath, 'utf8');
  assert.equal((configAgain.match(/\[mcp_servers\.smarter-memory\]/g) ?? []).length, 1);
  const agentsAgain = fs.readFileSync(agentsMdPath, 'utf8');
  assert.equal((agentsAgain.match(/<!-- >>> smarter-memory \(managed\) >>> -->/g) ?? []).length, 1);

  const status = installStatus(cfg);
  assert.equal(status.hooksInstalled, true);
  assert.equal(status.mcpConfigured, true);
  assert.equal(status.agentsMdInstalled, true);
  assert.equal(status.hookEvents.length, 1);
  assert.deepEqual(status.hookEvents, ['SessionStart']);

  // uninstall restores the exact prior data
  const un = uninstall(cfg);
  assert.equal(un.hooksRemoved, 1);
  assert.equal(un.hooksFileDeleted, false);
  assert.equal(un.configBlockRemoved, true);
  assert.equal(un.configFileDeleted, false);
  assert.equal(un.agentsMdRemoved, true);
  assert.equal(un.agentsMdFileDeleted, false);
  assert.equal(un.manifestRemoved, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), originalHooks);
  assert.equal(fs.readFileSync(configPath, 'utf8').trimEnd(), originalConfig.trimEnd());
  assert.equal(fs.readFileSync(agentsMdPath, 'utf8').trimEnd(), originalAgents.trimEnd());
  assert.equal(installStatus(cfg).hooksInstalled, false);
  assert.equal(installStatus(cfg).agentsMdInstalled, false);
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
  const agentsMdPath = path.join(sb.codexHome, 'AGENTS.md');
  assert.equal(fs.existsSync(hooksPath), false);
  assert.equal(fs.existsSync(configPath), false);
  assert.equal(fs.existsSync(agentsMdPath), false);

  install(cfg);
  assert.equal(fs.existsSync(hooksPath), true);
  assert.equal(fs.existsSync(configPath), true);
  assert.equal(fs.existsSync(agentsMdPath), true);

  const un = uninstall(cfg);
  assert.equal(un.hooksRemoved, 1);
  assert.equal(un.hooksFileDeleted, true);
  assert.equal(un.configBlockRemoved, true);
  assert.equal(un.configFileDeleted, true);
  assert.equal(un.agentsMdRemoved, true);
  assert.equal(un.agentsMdFileDeleted, true);
  assert.equal(un.skillRemoved, true);
  assert.equal(un.skills.length, 1);
  assert.ok(un.skills.every((s) => s.removed), 'bundled skill removed');
  assert.equal(fs.existsSync(path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md')), false);
  assert.equal(
    fs.existsSync(path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'references', 'onboarding.md')),
    false,
  );
  assert.equal(fs.existsSync(hooksPath), false);
  assert.equal(fs.existsSync(configPath), false);
  assert.equal(fs.existsSync(agentsMdPath), false);
  assert.equal(fs.existsSync(cfg.manifestPath), false);
  cleanupSandbox(sb);
});

test('installer: respects noAgentsMd flag', () => {
  const sb = makeSandbox('installer-no-agents');
  const cfg = getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
  const res = install(cfg, { noAgentsMd: true });
  assert.equal(res.agentsMdUpdated, false);
  assert.equal(fs.existsSync(path.join(sb.codexHome, 'AGENTS.md')), false);
  uninstall(cfg);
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
