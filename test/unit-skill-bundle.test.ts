import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { antigravityPluginDir } from '../src/adapters/antigravity';
import { claudePluginDir } from '../src/adapters/claude';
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
import { sourceKeyFor } from '../src/discovery';
import { applySetup, buildSetupOptions, planSetup, SetupError } from '../src/setup';
import { runSetupCli } from '../src/setup-cli';
import type { HarnessModules, SetupDraft } from '../src/types';
import { canonicalPath, sha256 } from '../src/util';
import {
  cleanupSandbox,
  makeSandbox,
  stopDaemon,
  writeJsonl,
  writeSession,
  type Sandbox,
} from './helpers';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SKILL_SOURCE_DIR = path.join(REPO_ROOT, 'skills', 'smarter-memory');
const REFERENCE_RELS = [
  'references/configuration.md',
  'references/memory.md',
  'references/onboarding.md',
  'references/troubleshooting.md',
];

function cfgFor(sb: Sandbox) {
  const projectDir = path.join(sb.projectDir, '.smemory');
  const runtimeDir = path.join(projectDir, 'runtime');
  return getConfig({
    cwd: sb.projectDir,
    home: sb.home,
    settingsPath: path.join(sb.home, 'config.yaml'),
    projectRoot: sb.projectDir,
    projectDir,
    configPath: path.join(projectDir, 'config.yaml'),
    memoryMdPath: path.join(projectDir, 'MEMORY.md'),
    pinnedMdPath: path.join(projectDir, 'PINNED.md'),
    wikiDir: path.join(projectDir, 'wiki'),
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    dbPath: path.join(projectDir, 'memory.db'),
    runtimeDir,
    spoolDir: path.join(runtimeDir, 'spool'),
    socketPath: sb.socketPath,
    pidPath: path.join(runtimeDir, 'daemon.pid'),
    logPath: path.join(runtimeDir, 'daemon.log'),
    disableFlagPath: path.join(sb.home, 'disabled'),
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
    dreamAuto: false,
  });
}

function walkFiles(dir: string, base = dir, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function listSkillNames(parent: string): string[] {
  if (!fs.existsSync(parent)) return [];
  return fs
    .readdirSync(parent, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.set(full, '<dir>');
        walk(full);
      } else if (entry.isFile()) {
        try {
          out.set(full, sha256(fs.readFileSync(full)));
        } catch {
          out.set(full, '<unreadable>');
        }
      }
    }
  };
  walk(root);
  return out;
}

function diffPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => before.get(key) !== after.get(key)).sort();
}

function capture() {
  let stdout = '';
  let stderr = '';
  return {
    stdout: () => stdout,
    stderr: () => stderr,
    opts: {
      json: true,
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
    },
  };
}

