import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HarnessId } from '../src/adapters/types';
import { getConfig } from '../src/config';
import { discover, discoverWorkspace } from '../src/discovery';
import { INTERNAL_PROMPT_MARKER } from '../src/llm/agy-runner';
import { canonicalPath } from '../src/util';
import { cleanupSandbox, makeSandbox, type Sandbox } from './helpers';

const DAY_MS = 24 * 60 * 60 * 1000;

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

function setMtime(file: string, ms: number): number {
  const d = new Date(ms);
  fs.utimesSync(file, d, d);
  return fs.statSync(file).mtimeMs;
}

function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(`${r}${e.isDirectory() ? '/' : ''}`);
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
    }
  };
  walk(root, '');
  return out;
}

function writeCodexFixture(
  sb: Sandbox,
  id: string,
  cwd: string,
  lastActiveMs: number,
  opts: { body?: string; metaExtra?: Record<string, unknown> } = {},
): { file: string; lastActiveMs: number } {
  const file = path.join(sb.codexHome, 'sessions', '2026', '12', '29', `rollout-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const meta = {
    timestamp: new Date(lastActiveMs).toISOString(),
    type: 'session_meta',
    payload: { id, cwd, ...(opts.metaExtra ?? {}) },
  };
  const body = opts.body ?? JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'hi' } });
  fs.writeFileSync(file, `${JSON.stringify(meta)}\n${body}\n`);
  return { file, lastActiveMs: setMtime(file, lastActiveMs) };
}

function writeClaudeFixture(
  sb: Sandbox,
  dirName: string,
  id: string,
  cwd: string,
  lastActiveMs: number,
  opts: { body?: string } = {},
): { file: string; lastActiveMs: number } {
  const file = path.join(sb.claudeHome, 'projects', dirName, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = JSON.stringify({
    type: 'user',
    sessionId: id,
    cwd,
    uuid: `${id}-u1`,
    message: { role: 'user', content: 'hi' },
  });
  const body =
    opts.body ?? JSON.stringify({ type: 'assistant', sessionId: id, cwd, uuid: `${id}-a1`, message: { role: 'assistant', content: 'ok' } });
  fs.writeFileSync(file, `${header}\n${body}\n`);
  return { file, lastActiveMs: setMtime(file, lastActiveMs) };
}

interface AgyFixtureDb {
  db: DatabaseSync;
  dir: string;
  add: (spec: {
    id: string;
    workspaceUris: string[];
    lastActiveMs: number;
    title?: string;
    preview?: string;
    appDataDir?: string;
    parentId?: string;
    transcript?: boolean;
  }) => { file: string; lastActiveMs: number };
  close: () => void;
}

function makeAgyFixtureDb(sb: Sandbox, sub = 'antigravity'): AgyFixtureDb {
  const dir = path.join(sb.geminiHome, sub);
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL,
      last_modified_time TEXT NOT NULL,
      app_data_dir TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT ""
    );
  `);
  const ins = db.prepare(
    'INSERT INTO conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time, app_data_dir, parent_conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  return {
    db,
    dir,
    add(spec) {
      const appDir = spec.appDataDir ?? 'antigravity';
      const file = path.join(sb.geminiHome, appDir, 'brain', spec.id, '.system_generated', 'logs', 'transcript.jsonl');
      if (spec.transcript !== false) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }) + '\n');
      }
      ins.run(
        spec.id,
        spec.title ?? 'Session',
        spec.preview ?? 'preview',
        JSON.stringify(spec.workspaceUris),
        new Date(spec.lastActiveMs).toISOString(),
        appDir,
        spec.parentId ?? '',
      );
      return { file, lastActiveMs: spec.lastActiveMs };
    },
    close() {
      db.close();
    },
  };
}

function fileUri(p: string): string {
  return pathToFileURL(p).toString();
}

