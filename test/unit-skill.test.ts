import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupSandbox, makeSandbox } from './helpers';
import { getConfig } from '../src/config';
import { collectDoctorChecks } from '../src/doctor';
import {
  BUNDLED_SKILL_NAMES,
  install,
  installStatus,
  readSkillSource,
  skillTargetPath,
  uninstall,
} from '../src/installer';

function cfgFor(sb: ReturnType<typeof makeSandbox>) {
  return getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
}

test('skill: install writes both bundled Codex skills (usage + ops) with valid frontmatter; status/doctor see them', async () => {
  const sb = makeSandbox('skill-fresh');
  const cfg = cfgFor(sb);
  assert.deepEqual([...BUNDLED_SKILL_NAMES], ['smarter-memory', 'smarter-memory-ops']);
  const usageSrc = readSkillSource('smarter-memory');
  const opsSrc = readSkillSource('smarter-memory-ops');
  assert.match(usageSrc ?? '', /^---\r?\nname: smarter-memory\r?\ndescription: /, 'usage skill has required frontmatter');
  assert.match(opsSrc ?? '', /^---\r?\nname: smarter-memory-ops\r?\ndescription: /, 'ops skill has required frontmatter');
  // usage skill points to ops skill; ops skill does not duplicate the recall tool workflow
  assert.match(usageSrc!, /smarter-memory-ops/);
  assert.match(opsSrc!, /smarter-memory skill/);
  assert.match(usageSrc!, /memory_add/);
  assert.match(opsSrc!, /memory_add/);
  // ops skill includes zero-to-ready SOP covering both npm install and git clone paths + Antigravity
  assert.match(opsSrc!, /npm install -g smarter-memory/);
  assert.match(opsSrc!, /git clone/);
  assert.match(opsSrc!, /--target antigravity/);

  const usageTarget = skillTargetPath(cfg);
  const opsTarget = skillTargetPath(cfg, {}, 'smarter-memory-ops');
  assert.equal(usageTarget, path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md'));
  assert.equal(opsTarget, path.join(sb.root, 'agents', 'skills', 'smarter-memory-ops', 'SKILL.md'));
  assert.equal(installStatus(cfg).skillInstalled, false);

  const res = install(cfg);
  assert.equal(res.skillPath, usageTarget);
  assert.equal(res.skillInstalled, true);
  assert.equal(res.skillExisted, false);
  assert.deepEqual(
    res.skills.map((s) => [s.name, s.path, s.installed, s.existed]),
    [
      ['smarter-memory', usageTarget, true, false],
      ['smarter-memory-ops', opsTarget, true, false],
    ],
  );
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), usageSrc);
  assert.equal(fs.readFileSync(opsTarget, 'utf8'), opsSrc);

  const status = installStatus(cfg);
  assert.equal(status.skillInstalled, true);
  assert.equal(status.skillPath, usageTarget);
  assert.deepEqual(
    status.skills.map((s) => [s.name, s.installed]),
    [
      ['smarter-memory', true],
      ['smarter-memory-ops', true],
    ],
  );

  const checks = await collectDoctorChecks(cfg, { probeDaemon: false });
  const skillCheck = checks.find((c) => c.name === 'skill');
  assert.equal(skillCheck?.status, 'PASS');
  assert.match(skillCheck?.detail ?? '', /Codex skills installed at/);
  assert.ok((skillCheck?.detail ?? '').includes(usageTarget) && (skillCheck?.detail ?? '').includes(opsTarget));

  // missing one skill downgrades doctor skill check to WARN
  fs.rmSync(path.dirname(opsTarget), { recursive: true, force: true });
  const partialChecks = await collectDoctorChecks(cfg, { probeDaemon: false });
  const partialSkill = partialChecks.find((c) => c.name === 'skill');
  assert.equal(partialSkill?.status, 'WARN');
  assert.match(partialSkill?.detail ?? '', /not installed:/);
  assert.equal(installStatus(cfg).skillInstalled, false);

  // reinstall restores the missing skill and is idempotent
  const again = install(cfg);
  assert.equal(again.skillExisted, false);
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.skills.length, 2);
  assert.equal(manifest.skillExisted, false);
  assert.equal(manifest.skillBeforeContent, null);
  assert.equal(manifest.skills[0].installedHash, manifest.skillInstalledHash);
  assert.equal(fs.existsSync(opsTarget), true);

  const un = uninstall(cfg);
  assert.equal(un.skillRemoved, true);
  assert.equal(un.skillRestored, false);
  assert.deepEqual(
    un.skills.map((s) => [s.name, s.removed, s.restored, s.preserved]),
    [
      ['smarter-memory', true, false, false],
      ['smarter-memory-ops', true, false, false],
    ],
  );
  assert.equal(fs.existsSync(usageTarget), false);
  assert.equal(fs.existsSync(opsTarget), false);
  assert.equal(fs.existsSync(path.join(sb.root, 'agents', 'skills')), false, 'empty skills root cleaned up');
  assert.equal(installStatus(cfg).skillInstalled, false);
  cleanupSandbox(sb);
});