function setEnv(values: Record<string, string | undefined>): () => void {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    prev.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function sandboxEnv(sb: Sandbox, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(Object.fromEntries(
      Object.entries(sb.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ) as Record<string, string>),
    SMARTER_MEMORY_DREAM_AUTO: 'false',
    SM_TEST_BUNDLE_KEY: 'sk-test-skill-bundle',
    ...extra,
  };
}

function writeClaudeSession(sb: Sandbox, id: string, cwd: string, mtimeMs: number, text: string): string {
  const dir = path.join(sb.claudeHome, 'projects', '-shop');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  writeJsonl(file, [
    {
      timestamp: new Date(mtimeMs - 1000).toISOString(),
      type: 'user',
      sessionId: id,
      cwd,
      uuid: `${id}-u`,
      message: { role: 'user', content: text },
    },
    {
      timestamp: new Date(mtimeMs).toISOString(),
      type: 'assistant',
      sessionId: id,
      cwd,
      uuid: `${id}-a`,
      message: { role: 'assistant', content: `已确认：${text}` },
    },
  ]);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

function touch(file: string, ms: number): void {
  fs.utimesSync(file, new Date(ms), new Date(ms));
}

function allModules(): Record<'codex' | 'claude' | 'antigravity', HarnessModules> {
  const on = (): HarnessModules => ({ guidance: true, mcp: true, hook: true, dreaming: true, skill: true });
  return { codex: on(), claude: on(), antigravity: on() };
}

function seedReplayFixture(sb: Sandbox, now: number): void {
  const codexIds = ['shared-1', 'cx-2', 'cx-3', 'cx-4', 'cx-5', 'cx-6'];
  codexIds.forEach((id, idx) => {
    const file = writeSession(sb, {
      id,
      cwd: sb.projectDir,
      user: `约定：${id} 必须保留流式导出规则`,
      assistant: `已确认 ${id} 并修改 src/${id}.ts`,
      commands: [{ cmd: 'npm test', output: 'Tests: 2 passed', exit: 0 }],
      files: [`src/${id}.ts`],
    });
    touch(file, now - (idx + 1) * 60_000);
  });
  ['shared-1', 'cl-2'].forEach((id, idx) => {
    writeClaudeSession(sb, id, sb.projectDir, now - (idx + 1) * 90_000, `约定：claude-${id} 必须记录`);
  });
  fs.mkdirSync(path.join(sb.projectDir, '.git'), { recursive: true });
}

function replayDraft(): SetupDraft {
  return {
    sources: ['codex', 'claude'],
    provider: {
      kind: 'api',
      baseUrl: 'http://127.0.0.1:9/v1',
      model: 'chosen',
      keyEnv: 'SM_TEST_BUNDLE_KEY',
    },
    modules: allModules(),
    autoEnable: true,
    windowDays: 7,
    coldStart: { mode: 'recent', limit: 5 },
    ignoreGit: true,
    overrides: {},
  };
}

function normalizeApply(value: unknown, root: string): any {
  const escapedRoot = JSON.stringify(root).slice(1, -1);
  let text = JSON.stringify(value)
    .split(escapedRoot)
    .join('<ROOT>')
    .replace(/itm_[0-9a-f]+/g, 'itm_*')
    .replace(/p_[0-9a-f]{10}/g, 'p_*');
  const parsed = JSON.parse(text);
  const scrub = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) scrub(item);
      return;
    }
    if ('duration_ms' in node) node.duration_ms = 0;
    for (const v of Object.values(node)) scrub(v);
  };
  scrub(parsed);
  const sortRetrieval = (retrieval: any) => {
    if (retrieval && Array.isArray(retrieval.samples)) {
      retrieval.samples.sort(
        (a: any, b: any) =>
          String(a.page).localeCompare(String(b.page)) || String(a.title).localeCompare(String(b.title)),
      );
      if (retrieval.suggested_question) retrieval.suggested_question = '<SUGGESTED>';
    }
  };
  sortRetrieval(parsed?.verification?.retrieval);
  for (const target of parsed?.verification?.targets ?? []) sortRetrieval(target.retrieval);
  const nextSteps = parsed?.verification?.next_steps;
  if (Array.isArray(nextSteps)) {
    parsed.verification.next_steps = nextSteps.map((step: string) =>
      String(step).startsWith('可向 Agent 提问验证记忆：') ? '<SUGGESTED>' : step,
    );
  }
  return parsed;
}

// --------------------------------------------------------------------------- tests

