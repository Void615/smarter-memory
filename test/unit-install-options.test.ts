import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { antigravityPluginDir } from '../src/adapters/antigravity';
import { claudePluginDir } from '../src/adapters/claude';
import type { HarnessId } from '../src/adapters/types';
import { getConfig } from '../src/config';
import { collectDoctorChecks } from '../src/doctor';
import { applyInstall, planInstall, readSkillSource, skillTargetPath, uninstall } from '../src/installer';
import { defaults, saveSettings } from '../src/settings';
import type { HarnessModules, Settings, SetupDraft } from '../src/types';
import { cleanupSandbox, makeSandbox, type Sandbox } from './helpers';

function cfgFor(sb: Sandbox) {
  return getConfig({
    home: sb.home,
    codexHome: sb.codexHome,
    geminiHome: sb.geminiHome,
    claudeHome: sb.claudeHome,
    manifestPath: path.join(sb.home, 'install-manifest.json'),
    skillsDir: path.join(sb.root, 'agents', 'skills'),
  });
}

function moduleConfig(
  partial: Partial<Record<HarnessId, Partial<HarnessModules>>> = {},
): Record<HarnessId, HarnessModules> {
  const base = (): HarnessModules => ({ guidance: true, mcp: true, hook: true, dreaming: true, skill: true });
  return {
    codex: { ...base(), ...(partial.codex ?? {}) },
    antigravity: { ...base(), ...(partial.antigravity ?? {}) },
    claude: { ...base(), ...(partial.claude ?? {}) },
  };
}

function settingsFor(
  sources: HarnessId[],
  modules: Record<HarnessId, HarnessModules> = moduleConfig(),
  extra: Partial<Settings> = {},
): Settings {
  const draft = defaults() as SetupDraft;
  return {
    ...draft,
    sources,
    modules,
    provider: { kind: 'codex' },
    ...extra,
  } as Settings;
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.set(full, fs.readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return out;
}

function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => before.get(key) !== after.get(key)).sort();
}

function countIgnoreEntries(repo: string): number {
  const file = path.join(repo, '.gitignore');
  if (!fs.existsSync(file)) return 0;
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^\/?\.smemory\/?$/.test(line.trim())).length;
}