test('skill: install backs up pre-existing user skills and uninstall restores each exactly', () => {
  const sb = makeSandbox('skill-existing');
  const cfg = cfgFor(sb);
  const usageTarget = skillTargetPath(cfg, {}, 'smarter-memory');
  const opsTarget = skillTargetPath(cfg, {}, 'smarter-memory-ops');
  fs.mkdirSync(path.dirname(usageTarget), { recursive: true });
  const originalUsage = '---\nname: smarter-memory\ndescription: my custom skill\n---\n\nMy custom instructions.\n';
  fs.writeFileSync(usageTarget, originalUsage);

  const res = install(cfg);
  assert.equal(res.skillExisted, true);
  assert.deepEqual(
    res.skills.map((s) => [s.name, s.existed]),
    [
      ['smarter-memory', true],
      ['smarter-memory-ops', false],
    ],
  );
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), readSkillSource('smarter-memory'));
  assert.equal(fs.readFileSync(opsTarget, 'utf8'), readSkillSource('smarter-memory-ops'));
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.skills[0].beforeContent, originalUsage);
  assert.equal(manifest.skillBeforeContent, originalUsage);

  const un = uninstall(cfg);
  assert.equal(un.skillRestored, true);
  assert.equal(un.skillRemoved, false);
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), originalUsage);
  assert.equal(fs.existsSync(opsTarget), false);
  cleanupSandbox(sb);
});

test('skill: dry-run previews both skills without writing; edited skill is preserved by uninstall', () => {
  const sb = makeSandbox('skill-edit');
  const cfg = cfgFor(sb);
  const usageTarget = skillTargetPath(cfg, {}, 'smarter-memory');
  const opsTarget = skillTargetPath(cfg, {}, 'smarter-memory-ops');
  const dry = install(cfg, { dryRun: true });
  assert.equal(dry.skillPath, usageTarget);
  assert.equal(dry.preview?.skillPath, usageTarget);
  assert.ok(dry.preview?.skillContent?.includes('name: smarter-memory'));
  assert.deepEqual((dry.preview?.skills ?? []).map((s) => s.name), ['smarter-memory', 'smarter-memory-ops']);
  assert.ok(dry.preview?.skills?.some((s) => s.path === opsTarget && s.content.includes('name: smarter-memory-ops')));
  assert.equal(fs.existsSync(usageTarget), false);
  assert.equal(fs.existsSync(opsTarget), false);
  assert.equal(fs.existsSync(cfg.manifestPath), false);

  install(cfg);
  fs.appendFileSync(opsTarget, '\n# local user tweak\n');
  const edited = fs.readFileSync(opsTarget, 'utf8');
  const un = uninstall(cfg);
  assert.equal(un.skillRemoved, true, 'primary usage skill removed');
  assert.deepEqual(
    un.skills.map((s) => [s.name, s.removed, s.preserved]),
    [
      ['smarter-memory', true, false],
      ['smarter-memory-ops', false, true],
    ],
  );
  assert.equal(fs.existsSync(usageTarget), false);
  assert.equal(fs.readFileSync(opsTarget, 'utf8'), edited, 'user edits are never discarded by uninstall');
  cleanupSandbox(sb);
});

test('skill: legacy single-skill manifest (v0.2.0) is migrated on reinstall and restored on uninstall', () => {
  const sb = makeSandbox('skill-legacy');
  const cfg = cfgFor(sb);
  const usageTarget = skillTargetPath(cfg, {}, 'smarter-memory');
  const opsTarget = skillTargetPath(cfg, {}, 'smarter-memory-ops');
  fs.mkdirSync(path.dirname(usageTarget), { recursive: true });
  const originalUsage = '---\nname: smarter-memory\ndescription: legacy user file\n---\n\nlegacy\n';
  const legacyContent = '---\nname: smarter-memory\ndescription: old managed\n---\n\n<!-- smarter-memory-managed-skill -->\n';
  fs.writeFileSync(usageTarget, legacyContent);
  const legacyManifest = {
    version: '0.2.0',
    codexHome: sb.codexHome,
    hooksPath: path.join(sb.codexHome, 'hooks.json'),
    configPath: path.join(sb.codexHome, 'config.toml'),
    hookJs: '',
    mcpJs: '',
    hooksExisted: false,
    hookEventsBefore: [],
    configExisted: false,
    configBeforeHash: null,
    installedAt: 1,
    skillPath: usageTarget,
    skillExisted: true,
    skillBeforeContent: originalUsage,
    skillInstalledHash: 'stale-hash',
  };
  fs.mkdirSync(path.dirname(cfg.manifestPath), { recursive: true });
  fs.writeFileSync(cfg.manifestPath, JSON.stringify(legacyManifest, null, 2));

  // status sees the usage skill (managed) but not the ops skill yet
  const before = installStatus(cfg);
  assert.equal(before.skills.find((s) => s.name === 'smarter-memory')?.installed, true);
  assert.equal(before.skills.find((s) => s.name === 'smarter-memory-ops')?.installed, false);

  const res = install(cfg);
  assert.equal(res.skills.find((s) => s.name === 'smarter-memory')?.existed, true, 'legacy backup preserved');
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.skills.length, 2);
  assert.equal(manifest.skills[0].beforeContent, originalUsage);
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), readSkillSource('smarter-memory'));
  assert.equal(fs.existsSync(opsTarget), true);

  const un = uninstall(cfg);
  assert.equal(un.skills.find((s) => s.name === 'smarter-memory')?.restored, true);
  assert.equal(un.skills.find((s) => s.name === 'smarter-memory-ops')?.removed, true);
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), originalUsage);
  cleanupSandbox(sb);
});