test('skill bundle: single routed entry with complete references installed on all three hosts', async () => {
  assert.deepEqual([...BUNDLED_SKILL_NAMES], ['smarter-memory']);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'skills', 'smarter-memory-ops')), false, 'old ops skill dir removed');

  const bundleRels = walkFiles(SKILL_SOURCE_DIR);
  for (const rel of ['SKILL.md', ...REFERENCE_RELS]) {
    assert.ok(bundleRels.includes(rel), `source bundle includes ${rel}`);
    assert.ok(fs.statSync(path.join(SKILL_SOURCE_DIR, rel)).size > 200, `${rel} has real content`);
  }

  const skillDoc = readSkillSource('smarter-memory') ?? '';
  assert.match(skillDoc, /^---\r?\nname: smarter-memory\r?\ndescription: /);
  assert.match(skillDoc, /references\/onboarding\.md/);
  assert.match(skillDoc, /references\/configuration\.md/);
  assert.match(skillDoc, /references\/memory\.md/);
  assert.match(skillDoc, /references\/troubleshooting\.md/);
  assert.match(skillDoc, /未安装|安装 CLI|setup/);
  assert.match(skillDoc, /memory_add|memory_edit/);

  const onboarding = fs.readFileSync(path.join(SKILL_SOURCE_DIR, 'references/onboarding.md'), 'utf8');
  assert.match(onboarding, /npm install -g smarter-memory@alpha/);
  assert.match(onboarding, /latest.*旧版|旧版.*latest/);
  assert.match(onboarding, /overrides\[sourceKey\]/);
  assert.match(onboarding, /plan\.targets/);
  assert.match(onboarding, /git clone/);
  assert.match(onboarding, /setup options/);
  assert.match(onboarding, /setup inspect/);
  assert.match(onboarding, /setup check/);
  assert.match(onboarding, /setup plan/);
  assert.match(onboarding, /setup apply/);
  assert.match(onboarding, /--json/);
  assert.match(onboarding, /confirm/);
  assert.match(onboarding, /取消/);
  assert.match(onboarding, /授权/);

  const configuration = fs.readFileSync(path.join(SKILL_SOURCE_DIR, 'references/configuration.md'), 'utf8');
  assert.match(configuration, /config\.yaml/);
  assert.match(configuration, /provider/);
  assert.match(configuration, /keyEnv/);
  assert.match(configuration, /sources/);
  assert.match(configuration, /modules/);
  assert.match(configuration, /Dreaming/i);

  const memory = fs.readFileSync(path.join(SKILL_SOURCE_DIR, 'references/memory.md'), 'utf8');
  assert.match(memory, /memory_pages/);
  assert.match(memory, /memory_search/);
  assert.match(memory, /memory_add/);
  assert.match(memory, /memory_edit/);
  assert.match(memory, /protection/);
  assert.match(memory, /CLI/);
  assert.match(memory, /人工编辑/);
  assert.match(memory, /不要用 CLI.*edit.*(纠偏|替代)/);

  const troubleshooting = fs.readFileSync(path.join(SKILL_SOURCE_DIR, 'references/troubleshooting.md'), 'utf8');
  assert.match(troubleshooting, /doctor/);
  assert.match(troubleshooting, /setup inspect/);
  assert.match(troubleshooting, /setup check/);
  assert.match(troubleshooting, /uninstall/);
  assert.match(troubleshooting, /daemon/);
  assert.match(troubleshooting, /hooks/);
  assert.match(troubleshooting, /MCP|mcp/);
  assert.match(troubleshooting, /skill/i);

  const packageJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(packageJson.files.includes('skills'), 'npm package includes the skills directory');

  const sb = makeSandbox('skill-bundle-hosts');
  try {
    const cfg = cfgFor(sb);
    const res = install(cfg, { target: 'all' });
    assert.deepEqual(res.skills.map((s) => s.name), ['smarter-memory']);
    assert.equal(res.skillInstalled, true);
    assert.equal(res.skillPath, skillTargetPath(cfg));

    const codexSkillDir = path.dirname(skillTargetPath(cfg));
    const claudeSkillDir = path.join(claudePluginDir(sb.claudeHome), 'skills', 'smarter-memory');
    const agySkillDir = path.join(antigravityPluginDir(sb.geminiHome), 'skills', 'smarter-memory');
    const installedSkillNames = [
      ...new Set([
        ...listSkillNames(cfg.skillsDir),
        ...listSkillNames(path.join(claudePluginDir(sb.claudeHome), 'skills')),
        ...listSkillNames(path.join(antigravityPluginDir(sb.geminiHome), 'skills')),
      ]),
    ].sort();
    assert.deepEqual(installedSkillNames, ['smarter-memory']);
    assert.deepEqual(listSkillNames(cfg.skillsDir), ['smarter-memory']);
    assert.deepEqual(listSkillNames(path.join(claudePluginDir(sb.claudeHome), 'skills')), ['smarter-memory']);
    assert.deepEqual(listSkillNames(path.join(antigravityPluginDir(sb.geminiHome), 'skills')), ['smarter-memory']);
    for (const dir of [codexSkillDir, claudeSkillDir, agySkillDir]) {
      assert.deepEqual(walkFiles(dir), bundleRels, `nested bundle complete under ${dir}`);
      for (const rel of bundleRels) {
        assert.equal(
          fs.readFileSync(path.join(dir, rel), 'utf8'),
          fs.readFileSync(path.join(SKILL_SOURCE_DIR, rel), 'utf8'),
          `${rel} matches source under ${dir}`,
        );
      }
    }

    const status = installStatus(cfg);
    assert.equal(status.skillInstalled, true);
    assert.deepEqual(status.skills.map((s) => [s.name, s.installed]), [['smarter-memory', true]]);
    assert.equal(status.claude.installed, true);
    assert.deepEqual(status.claude.missingFiles, []);
    assert.equal(status.antigravity.installed, true);
    assert.deepEqual(status.antigravity.missingFiles, []);

    const checks = await collectDoctorChecks(cfg, { probeDaemon: false });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    assert.equal(byName.skill?.status, 'PASS');
    assert.equal(byName.claude_plugin?.status, 'PASS');
    assert.equal(byName.antigravity_plugin?.status, 'PASS');

    const options = buildSetupOptions(cfg);
    const skillOption = options.modules.find((m) => m.id === 'skill');
    assert.ok(skillOption);
    for (const rel of ['SKILL.md', ...REFERENCE_RELS]) {
      assert.ok(
        skillOption!.host_files.codex.includes(path.join(codexSkillDir, rel)),
        `setup options expose codex ${rel}`,
      );
      assert.ok(
        skillOption!.host_files.claude.includes(path.join(claudeSkillDir, rel)),
        `setup options expose claude ${rel}`,
      );
      assert.ok(
        skillOption!.host_files.antigravity.includes(path.join(agySkillDir, rel)),
        `setup options expose antigravity ${rel}`,
      );
    }
  } finally {
    cleanupSandbox(sb);
  }
});