test('install options: module-level preview matches apply for all hosts and skipped modules stay unwritten', () => {
  const sb = makeSandbox('install-options-modules');
  try {
    const cfg = cfgFor(sb);
    const repo = sb.projectDir;
    fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');

    const settings = settingsFor(['codex', 'claude', 'antigravity'], moduleConfig({
      codex: { guidance: false, mcp: true, hook: false, dreaming: true, skill: true },
      claude: { guidance: true, mcp: false, hook: false, dreaming: false, skill: true },
      antigravity: { guidance: false, mcp: true, hook: false, dreaming: false, skill: true },
    }));

    const before = snapshotTree(sb.root);
    const plan = planInstall(cfg, settings, [repo, repo + path.sep]);
    assert.deepEqual(snapshotTree(sb.root), before, 'preview must not write any file');
    assert.deepEqual(plan.paths, plan.changes.map((c) => c.path));
    assert.deepEqual(plan.ignore.filter((i) => i.action !== 'skip').length, 1);

    const codexHooks = path.join(sb.codexHome, 'hooks.json');
    const codexConfig = path.join(sb.codexHome, 'config.toml');
    const codexAgents = path.join(sb.codexHome, 'AGENTS.md');
    assert.ok(plan.paths.includes(codexConfig), 'mcp remains enabled for Codex');
    assert.ok(!plan.paths.includes(codexHooks), 'hook disabled for Codex');
    assert.ok(!plan.paths.includes(codexAgents), 'guidance disabled for Codex');
    assert.ok(plan.paths.includes(path.join(sb.root, 'agents', 'skills', 'smarter-memory', 'SKILL.md')));

    const claudePlugin = claudePluginDir(sb.claudeHome);
    assert.ok(plan.paths.includes(path.join(claudePlugin, '.claude-plugin', 'plugin.json')));
    assert.ok(!plan.paths.includes(path.join(claudePlugin, '.mcp.json')));
    assert.ok(!plan.paths.includes(path.join(claudePlugin, 'hooks', 'hooks.json')));
    assert.ok(plan.paths.includes(path.join(claudePlugin, 'skills', 'smarter-memory', 'SKILL.md')));
    assert.ok(plan.paths.includes(path.join(sb.claudeHome, 'CLAUDE.md')));

    const agyPlugin = antigravityPluginDir(sb.geminiHome);
    assert.ok(plan.paths.includes(path.join(agyPlugin, 'plugin.json')));
    assert.ok(plan.paths.includes(path.join(agyPlugin, 'mcp_config.json')));
    assert.ok(plan.paths.includes(path.join(agyPlugin, 'skills', 'smarter-memory', 'SKILL.md')));
    assert.ok(!plan.paths.includes(path.join(agyPlugin, 'hooks.json')));
    assert.ok(!plan.paths.includes(path.join(agyPlugin, 'rules', 'AGENTS.md')));

    assert.ok(plan.manualSteps.some((s) => s.harness === 'claude' && s.action === 'reload'));
    assert.ok(plan.manualSteps.some((s) => s.harness === 'antigravity' && s.action === 'reload'));
    assert.ok(!plan.manualSteps.some((s) => s.harness === 'codex' && s.action === 'trust-hooks'));

    const result = applyInstall(JSON.parse(JSON.stringify(plan)) as typeof plan);
    assert.equal(result.dryRun, false);
    const changed = changedFiles(before, snapshotTree(sb.root)).filter((p) => p !== cfg.manifestPath);
    assert.deepEqual(changed, [...plan.paths].sort());
    assert.equal(fs.existsSync(cfg.manifestPath), true);
    assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules/\n.smemory/\n');
    assert.equal(countIgnoreEntries(repo), 1);

    assert.equal(fs.existsSync(codexHooks), false);
    assert.equal(fs.existsSync(codexAgents), false);
    assert.ok(fs.readFileSync(codexConfig, 'utf8').includes('[mcp_servers.smarter-memory]'));
    assert.equal(fs.existsSync(path.join(claudePlugin, '.mcp.json')), false);
    assert.equal(fs.existsSync(path.join(claudePlugin, 'hooks', 'hooks.json')), false);
    assert.ok(fs.existsSync(path.join(claudePlugin, 'skills', 'smarter-memory', 'SKILL.md')));
    assert.ok(fs.readFileSync(path.join(sb.claudeHome, 'CLAUDE.md'), 'utf8').includes('<!-- >>> smarter-memory (managed) >>> -->'));
    assert.equal(fs.existsSync(path.join(agyPlugin, 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(agyPlugin, 'rules', 'AGENTS.md')), false);
    assert.ok(fs.existsSync(path.join(agyPlugin, 'mcp_config.json')));

    // Re-planning unchanged configuration is a pure no-op (managed diff only).
    const replan = planInstall(cfg, settings, [repo]);
    assert.deepEqual(replan.changes, []);
    assert.deepEqual(replan.paths, []);
  } finally {
    cleanupSandbox(sb);
  }
});

test('install options: selecting a host only as a session source writes zero host or manifest files', () => {
  const sb = makeSandbox('install-options-source-only');
  try {
    const cfg = cfgFor(sb);
    const settings = settingsFor(
      ['claude'],
      moduleConfig({
        claude: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false },
      }),
      { ignoreGit: false },
    );
    const before = snapshotTree(sb.root);
    const plan = planInstall(cfg, settings, [sb.projectDir]);
    assert.deepEqual(plan.changes, []);
    assert.deepEqual(plan.paths, []);
    assert.deepEqual(plan.manualSteps, []);
    assert.equal(fs.existsSync(path.join(sb.home, 'install-manifest.json')), false);

    const result = applyInstall(plan);
    assert.deepEqual(snapshotTree(sb.root), before);
    assert.deepEqual(result.targets, ['claude']);
    assert.equal(fs.existsSync(path.join(sb.codexHome, 'config.toml')), false);
    assert.equal(fs.existsSync(path.join(sb.geminiHome, 'config', 'plugins', 'smarter-memory')), false);
    assert.equal(fs.existsSync(claudePluginDir(sb.claudeHome)), false);
  } finally {
    cleanupSandbox(sb);
  }
});

