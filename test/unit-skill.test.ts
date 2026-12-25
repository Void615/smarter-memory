import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupSandbox, makeSandbox } from './helpers';
import { getConfig } from '../src/config';
import { collectDoctorChecks } from '../src/doctor';
import { install, installStatus, readSkillSource, skillTargetPath, uninstall } from '../src/installer';

function cfgFor(sb: ReturnType<typeof makeSandbox>) {
  return getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
}

test('skill: install writes bundled Codex SKILL.md with valid frontmatter and status/doctor see it', async () => {
  const sb = makeSandbox('skill-fresh');
  const cfg = cfgFor(sb);
  const src = readSkillSource();
  assert.ok(src && src.startsWith('---\nname: smarter-memory\ndescription: '), 'bundled skill has required frontmatter');
  const target = skillTargetPath(cfg);
  assert.equal(target, path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md'));
  assert.equal(installStatus(cfg).skillInstalled, false);

  const res = install(cfg);
  assert.equal(res.skillPath, target);
  assert.equal(res.skillInstalled, true);
  assert.equal(res.skillExisted, false);
  assert.equal(fs.readFileSync(target, 'utf8'), src);
  const status = installStatus(cfg);
  assert.equal(status.skillInstalled, true);
  assert.equal(status.skillPath, target);
  const checks = await collectDoctorChecks(cfg, { probeDaemon: false });
  const skillCheck = checks.find((c) => c.name === 'skill');
  assert.equal(skillCheck?.status, 'PASS');
  assert.match(skillCheck?.detail ?? '', /Codex skill installed at/);

  // idempotent reinstall must not treat our own managed file as a pre-existing user skill
  const again = install(cfg);
  assert.equal(again.skillExisted, false);
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.skillExisted, false);
  assert.equal(manifest.skillBeforeContent, null);
  assert.equal(manifest.skillInstalledHash, manifest.skillInstalledHash);

  const un = uninstall(cfg);
  assert.equal(un.skillRemoved, true);
  assert.equal(un.skillRestored, false);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(path.dirname(target)), false, 'empty skill dir cleaned up');
  assert.equal(installStatus(cfg).skillInstalled, false);
  cleanupSandbox(sb);
});

test('skill: install backs up a pre-existing user skill and uninstall restores it exactly', () => {
  const sb = makeSandbox('skill-existing');
  const cfg = cfgFor(sb);
  const target = skillTargetPath(cfg);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const original = '---\nname: smarter-memory\ndescription: my custom skill\n---\n\nMy custom instructions.\n';
  fs.writeFileSync(target, original);

  const res = install(cfg);
  assert.equal(res.skillExisted, true);
  assert.equal(fs.readFileSync(target, 'utf8'), readSkillSource());
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.skillBeforeContent, original);

  const un = uninstall(cfg);
  assert.equal(un.skillRestored, true);
  assert.equal(un.skillRemoved, false);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  cleanupSandbox(sb);
});

test('skill: dry-run previews skill without writing; edited skill is preserved by uninstall', () => {
  const sb = makeSandbox('skill-edit');
  const cfg = cfgFor(sb);
  const target = skillTargetPath(cfg);
  const dry = install(cfg, { dryRun: true });
  assert.equal(dry.skillPath, target);
  assert.equal(dry.preview?.skillPath, target);
  assert.ok(dry.preview?.skillContent?.includes('name: smarter-memory'));
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(cfg.manifestPath), false);

  install(cfg);
  fs.appendFileSync(target, '\n# local user tweak\n');
  const edited = fs.readFileSync(target, 'utf8');
  const un = uninstall(cfg);
  assert.equal(un.skillRemoved, false);
  assert.equal(un.skillRestored, false);
  assert.equal(fs.readFileSync(target, 'utf8'), edited, 'user edits are never discarded by uninstall');
  cleanupSandbox(sb);
});