test('discovery: separates same-directory hosts with identical session IDs, sorts by recency, and creates no files', () => {
  const sb = makeSandbox('discovery-split');
  try {
    const shop = path.join(sb.root, 'shop');
    fs.mkdirSync(path.join(shop, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(shop, 'README.md'), '# shop\n');
    fs.writeFileSync(path.join(shop, 'notes', 'todo.txt'), 'nothing yet\n');

    const now = Date.now();
    const codexNew = writeCodexFixture(sb, 'shared-1', shop, now - 60_000);
    const codexOld = writeCodexFixture(sb, 'codex-old', shop, now - 120_000);
    const claudeNew = writeClaudeFixture(sb, '-shop', 'shared-1', shop, now - 30_000);
    const claudeOld = writeClaudeFixture(sb, '-shop', 'claude-old', shop, now - 180_000);

    const agy = makeAgyFixtureDb(sb);
    agy.add({ id: 'agy-unselected', workspaceUris: [fileUri(shop)], lastActiveMs: now - 5_000 });
    agy.close();

    const cfg = cfgFor(sb);
    const cutoff = now - DAY_MS;
    const snapshot = snapshotTree(sb.root);

    const codexProjects = discover('codex', cutoff, cfg);
    const claudeProjects = discover('claude', cutoff, cfg);
    const projects = [...codexProjects, ...claudeProjects];

    assert.equal(projects.length, 2);
    assert.equal(new Set(projects.map((p) => p.sourceKey)).size, 2);
    assert.equal(new Set(projects.map((p) => p.root)).size, 1);

    const ws = canonicalPath(shop);
    for (const p of projects) {
      assert.equal(p.projectId, ws);
      assert.equal(p.sourceKey, JSON.stringify([p.harness, ws]));
      assert.equal(p.name, 'shop');
      assert.equal(p.root, ws);
      assert.ok(p.sessions.every((s) => s.sourceKey === p.sourceKey));
    }

    const codex = codexProjects.find((p) => p.harness === 'codex')!;
    const claude = claudeProjects.find((p) => p.harness === 'claude')!;
    assert.notEqual(codex.sourceKey, claude.sourceKey);
    assert.deepEqual(
      codex.sessions.map((s) => [s.sessionId, s.path, s.lastActiveMs]),
      [
        ['shared-1', codexNew.file, codexNew.lastActiveMs],
        ['codex-old', codexOld.file, codexOld.lastActiveMs],
      ],
    );
    assert.deepEqual(
      claude.sessions.map((s) => [s.sessionId, s.path, s.lastActiveMs]),
      [
        ['shared-1', claudeNew.file, claudeNew.lastActiveMs],
        ['claude-old', claudeOld.file, claudeOld.lastActiveMs],
      ],
    );
    assert.ok(!projects.some((p) => p.sessions.some((s) => s.sessionId === 'agy-unselected')));

    assert.deepEqual(snapshotTree(sb.root), snapshot, 'discovery must not write files into projects or host homes');
    assert.equal(fs.existsSync(path.join(shop, '.smemory')), false);
  } finally {
    cleanupSandbox(sb);
  }
});

test('discovery: orders projects by recent activity and keeps same-name directories distinct', () => {
  const sb = makeSandbox('discovery-order');
  try {
    const now = Date.now();
    const shopA = path.join(sb.root, 'a', 'shop');
    const shopB = path.join(sb.root, 'b', 'shop');
    fs.mkdirSync(shopA, { recursive: true });
    fs.mkdirSync(shopB, { recursive: true });

    writeCodexFixture(sb, 'a-1', shopA, now - 100_000);
    writeCodexFixture(sb, 'a-2', shopA, now - 300_000);
    writeCodexFixture(sb, 'b-1', shopB, now - 10_000);
    writeCodexFixture(sb, 'b-2', shopB, now - 50_000);

    const projects = discover('codex', now - DAY_MS, cfgFor(sb));
    assert.equal(projects.length, 2);
    assert.deepEqual(
      projects.map((p) => [p.name, p.root]),
      [
        ['shop', canonicalPath(shopB)],
        ['shop', canonicalPath(shopA)],
      ],
    );
    assert.equal(new Set(projects.map((p) => p.projectId)).size, 2);
    assert.equal(new Set(projects.map((p) => p.sourceKey)).size, 2);
    assert.deepEqual(projects[0].sessions.map((s) => s.sessionId), ['b-1', 'b-2']);
    assert.deepEqual(projects[1].sessions.map((s) => s.sessionId), ['a-1', 'a-2']);
  } finally {
    cleanupSandbox(sb);
  }
});

test('discovery: defaults to the rolling 7-day window and honors an explicit earlier sinceMs per harness', () => {
  for (const harness of ['codex', 'claude', 'antigravity'] as const) {
    const sb = makeSandbox(`discovery-window-${harness}`);
    try {
      const ws = path.join(sb.root, `${harness}-ws`);
      fs.mkdirSync(ws, { recursive: true });
      const now = Date.now();
      const recentAt = now - 60 * 60 * 1000;
      const oldAt = now - 10 * DAY_MS;
      const boundaryAt = now - 7 * DAY_MS - 1_000;

      const ids: Record<'recent' | 'boundary' | 'old', string> = {
        recent: `${harness}-recent`,
        boundary: `${harness}-boundary`,
        old: `${harness}-old`,
      };
      let boundaryTs = 0;

      if (harness === 'codex') {
        writeCodexFixture(sb, ids.recent, ws, recentAt);
        writeCodexFixture(sb, ids.old, ws, oldAt);
        boundaryTs = writeCodexFixture(sb, ids.boundary, ws, boundaryAt).lastActiveMs;
      } else if (harness === 'claude') {
        writeClaudeFixture(sb, '-ws', ids.recent, ws, recentAt);
        writeClaudeFixture(sb, '-ws', ids.old, ws, oldAt);
        boundaryTs = writeClaudeFixture(sb, '-ws', ids.boundary, ws, boundaryAt).lastActiveMs;
      } else {
        const agy = makeAgyFixtureDb(sb);
        agy.add({ id: ids.recent, workspaceUris: [fileUri(ws)], lastActiveMs: recentAt });
        agy.add({ id: ids.old, workspaceUris: [fileUri(ws)], lastActiveMs: oldAt });
        boundaryTs = agy.add({ id: ids.boundary, workspaceUris: [fileUri(ws)], lastActiveMs: boundaryAt }).lastActiveMs;
        agy.close();
      }

      const cfg = cfgFor(sb);
      const defaults = discover(harness, undefined, cfg);
      assert.equal(defaults.length, 1, `${harness}: default window should return one project`);
      assert.deepEqual(defaults[0].sessions.map((s) => s.sessionId), [ids.recent]);

      const earlier = discover(harness, now - 30 * DAY_MS, cfg);
      assert.deepEqual(earlier[0].sessions.map((s) => s.sessionId), [ids.recent, ids.boundary, ids.old]);

      const atBoundary = discover(harness, boundaryTs, cfg);
      assert.deepEqual(atBoundary[0].sessions.map((s) => s.sessionId), [ids.recent], `${harness}: cutoff is exclusive`);
    } finally {
      cleanupSandbox(sb);
    }
  }
});

test('discovery: manual workspace may be empty and landing root reuses findProjectRoot without writing', () => {
  const sb = makeSandbox('discovery-manual');
  try {
    const empty = path.join(sb.root, 'empty-proj');
    const repo = path.join(sb.root, 'repo');
    const nested = path.join(repo, 'packages', 'app');
    fs.mkdirSync(empty, { recursive: true });
    fs.mkdirSync(path.join(repo, '.smemory'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    const now = Date.now();
    const sess = writeCodexFixture(sb, 'nested-1', nested, now - 5_000);

    const cfg = cfgFor(sb);
    const cutoff = now - DAY_MS;
    const snapshot = snapshotTree(sb.root);

    const emptyProject = discoverWorkspace('codex', empty, cutoff, cfg);
    assert.equal(emptyProject.harness, 'codex');
    assert.equal(emptyProject.projectId, canonicalPath(empty));
    assert.equal(emptyProject.sourceKey, JSON.stringify(['codex', canonicalPath(empty)]));
    assert.equal(emptyProject.name, 'empty-proj');
    assert.equal(emptyProject.root, canonicalPath(empty));
    assert.deepEqual(emptyProject.sessions, []);

    const emptyClaude = discoverWorkspace('claude', empty, cutoff, cfg);
    assert.deepEqual(emptyClaude.sessions, []);
    assert.equal(fs.readdirSync(empty).length, 0);
    assert.deepEqual(discover('claude', cutoff, cfg), [], 'host without sessions yields no projects');
    assert.deepEqual(discover('antigravity', cutoff, cfg), [], 'host without index yields no projects');

    const discovered = discover('codex', cutoff, cfg);
    assert.equal(discovered.length, 1);
    const project = discovered[0];
    assert.equal(project.projectId, canonicalPath(nested), 'workspace identity stays harness-native');
    assert.equal(project.root, canonicalPath(repo), 'landing root walks up to existing .smemory');
    assert.equal(project.name, 'repo');
    assert.deepEqual(project.sessions.map((s) => [s.sessionId, s.path]), [['nested-1', sess.file]]);

    const manualNested = discoverWorkspace('codex', nested, cutoff, cfg);
    assert.equal(manualNested.projectId, canonicalPath(nested));
    assert.equal(manualNested.root, canonicalPath(repo));
    assert.deepEqual(manualNested.sessions.map((s) => s.sessionId), ['nested-1']);
    assert.ok(manualNested.sessions.every((s) => s.sourceKey === manualNested.sourceKey));

    assert.deepEqual(snapshotTree(sb.root), snapshot, 'manual workspace discovery must not create files');
    assert.equal(fs.existsSync(path.join(empty, '.smemory')), false);
    assert.deepEqual(fs.readdirSync(path.join(repo, '.smemory')), []);
  } finally {
    cleanupSandbox(sb);
  }
});

test('discovery: reads Claude session headers and Antigravity workspace URIs, skipping subagent/internal/missing entries', () => {
  const sb = makeSandbox('discovery-meta');
  try {
    const now = Date.now();
    const ws = path.join(sb.root, 'workspace');
    fs.mkdirSync(ws, { recursive: true });

    // Claude: directory name deliberately differs from the cwd recorded in the session header.
    const claude = writeClaudeFixture(sb, '-unrelated-encoded-name', 'claude-1', ws, now - 2_000, {
      body: 'not-json trailer that discovery must never parse',
    });
    const subagent = writeClaudeFixture(sb, path.join('-unrelated-encoded-name', 'subagents'), 'claude-sub', ws, now - 1_000);
    assert.ok(fs.existsSync(subagent.file));

    // Codex: oversized session_meta header + malformed body must still be discovered from the header alone.
    const codex = writeCodexFixture(sb, 'codex-1', ws, now - 3_000, {
      metaExtra: { base_instructions: { text: 'x'.repeat(40_000) } },
      body: 'trailing garbage that is not JSON',
    });

    // Antigravity: index rows with workspace URIs; subagent/internal/missing transcript/non-local URI skipped.
    const agy = makeAgyFixtureDb(sb);
    const valid = agy.add({ id: 'agy-valid', workspaceUris: [fileUri(ws)], lastActiveMs: now - 5_000 });
    const newer = agy.add({ id: 'agy-newer', workspaceUris: [fileUri(ws)], lastActiveMs: now - 1_000 });
    agy.add({ id: 'agy-internal', workspaceUris: [fileUri(ws)], lastActiveMs: now - 500, title: INTERNAL_PROMPT_MARKER });
    agy.add({ id: 'agy-child', workspaceUris: [fileUri(ws)], lastActiveMs: now - 500, parentId: 'agy-valid' });
    agy.add({ id: 'agy-missing', workspaceUris: [fileUri(ws)], lastActiveMs: now - 500, transcript: false });
    agy.add({ id: 'agy-remote', workspaceUris: ['vscode-remote://ssh-remote+host/repo'], lastActiveMs: now - 500 });
    agy.close();

    const cfg = cfgFor(sb);
    const cutoff = now - DAY_MS;
    const snapshot = snapshotTree(sb.root);

    const claudeProjects = discover('claude', cutoff, cfg);
    assert.equal(claudeProjects.length, 1);
    assert.equal(claudeProjects[0].projectId, canonicalPath(ws));
    assert.equal(claudeProjects[0].root, canonicalPath(ws));
    assert.deepEqual(claudeProjects[0].sessions.map((s) => [s.sessionId, s.path]), [['claude-1', claude.file]]);

    const codexProjects = discover('codex', cutoff, cfg);
    assert.equal(codexProjects.length, 1);
    assert.deepEqual(codexProjects[0].sessions.map((s) => [s.sessionId, s.path]), [['codex-1', codex.file]]);

    const agyProjects = discover('antigravity', cutoff, cfg);
    assert.equal(agyProjects.length, 1);
    assert.equal(agyProjects[0].projectId, canonicalPath(ws));
    assert.equal(agyProjects[0].root, canonicalPath(ws));
    assert.equal(agyProjects[0].sourceKey, JSON.stringify(['antigravity', canonicalPath(ws)]));
    assert.deepEqual(agyProjects[0].sessions.map((s) => [s.sessionId, s.path]), [
      ['agy-newer', newer.file],
      ['agy-valid', valid.file],
    ]);

    assert.deepEqual(snapshotTree(sb.root), snapshot, 'discovery is read-only');
  } finally {
    cleanupSandbox(sb);
  }
});