test('install options: reconfigure only touches managed diffs and uninstall preserves user files and skills', () => {
  const sb = makeSandbox('install-options-reconfigure');
  try {
    const cfg = cfgFor(sb);
    const repo = sb.projectDir;
    fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, '.gitignore'), '# mine\n*.log\n');

    const hooksPath = path.join(sb.codexHome, 'hooks.json');
    const configPath = path.join(sb.codexHome, 'config.toml');
    const agentsPath = path.join(sb.codexHome, 'AGENTS.md');
    const claudeMd = path.join(sb.claudeHome, 'CLAUDE.md');
    const userHooks = {
      description: 'mine',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep' }] }] },
    };
    fs.writeFileSync(hooksPath, JSON.stringify(userHooks, null, 2) + '\n');
    fs.writeFileSync(configPath, '# my config\nmodel = "gpt-5"\n');
    fs.writeFileSync(agentsPath, '# my rules\n\nKeep tests.\n');
    fs.writeFileSync(claudeMd, '# claude rules\n');

    // A pre-existing independently installed Skill (copied from the bundle, so it carries the marker).
    const usageSkill = skillTargetPath(cfg);
    const bundledUsage = readSkillSource('smarter-memory')!;
    const independentSkill = bundledUsage + '\n<!-- user copy -->\n';
    fs.mkdirSync(path.dirname(usageSkill), { recursive: true });
    fs.writeFileSync(usageSkill, independentSkill);

    const allSettings = settingsFor(['codex', 'claude', 'antigravity']);
    applyInstall(planInstall(cfg, allSettings, [repo]));
    assert.equal(countIgnoreEntries(repo), 1);
    assert.ok(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8').startsWith('# mine\n*.log\n'));
    assert.equal(fs.readFileSync(path.join(sb.claudeHome, 'skills', 'smarter-memory', 'hooks', 'hooks.json'), 'utf8').includes('SessionStart'), true);

    const agyPlugin = antigravityPluginDir(sb.geminiHome);
    const userNote = path.join(agyPlugin, 'notes.md');
    fs.writeFileSync(userNote, 'keep me\n');

    // Same configuration re-plan and re-apply touch nothing.
    const noop = planInstall(cfg, allSettings, [repo]);
    assert.deepEqual(noop.changes, []);
    const beforeReinstall = snapshotTree(sb.root);
    applyInstall(noop);
    assert.deepEqual(snapshotTree(sb.root), beforeReinstall);

    const agyRules = path.join(agyPlugin, 'rules', 'AGENTS.md');
    fs.appendFileSync(agyRules, '\n# user edit\n');
    const editedRules = fs.readFileSync(agyRules, 'utf8');

    // Reconfigure: close Codex hook+guidance, drop Claude host modules, keep Antigravity MCP only.
    const nextSettings = settingsFor(
      ['codex', 'claude', 'antigravity'],
      moduleConfig({
        codex: { guidance: false, mcp: true, hook: false, dreaming: false, skill: true },
        claude: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false },
        antigravity: { guidance: false, mcp: true, hook: false, dreaming: false, skill: false },
      }),
    );
    applyInstall(planInstall(cfg, nextSettings, [repo]));

    assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), userHooks);
    assert.equal(fs.readFileSync(agentsPath, 'utf8').trimEnd(), '# my rules\n\nKeep tests.');
    assert.ok(fs.readFileSync(configPath, 'utf8').includes('[mcp_servers.smarter-memory]'));
    assert.equal(fs.readFileSync(claudeMd, 'utf8').trimEnd(), '# claude rules');
    assert.equal(fs.existsSync(claudePluginDir(sb.claudeHome)), false);
    assert.equal(fs.existsSync(path.join(agyPlugin, 'hooks.json')), false);
    assert.ok(fs.existsSync(path.join(agyPlugin, 'mcp_config.json')));
    assert.equal(fs.readFileSync(userNote, 'utf8'), 'keep me\n');
    // User-modified managed file is preserved, not deleted, when its module is closed.
    assert.equal(fs.readFileSync(agyRules, 'utf8'), editedRules);
    assert.equal(fs.readFileSync(usageSkill, 'utf8'), bundledUsage);

    // Closing only the skill module restores the independent pre-existing skill.
    const skillOff = settingsFor(
      ['codex', 'claude', 'antigravity'],
      moduleConfig({
        codex: { guidance: false, mcp: true, hook: false, dreaming: false, skill: false },
        claude: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false },
        antigravity: { guidance: false, mcp: true, hook: false, dreaming: false, skill: false },
      }),
    );
    applyInstall(planInstall(cfg, skillOff, [repo]));
    assert.equal(fs.readFileSync(usageSkill, 'utf8'), independentSkill);

    // Re-enabling the skill tracks the independent skill as backup again; uninstall restores it.
    applyInstall(planInstall(cfg, nextSettings, [repo]));
    assert.equal(fs.readFileSync(usageSkill, 'utf8'), bundledUsage);

    const un = uninstall(cfg, { target: 'all' });
    assert.equal(un.skills.find((s) => s.name === 'smarter-memory')?.restored, true);
    assert.equal(fs.readFileSync(usageSkill, 'utf8'), independentSkill);
    assert.equal(fs.readFileSync(userNote, 'utf8'), 'keep me\n');
    assert.equal(fs.readFileSync(agyRules, 'utf8'), editedRules);
    assert.equal(fs.existsSync(path.join(repo, '.smemory')), false);
    assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8').startsWith('# mine\n*.log\n'), true);
  } finally {
    cleanupSandbox(sb);
  }
});