test('skill bundle: manifest tracks every file, removes legacy ops, and preserves independent/edited files', async () => {
  // Legacy dual-skill manifest with unmodified managed ops skill: upgrade removes ops and records every file.
  const sb = makeSandbox('skill-bundle-legacy');
  try {
    const cfg = cfgFor(sb);
    const bundleRels = walkFiles(SKILL_SOURCE_DIR);
    const oldUsage = '---\nname: smarter-memory\ndescription: old managed\n---\n\n旧版\n<!-- smarter-memory-managed-skill -->\n';
    const oldOps = '---\nname: smarter-memory-ops\ndescription: old ops\n---\n\n运维\n<!-- smarter-memory-managed-skill -->\n';
    const oldUsagePath = skillTargetPath(cfg, {}, 'smarter-memory');
    const oldOpsPath = skillTargetPath(cfg, {}, 'smarter-memory-ops');
    fs.mkdirSync(path.dirname(oldUsagePath), { recursive: true });
    fs.mkdirSync(path.dirname(oldOpsPath), { recursive: true });
    fs.writeFileSync(oldUsagePath, oldUsage);
    fs.writeFileSync(oldOpsPath, oldOps);
    const legacyManifest = {
      version: '0.1.0-alpha.2',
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
      skills: [
        {
          name: 'smarter-memory',
          path: oldUsagePath,
          existed: false,
          beforeContent: null,
          installedHash: sha256(oldUsage),
        },
        {
          name: 'smarter-memory-ops',
          path: oldOpsPath,
          existed: false,
          beforeContent: null,
          installedHash: sha256(oldOps),
        },
      ],
      skillPath: oldUsagePath,
      skillExisted: false,
      skillBeforeContent: null,
      skillInstalledHash: sha256(oldUsage),
    };
    fs.writeFileSync(cfg.manifestPath, JSON.stringify(legacyManifest, null, 2) + '\n');

    install(cfg);
    assert.equal(fs.existsSync(oldOpsPath), false, 'legacy managed ops skill removed');
    assert.equal(fs.existsSync(path.dirname(oldOpsPath)), false, 'legacy ops skill dir pruned');
    assert.deepEqual(listSkillNames(cfg.skillsDir), ['smarter-memory']);
    const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
    assert.equal(manifest.skills.length, 1);
    assert.equal(manifest.skills[0].name, 'smarter-memory');
    assert.deepEqual(
      manifest.skills[0].files.map((f: any) => f.relPath),
      bundleRels,
      'manifest records every skill file',
    );
    assert.equal(manifest.skillPath, oldUsagePath);
    assert.equal(manifest.skillInstalledHash, manifest.skills[0].files.find((f: any) => f.relPath === 'SKILL.md').installedHash);

    // Missing nested reference downgrades status/doctor and reinstall restores it.
    const missingPath = path.join(path.dirname(oldUsagePath), 'references', 'troubleshooting.md');
    fs.rmSync(missingPath);
    assert.equal(installStatus(cfg).skillInstalled, false);
    const checks = await collectDoctorChecks(cfg, { probeDaemon: false });
    const skillCheck = checks.find((c) => c.name === 'skill');
    assert.equal(skillCheck?.status, 'WARN');
    assert.ok((skillCheck?.detail ?? '').includes(missingPath), 'doctor names the missing nested reference');
    install(cfg);
    assert.equal(fs.existsSync(missingPath), true);
    assert.equal(installStatus(cfg).skillInstalled, true);
  } finally {
    cleanupSandbox(sb);
  }

  // Independent install: every pre-existing bundle file is backed up and restored; extra user files remain.
  const sb2 = makeSandbox('skill-bundle-independent');
  try {
    const cfg = cfgFor(sb2);
    const skillDir = path.dirname(skillTargetPath(cfg));
    const originalSkill = '---\nname: smarter-memory\ndescription: my independent skill\n---\n\n独立版\n';
    const originalReference = '# 我的接入笔记\n\n独立安装的参考资料。\n';
    const extraUserFile = path.join(skillDir, 'notes', 'personal.md');
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.mkdirSync(path.dirname(extraUserFile), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), originalSkill);
    fs.writeFileSync(path.join(skillDir, 'references', 'onboarding.md'), originalReference);
    fs.writeFileSync(extraUserFile, 'keep me\n');

    const res = install(cfg);
    assert.equal(res.skillExisted, true);
    assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), readSkillSource('smarter-memory'));
    assert.equal(fs.readFileSync(extraUserFile, 'utf8'), 'keep me\n');
    const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
    const skillRec = manifest.skills[0];
    const onboardingRec = skillRec.files.find((f: any) => f.relPath === 'references/onboarding.md');
    assert.equal(onboardingRec.existed, true);
    assert.equal(onboardingRec.beforeContent, originalReference);

    const un = uninstall(cfg);
    assert.equal(un.skills[0].restored, true);
    assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), originalSkill);
    assert.equal(fs.readFileSync(path.join(skillDir, 'references', 'onboarding.md'), 'utf8'), originalReference);
    assert.equal(fs.existsSync(path.join(skillDir, 'references', 'memory.md')), false);
    assert.equal(fs.existsSync(path.join(skillDir, 'references', 'configuration.md')), false);
    assert.equal(fs.readFileSync(extraUserFile, 'utf8'), 'keep me\n');
  } finally {
    cleanupSandbox(sb2);
  }

  // User-edited installed file is preserved on uninstall; other managed files are removed.
  const sb3 = makeSandbox('skill-bundle-edited');
  try {
    const cfg = cfgFor(sb3);
    const skillDir = path.dirname(skillTargetPath(cfg));
    install(cfg, { target: 'all' });
    const codexRef = path.join(skillDir, 'references', 'memory.md');
    fs.appendFileSync(codexRef, '\n<!-- local edit -->\n');
    const editedCodex = fs.readFileSync(codexRef, 'utf8');
    const claudeRef = path.join(claudePluginDir(sb3.claudeHome), 'skills', 'smarter-memory', 'references', 'memory.md');
    fs.appendFileSync(claudeRef, '\n<!-- claude local edit -->\n');
    const editedClaude = fs.readFileSync(claudeRef, 'utf8');
    const agyRef = path.join(
      antigravityPluginDir(sb3.geminiHome),
      'skills',
      'smarter-memory',
      'references',
      'troubleshooting.md',
    );
    fs.appendFileSync(agyRef, '\n<!-- agy local edit -->\n');
    const editedAgy = fs.readFileSync(agyRef, 'utf8');

    const un = uninstall(cfg, { target: 'all' });
    assert.equal(fs.readFileSync(codexRef, 'utf8'), editedCodex);
    assert.equal(fs.existsSync(path.join(skillDir, 'SKILL.md')), false);
    assert.equal(fs.existsSync(path.join(skillDir, 'references', 'onboarding.md')), false);
    const codexUn = un.skills.find((s) => s.name === 'smarter-memory');
    assert.ok(codexUn?.preserved, 'codex reports preserved user edit');
    assert.equal(un.claude?.filesPreserved.includes(claudeRef), true);
    assert.equal(fs.readFileSync(claudeRef, 'utf8'), editedClaude);
    assert.equal(fs.existsSync(path.join(claudePluginDir(sb3.claudeHome), 'skills', 'smarter-memory', 'SKILL.md')), false);
    assert.equal(un.antigravity?.filesPreserved.includes(agyRef), true);
    assert.equal(fs.readFileSync(agyRef, 'utf8'), editedAgy);
  } finally {
    cleanupSandbox(sb3);
  }
});

