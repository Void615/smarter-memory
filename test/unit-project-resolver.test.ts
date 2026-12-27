import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupSandbox, makeSandbox, sha1Hex, writeSession } from './helpers';
import { getConfig } from '../src/config';
import { defaultIpcPath, normalizePathKey } from '../src/platform';
import { findProjectRoot, listRecentSessions, projectKeyForRoot, readSessionMeta, resolveProject } from '../src/project-resolver';

test('project-resolver: project root is anchored by .smemory/ and found walking upward', () => {
  const sb = makeSandbox('resolver');
  const repoA = path.join(sb.root, 'repoA');
  const nested = path.join(repoA, 'packages', 'web');
  const plain = path.join(sb.root, 'plain');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(plain, { recursive: true });

  // Without .smemory/ the cwd itself is the project root.
  assert.equal(findProjectRoot(nested), nested);
  const p0 = resolveProject({ cwd: nested });
  assert.equal(p0.project_key, `p_${sha1Hex(normalizePathKey(nested)).slice(0, 10)}`);
  assert.equal(p0.name, 'web');
  assert.deepEqual(p0.roots, [nested]);

  // Once an ancestor owns .smemory/, nested directories resolve to that ancestor.
  fs.mkdirSync(path.join(repoA, '.smemory'), { recursive: true });
  assert.equal(findProjectRoot(nested), repoA);
  const p1 = resolveProject({ cwd: nested });
  assert.equal(p1.project_key, projectKeyForRoot(repoA));
  assert.equal(p1.name, 'repoA');
  assert.deepEqual(p1.roots, [repoA]);

  // If the only matching ancestor dir is explicitly excluded (e.g. customized SMARTER_MEMORY_HOME), skip it.
  assert.equal(findProjectRoot(nested, path.join(repoA, '.smemory')), nested);

  // A sibling ~/.smarter-memory directory never hijacks project root resolution.
  const fakeHome = path.join(sb.root, 'fake-home');
  const childRepo = path.join(fakeHome, 'dev', 'proj');
  fs.mkdirSync(path.join(fakeHome, '.smarter-memory'), { recursive: true });
  fs.mkdirSync(childRepo, { recursive: true });
  assert.equal(findProjectRoot(childRepo), childRepo);

  // A non-git plain directory still works as its own project (no git required).
  const p2 = resolveProject({ cwd: plain });
  assert.equal(p2.project_key, projectKeyForRoot(plain));
  assert.deepEqual(p2.roots, [plain]);
  cleanupSandbox(sb);
});

test('project-resolver: config derives project-scoped paths from cwd', () => {
  const sb = makeSandbox('resolver-cfg');
  const repo = path.join(sb.root, 'repoX');
  fs.mkdirSync(path.join(repo, '.smemory'), { recursive: true });
  const cfg = getConfig({ cwd: path.join(repo, 'sub') });
  assert.equal(cfg.projectRoot, repo);
  assert.equal(cfg.projectDir, path.join(repo, '.smemory'));
  assert.equal(cfg.configPath, path.join(repo, '.smemory', 'config.json'));
  assert.equal(cfg.dbPath, path.join(repo, '.smemory', 'memory.db'));
  assert.equal(cfg.runtimeDir, path.join(repo, '.smemory', 'runtime'));
  assert.equal(cfg.spoolDir, path.join(repo, '.smemory', 'runtime', 'spool'));
  assert.equal(cfg.socketPath, defaultIpcPath(cfg.projectDir));
  cleanupSandbox(sb);
});

test('project-resolver: recent sessions are scanned from <codexHome>/sessions by session_meta.cwd', () => {
  const sb = makeSandbox('resolver-sessions');
  const repoA = path.join(sb.root, 'repoA');
  const repoB = path.join(sb.root, 'repoB');
  fs.mkdirSync(path.join(repoA, '.smemory'), { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  const a1 = writeSession(sb, { id: 'a1', cwd: repoA, user: 'u', assistant: 'a', commands: [], files: ['src/a.ts'] });
  const a2 = writeSession(sb, { id: 'a2', cwd: path.join(repoA, 'sub'), user: 'u', assistant: 'a', commands: [], files: ['src/b.ts'] });
  const b1 = writeSession(sb, { id: 'b1', cwd: repoB, user: 'u', assistant: 'a', commands: [], files: ['lib/x.ts'] });
  // make a2 newer than a1
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(a1, old, old);

  const cfg = getConfig({ codexHome: sb.codexHome, cwd: repoA });
  const projA = resolveProject({ cwd: repoA });
  const recent = listRecentSessions(projA, 5, cfg);
  assert.deepEqual(recent.map((s) => s.session_id), ['a2', 'a1']);
  assert.equal(recent.find((s) => s.session_id === 'a1')!.transcript_path, a1);
  assert.equal(recent.find((s) => s.session_id === 'a2')!.transcript_path, a2);
  // sessions from another project are excluded
  assert.ok(!recent.some((s) => s.session_id === 'b1'));
  assert.equal(b1.endsWith('.jsonl'), true);

  // k limits the result
  assert.deepEqual(listRecentSessions(projA, 1, cfg).map((s) => s.session_id), ['a2']);
  cleanupSandbox(sb);
});

test('project-resolver: readSessionMeta parses session_meta lines larger than 16KB', () => {
  const sb = makeSandbox('resolver-large-meta');
  const repo = path.join(sb.root, 'repoLarge');
  fs.mkdirSync(repo, { recursive: true });
  const file = path.join(sb.codexHome, 'sessions', 'rollout-large.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const meta = {
    timestamp: '2026-12-26T10:00:00.000Z',
    type: 'session_meta',
    payload: {
      id: 'sess-large-1',
      base_instructions: { text: 'x'.repeat(30_000) },
      cwd: repo,
    },
  };
  fs.writeFileSync(file, JSON.stringify(meta) + '\n' + JSON.stringify({ type: 'response_item', payload: {} }) + '\n');

  assert.deepEqual(readSessionMeta(file), { session_id: 'sess-large-1', cwd: repo });
  const cfg = getConfig({ codexHome: sb.codexHome, cwd: repo });
  const found = listRecentSessions(resolveProject({ cwd: repo }), 5, cfg);
  assert.deepEqual(found.map((s) => s.session_id), ['sess-large-1']);
  cleanupSandbox(sb);
});