test('install options: git ignore is one boolean, deduped, preserves user content, and skips non-git/disabled', () => {
  const sb = makeSandbox('install-options-git');
  try {
    const cfg = cfgFor(sb);
    const repo = sb.projectDir;
    const settings = settingsFor(
      ['codex'],
      moduleConfig({ codex: { guidance: false, mcp: true, hook: false, dreaming: false, skill: false } }),
    );

    // Non-git project is skipped.
    let plan = planInstall(cfg, settings, [repo]);
    assert.ok(!plan.paths.includes(path.join(repo, '.gitignore')));
    assert.equal(plan.ignore.length, 1);
    assert.equal(plan.ignore[0].action, 'skip');
    assert.equal(plan.ignore[0].reason, 'not-git');
    applyInstall(plan);
    assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);

    // Git project: preserve original bytes (no trailing newline) and append exactly one rule.
    fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'build/');
    plan = planInstall(cfg, settings, [repo, path.join(repo, '.')]);
    assert.equal(plan.ignore.length, 1);
    assert.equal(plan.ignore[0].action, 'update');
    applyInstall(plan);
    assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'build/\n.smemory/\n');
    assert.equal(countIgnoreEntries(repo), 1);

    // Existing rule (with or without leading slash) is recognized; no duplicate append.
    const ignorePath = path.join(repo, '.gitignore');
    fs.writeFileSync(ignorePath, 'build/\n/.smemory/\nnode_modules/\n');
    const before = snapshotTree(sb.root);
    plan = planInstall(cfg, settings, [repo]);
    assert.equal(plan.paths.includes(ignorePath), false);
    assert.equal(plan.ignore[0].action, 'none');
    applyInstall(plan);
    assert.deepEqual(snapshotTree(sb.root), before);
    assert.equal(countIgnoreEntries(repo), 1);

    // Disabled option never writes .gitignore, even in a git project.
    const otherRepo = path.join(sb.root, 'other-repo');
    fs.mkdirSync(path.join(otherRepo, '.git'), { recursive: true });
    const off = settingsFor(
      ['claude'],
      moduleConfig({ claude: { guidance: false, mcp: false, hook: false, dreaming: false, skill: false } }),
      { ignoreGit: false },
    );
    plan = planInstall(cfg, off, [otherRepo]);
    assert.equal(plan.ignore[0].action, 'skip');
    assert.equal(plan.ignore[0].reason, 'disabled');
    assert.ok(!plan.paths.includes(path.join(otherRepo, '.gitignore')));
    applyInstall(plan);
    assert.equal(fs.existsSync(path.join(otherRepo, '.gitignore')), false);
  } finally {
    cleanupSandbox(sb);
  }
});