test('skill bundle: standalone pre-installed Skill survives onboarding apply and uninstall exactly', async () => {
  const sb = makeSandbox('skill-bundle-preinstalled');
  const restoreEnv = setEnv({ SM_TEST_BUNDLE_KEY: 'sk-test-skill-bundle' });
  try {
    const cfg = cfgFor(sb);
    const skillDir = path.dirname(skillTargetPath(cfg));
    const copyDir = (rel = '') => {
      const src = path.join(SKILL_SOURCE_DIR, rel);
      const dest = path.join(skillDir, rel);
      fs.mkdirSync(dest, { recursive: true });
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        if (entry.isDirectory()) copyDir(path.join(rel, entry.name));
        else fs.copyFileSync(path.join(src, entry.name), path.join(dest, entry.name));
      }
    };
    copyDir();
    const before = snapshotTree(skillDir);
    assert.deepEqual(walkFiles(skillDir), walkFiles(SKILL_SOURCE_DIR));

    const draft: SetupDraft = {
      ...replayDraft(),
      sources: ['codex'],
      modules: {
        codex: { guidance: true, mcp: false, hook: false, dreaming: false, skill: true },
        claude: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false },
        antigravity: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false },
      },
      coldStart: { mode: 'skip', limit: 5 },
      ignoreGit: false,
    };
    const plan = await planSetup(cfg, { draft });
    assert.equal(plan.ready, true);
    const applied = await applySetup(cfg, { plan, confirm: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.error ?? applied.steps));
    assert.deepEqual(snapshotTree(skillDir), before, 'onboarding leaves the standalone Skill intact');

    const manifest = JSON.parse(fs.readFileSync(cfg.manifestPath, 'utf8'));
    assert.equal(manifest.skills[0].name, 'smarter-memory');
    assert.ok(manifest.skills[0].files.every((f: any) => f.existed === true), 'standalone files are backed up');

    const un = uninstall(cfg);
    assert.equal(un.skills[0].restored, true);
    assert.equal(un.skills[0].removed, false);
    assert.deepEqual(snapshotTree(skillDir), before, 'uninstall restores the standalone Skill');
  } finally {
    restoreEnv();
    cleanupSandbox(sb);
  }
});

