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
  readSkillBundle,
  readSkillSource,
  skillBundleRelPaths,
  skillTargetPath,
  uninstall,
} from '../src/installer';
import { sha256 } from '../src/util';

function cfgFor(sb: ReturnType<typeof makeSandbox>) {
  return getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
}

test('skill: install writes the single bundled Codex skill with nested references; status/doctor see them', async () => {
  const sb = makeSandbox('skill-fresh');
  const cfg = cfgFor(sb);
  assert.deepEqual([...BUNDLED_SKILL_NAMES], ['smarter-memory']);
  const usageSrc = readSkillSource('smarter-memory');
  assert.match(usageSrc ?? '', /^---\r?\nname: smarter-memory\r?\ndescription: /, 'skill has required frontmatter');
  assert.match(usageSrc!, /references\/onboarding\.md/);
  assert.match(usageSrc!, /references\/configuration\.md/);
  assert.match(usageSrc!, /references\/memory\.md/);
  assert.match(usageSrc!, /references\/troubleshooting\.md/);
  assert.match(usageSrc!, /memory_add/);
  assert.match(usageSrc!, /setup/);
  const rels = skillBundleRelPaths('smarter-memory');
  assert.deepEqual(rels, [
    'SKILL.md',
    'references/configuration.md',
    'references/memory.md',
    'references/onboarding.md',
    'references/troubleshooting.md',
  ]);
  const bundle = readSkillBundle('smarter-memory');
  assert.equal(bundle.length, rels.length);

  const usageTarget = skillTargetPath(cfg);
  assert.equal(usageTarget, path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md'));
  assert.equal(installStatus(cfg).skillInstalled, false);

  const res = install(cfg);
  assert.equal(res.skillPath, usageTarget);
  assert.equal(res.skillInstalled, true);
  assert.equal(res.skillExisted, false);
  assert.deepEqual(
    res.skills.map((s) => [s.name, s.path, s.installed, s.existed]),
    [['smarter-memory', usageTarget, true, false]],
  );
  assert.ok(res.skills[0].files?.includes(usageTarget));
  assert.ok(res.skills[0].files?.some((p) => p.endsWith(path.join('references', 'onboarding.md'))));
  for (const file of bundle) {
    assert.equal(fs.readFileSync(path.join(path.dirname(usageTarget), file.relPath), 'utf8'), file.content);
  }

  const status = installStatus(cfg);
  assert.equal(status.skillInstalled, true);
  assert.equal(status.skillPath, usageTarget);
  assert.deepEqual(
    status.skills.map((s) => [s.name, s.installed]),
    [['smarter-memory', true]],
  );

  const checks = await collectDoctorChecks(cfg, { probeDaemon: false });
  const skillCheck = checks.find((c) => c.name === 'skill');
  assert.equal(skillCheck?.status, 'PASS');
  assert.match(skillCheck?.detail ?? '', /Codex skill installed at/);
  assert.ok((skillCheck?.detail ?? '').includes(usageTarget));

  // missing nested reference downgrades doctor skill check to WARN and names the file
  const missingRef = path.join(path.dirname(usageTarget), 'references', 'troubleshooting.md');
  fs.rmSync(missingRef);
  const partialChecks = await collectDoctorChecks(cfg, { probeDaemon: false });
  const partialSkill = partialChecks.find((c) => c.name === 'skill');
  assert.equal(partialSkill?.status, 'WARN');
  assert.match(partialSkill?.detail ?? '', /not installed or incomplete:/);
  assert.ok((partialSkill?.detail ?? '').includes(missingRef));
  assert.equal(installStatus(cfg).skillInstalled, false);

  // reinstall restores the missing reference and is idempotent
  const again = install(cfg);
  assert.equal(again.skillExisted, false);
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.skills.length, 1);
  assert.equal(manifest.skillExisted, false);
  assert.equal(manifest.skillBeforeContent, null);
  assert.equal(manifest.skills[0].files.length, rels.length);
  assert.equal(manifest.skills[0].installedHash, manifest.skillInstalledHash);
  assert.equal(fs.existsSync(missingRef), true);

  const un = uninstall(cfg);
  assert.equal(un.skillRemoved, true);
  assert.equal(un.skillRestored, false);
  assert.deepEqual(
    un.skills.map((s) => [s.name, s.removed, s.restored, s.preserved]),
    [['smarter-memory', true, false, false]],
  );
  for (const rel of rels) {
    assert.equal(fs.existsSync(path.join(path.dirname(usageTarget), rel)), false, `${rel} removed`);
  }
  assert.equal(fs.existsSync(path.join(sb.root, 'agents', 'skills')), false, 'empty skills root cleaned up');
  assert.equal(installStatus(cfg).skillInstalled, false);
  cleanupSandbox(sb);
});