test('install options: doctor distinguishes disabled/unselected modules from missing enabled ones', async () => {
  const sb = makeSandbox('install-options-doctor');
  try {
    const cfg = cfgFor(sb);
    const settings = settingsFor(['codex', 'claude', 'antigravity'], moduleConfig({
      codex: { guidance: true, mcp: true, hook: false, dreaming: false, skill: true },
      claude: { guidance: true, mcp: true, hook: false, dreaming: false, skill: true },
      antigravity: { guidance: false, mcp: true, hook: false, dreaming: false, skill: true },
    }));
    saveSettings(sb.home, settings);

    const doctorOpts = {
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      claudeHome: sb.claudeHome,
      probeDaemon: false,
    };
    const check = (checks: Awaited<ReturnType<typeof collectDoctorChecks>>, name: string) =>
      checks.find((c) => c.name === name);

    const before = await collectDoctorChecks(cfg, doctorOpts);
    assert.equal(check(before, 'hooks')?.status, 'SKIP');
    assert.match(check(before, 'hooks')?.detail ?? '', /disabled/i);
    assert.equal(check(before, 'mcp')?.status, 'WARN');
    assert.equal(check(before, 'agents_md')?.status, 'WARN');
    assert.equal(check(before, 'skill')?.status, 'WARN');
    assert.equal(check(before, 'claude_plugin')?.status, 'WARN');
    assert.equal(check(before, 'claude_md')?.status, 'WARN');
    assert.equal(check(before, 'antigravity_plugin')?.status, 'WARN');

    applyInstall(planInstall(cfg, settings, []));
    const after = await collectDoctorChecks(cfg, doctorOpts);
    assert.equal(check(after, 'hooks')?.status, 'SKIP');
    assert.equal(check(after, 'mcp')?.status, 'PASS');
    assert.equal(check(after, 'agents_md')?.status, 'PASS');
    assert.equal(check(after, 'skill')?.status, 'PASS');
    assert.equal(check(after, 'claude_plugin')?.status, 'PASS');
    assert.equal(check(after, 'claude_md')?.status, 'PASS');
    assert.equal(check(after, 'antigravity_plugin')?.status, 'PASS');

    // Removing an enabled module's managed file is reported as missing (WARN), while closed modules stay SKIP.
    fs.rmSync(path.join(claudePluginDir(sb.claudeHome), '.mcp.json'));
    fs.rmSync(path.join(sb.codexHome, 'config.toml'));
    const broken = await collectDoctorChecks(cfg, doctorOpts);
    const claudeBroken = check(broken, 'claude_plugin');
    assert.equal(claudeBroken?.status, 'WARN');
    assert.match(claudeBroken?.detail ?? '', /missing in .*\.mcp\.json/);
    assert.equal(check(broken, 'mcp')?.status, 'WARN');
    assert.equal(check(broken, 'hooks')?.status, 'SKIP');

    // An unselected harness is reported as intentional rather than a missing install.
    saveSettings(sb.home, settingsFor(['codex'], moduleConfig()));
    const unselected = await collectDoctorChecks(cfg, { ...doctorOpts, target: 'claude' });
    const claudeUnselected = check(unselected, 'claude_plugin');
    assert.equal(claudeUnselected?.status, 'SKIP');
    assert.match(claudeUnselected?.detail ?? '', /not selected/i);
  } finally {
    cleanupSandbox(sb);
  }
});