test('skill bundle: agent flow through references/doc commands replays T11 with identical model, sources, plan, confirm and cancel', async () => {
  const sbA = makeSandbox('skill-bundle-replay-a');
  const sbB = makeSandbox('skill-bundle-replay-b');
  const baseNow = Date.now();
  seedReplayFixture(sbA, baseNow);
  seedReplayFixture(sbB, baseNow);
  const cfgA = cfgFor(sbA);
  const cfgB = cfgFor(sbB);
  const draft = replayDraft();
  const fixedNow = baseNow + 5_000;
  const realNow = Date.now;
  const restoreEnvKey = setEnv({ SM_TEST_BUNDLE_KEY: 'sk-test-skill-bundle' });
  let restoreEnvA: (() => void) | null = null;
  let restoreEnvB: (() => void) | null = null;
  try {
    // --- plan: terminal/T11 API vs agent running documented setup CLI JSON commands ---------------
    Date.now = () => fixedNow;
    const beforePreview = snapshotTree(sbA.root);
    const cliPlan = JSON.parse(JSON.stringify(await planSetup(cfgA, { draft })));

    const optionsRun = capture();
    assert.equal(await runSetupCli(cfgA, ['options'], { ...optionsRun.opts, stdinText: '' }), 0);
    const options = JSON.parse(optionsRun.stdout());
    assert.equal(options.stages.length, 7);
    assert.deepEqual(options.hosts.map((h: any) => h.id), ['codex', 'claude', 'antigravity']);

    const inspectRun = capture();
    assert.equal(
      await runSetupCli(cfgA, ['inspect'], {
        ...inspectRun.opts,
        stdinText: JSON.stringify({ sources: draft.sources }),
      }),
      0,
    );
    const inspect = JSON.parse(inspectRun.stdout());
    assert.ok(inspect.agents.some((a: any) => a.harness === 'codex' && a.counts.sessions === 6));
    assert.ok(inspect.agents.some((a: any) => a.harness === 'claude' && a.counts.sessions === 2));

    const checkRun = capture();
    assert.equal(
      await runSetupCli(cfgA, ['check'], { ...checkRun.opts, stdinText: JSON.stringify(draft) }),
      0,
    );
    const check = JSON.parse(checkRun.stdout());
    assert.equal(check.ok, true);
    assert.equal(check.provider.local.ok, true);

    const planRun = capture();
    assert.equal(
      await runSetupCli(cfgA, ['plan'], { ...planRun.opts, stdinText: JSON.stringify(draft) }),
      0,
    );
    const agentPlan = JSON.parse(planRun.stdout());

    assert.deepEqual(agentPlan, cliPlan);
    assert.equal(agentPlan.summary.model, cliPlan.summary.model);
    assert.equal(agentPlan.summary.model, 'chosen');
    assert.deepEqual(
      agentPlan.summary.per_source.map((p: any) => p.harness),
      ['codex', 'claude'],
    );
    const claudeKey = sourceKeyFor('claude', canonicalPath(sbA.projectDir));
    assert.equal(agentPlan.selection.selected.filter((s: any) => s.sourceKey === claudeKey).length, 2);
    assert.equal(agentPlan.selection.selected.length, 7);
    const shared = agentPlan.selection.selected.filter((s: any) => s.sessionId === 'shared-1');
    assert.equal(shared.length, 2);
    assert.notEqual(shared[0].sourceKey, shared[1].sourceKey);
    assert.deepEqual(diffPaths(beforePreview, snapshotTree(sbA.root)), [], 'preview/agent plan writes nothing');
    assert.deepEqual(agentPlan.confirmation, cliPlan.confirmation);
    assert.equal(agentPlan.confirmation.model_calls, 0);

    // --- cancel: direct API and agent CLI leave the same filesystem and error semantics ----------
    let cliCancelCode = '';
    await assert.rejects(
      () => applySetup(cfgA, { plan: cliPlan, confirm: false }),
      (err: any) => {
        cliCancelCode = err instanceof SetupError ? err.code : String(err);
        return err instanceof SetupError && err.code === 'CONFIRMATION_REQUIRED';
      },
    );
    const cancelRun = capture();
    const cancelExit = await runSetupCli(cfgA, ['apply'], {
      ...cancelRun.opts,
      stdinText: JSON.stringify({ plan: agentPlan, confirm: false }),
    });
    assert.equal(cancelExit, 2);
    const agentCancel = JSON.parse(cancelRun.stdout());
    assert.equal(agentCancel.ok, false);
    assert.equal(agentCancel.error.code, cliCancelCode);
    assert.deepEqual(diffPaths(beforePreview, snapshotTree(sbA.root)), [], 'cancel writes nothing');

    // --- confirm: agent CLI apply vs terminal/T11 apply produce the same result -------------------
    restoreEnvA = setEnv(sandboxEnv(sbA));
    const applyRun = capture();
    const applyExit = await runSetupCli(cfgA, ['apply'], {
      ...applyRun.opts,
      stdinText: JSON.stringify({ plan: agentPlan, confirm: true }),
    });
    assert.equal(applyExit, 0, applyRun.stderr());
    const agentApply = JSON.parse(applyRun.stdout());
    await stopDaemon(sbA);
    restoreEnvA();
    restoreEnvA = null;

    Date.now = () => fixedNow;
    const cliPlanB = JSON.parse(JSON.stringify(await planSetup(cfgB, { draft })));
    restoreEnvB = setEnv(sandboxEnv(sbB));
    const cliApply = await applySetup(cfgB, { plan: cliPlanB, confirm: true });
    await stopDaemon(sbB);
    restoreEnvB();
    restoreEnvB = null;

    assert.deepEqual(normalizeApply(agentApply, sbA.root), normalizeApply(cliApply, sbB.root));
    assert.equal(agentApply.ok, true);
    assert.deepEqual(
      agentApply.steps.map((s: any) => [s.id, s.status]),
      [
        ['settings', 'applied'],
        ['install', 'applied'],
        ['project', 'applied'],
        ['generate', 'applied'],
        ['activation', 'applied'],
      ],
    );
    assert.equal(agentApply.verification.config_writes.status, 'applied');
    assert.equal(agentApply.verification.host_trust.status, 'pending');
    assert.equal(agentApply.verification.tools.status, 'available');
    assert.equal(agentApply.verification.generation.status, 'done');
    assert.ok(agentApply.verification.generation.processed >= 1);
    assert.equal(agentApply.verification.retrieval.status, 'available');
  } finally {
    Date.now = realNow;
    if (restoreEnvA) restoreEnvA();
    if (restoreEnvB) restoreEnvB();
    restoreEnvKey();
    await stopDaemon(sbA).catch(() => {});
    await stopDaemon(sbB).catch(() => {});
    cleanupSandbox(sbA);
    cleanupSandbox(sbB);
  }
});