test('skill: install backs up pre-existing user skill files and uninstall restores each exactly', () => {
  const sb = makeSandbox('skill-existing');
  const cfg = cfgFor(sb);
  const usageTarget = skillTargetPath(cfg, {}, 'smarter-memory');
  const originalUsage = '---\nname: smarter-memory\ndescription: my custom skill\n---\n\nMy custom instructions.\n';
  const originalRef = '# Custom onboarding reference\n\nKeep my notes.\n';
  fs.mkdirSync(path.join(path.dirname(usageTarget), 'references'), { recursive: true });
  fs.writeFileSync(usageTarget, originalUsage);
  fs.writeFileSync(path.join(path.dirname(usageTarget), 'references', 'onboarding.md'), originalRef);

  const res = install(cfg);
  assert.equal(res.skillExisted, true);
  assert.deepEqual(
    res.skills.map((s) => [s.name, s.existed]),
    [['smarter-memory', true]],
  );
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), readSkillSource('smarter-memory'));
  assert.equal(
    fs.readFileSync(path.join(path.dirname(usageTarget), 'references', 'onboarding.md'), 'utf8'),
    readSkillBundle('smarter-memory').find((f) => f.relPath === 'references/onboarding.md')!.content,
  );
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  const files = manifest.skills[0].files as Array<{ relPath: string; existed: boolean; beforeContent: string | null }>;
  assert.equal(files.find((f) => f.relPath === 'SKILL.md')?.beforeContent, originalUsage);
  assert.equal(files.find((f) => f.relPath === 'references/onboarding.md')?.beforeContent, originalRef);
  assert.equal(manifest.skillBeforeContent, originalUsage);

  const un = uninstall(cfg);
  assert.equal(un.skillRestored, true);
  assert.equal(un.skillRemoved, false);
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), originalUsage);
  assert.equal(fs.readFileSync(path.join(path.dirname(usageTarget), 'references', 'onboarding.md'), 'utf8'), originalRef);
  assert.equal(fs.existsSync(path.join(path.dirname(usageTarget), 'references', 'configuration.md')), false);
  cleanupSandbox(sb);
});

test('skill: dry-run previews bundle files without writing; edited file is preserved by uninstall', () => {
  const sb = makeSandbox('skill-edit');
  const cfg = cfgFor(sb);
  const usageTarget = skillTargetPath(cfg, {}, 'smarter-memory');
  const dry = install(cfg, { dryRun: true });
  assert.equal(dry.skillPath, usageTarget);
  assert.equal(dry.preview?.skillPath, usageTarget);
  assert.ok(dry.preview?.skillContent?.includes('name: smarter-memory'));
  assert.deepEqual((dry.preview?.skills ?? []).map((s) => s.name), ['smarter-memory']);
  assert.ok(
    dry.preview?.skills?.[0].files?.some((p) => p.endsWith(path.join('references', 'memory.md'))),
    'preview lists nested reference targets',
  );
  assert.equal(fs.existsSync(path.dirname(usageTarget)), false);
  assert.equal(fs.existsSync(cfg.manifestPath), false);

  install(cfg);
  const memoryRef = path.join(path.dirname(usageTarget), 'references', 'memory.md');
  fs.appendFileSync(memoryRef, '\n# local user tweak\n');
  const edited = fs.readFileSync(memoryRef, 'utf8');
  const un = uninstall(cfg);
  assert.equal(un.skillRemoved, true, 'unmodified managed files removed');
  assert.equal(un.skillRestored, false);
  assert.equal(un.skills[0].preserved, true);
  assert.equal(un.skills[0].files?.find((f) => f.relPath === 'references/memory.md')?.preserved, true);
  assert.equal(fs.existsSync(usageTarget), false);
  assert.equal(fs.existsSync(memoryRef), true);
  assert.equal(fs.readFileSync(memoryRef, 'utf8'), edited, 'user edits are never discarded by uninstall');
  cleanupSandbox(sb);
});

test('skill: legacy single-skill manifest (v0.2.0) is migrated on reinstall and restored on uninstall', () => {
  const sb = makeSandbox('skill-legacy');
  const cfg = cfgFor(sb);
  const usageTarget = skillTargetPath(cfg, {}, 'smarter-memory');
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
    skillInstalledHash: sha256(legacyContent),
  };
  fs.mkdirSync(path.dirname(cfg.manifestPath), { recursive: true });
  fs.writeFileSync(cfg.manifestPath, JSON.stringify(legacyManifest, null, 2));

  // status sees the old managed SKILL.md, but not the new nested references yet
  const before = installStatus(cfg);
  assert.equal(before.skills.find((s) => s.name === 'smarter-memory')?.installed, false);

  const res = install(cfg);
  assert.equal(res.skills.find((s) => s.name === 'smarter-memory')?.existed, true, 'legacy backup preserved');
  const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
  assert.equal(manifest.skills.length, 1);
  assert.equal(manifest.skills[0].beforeContent, originalUsage);
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), readSkillSource('smarter-memory'));
  assert.equal(fs.existsSync(skillTargetPath(cfg, {}, 'smarter-memory', 'references/onboarding.md')), true);

  const un = uninstall(cfg);
  assert.equal(un.skills.find((s) => s.name === 'smarter-memory')?.restored, true);
  assert.equal(fs.readFileSync(usageTarget, 'utf8'), originalUsage);
  assert.equal(fs.existsSync(skillTargetPath(cfg, {}, 'smarter-memory', 'references/onboarding.md')), false);
  cleanupSandbox(sb);
});
