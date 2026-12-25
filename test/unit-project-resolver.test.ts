import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cleanupSandbox,
  createFakeCodexState,
  makeSandbox,
  sha1Hex,
  writeSession,
} from './helpers';
import { getConfig } from '../src/config';
import {
  DEFAULT_PROJECT_KEY,
  listRecentSessions,
  resolveProject,
} from '../src/project-resolver';

test('project-resolver: resolves by cwd prefix, session id, and falls back to default', () => {
  const sb = makeSandbox('resolver');
  const repoA = path.join(sb.root, 'repoA');
  const repoB = path.join(sb.root, 'repoB');
  const outside = path.join(sb.root, 'scratch');
  fs.mkdirSync(path.join(repoA, 'packages', 'web'), { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const a1 = writeSession(sb, { id: 'a1', cwd: repoA, user: 'u', assistant: 'a', commands: [], files: ['src/a.ts'] });
  const a2 = writeSession(sb, { id: 'a2', cwd: repoA, user: 'u', assistant: 'a', commands: [], files: ['src/b.ts'] });
  const b1 = writeSession(sb, { id: 'b1', cwd: repoB, user: 'u', assistant: 'a', commands: [], files: ['lib/x.ts'] });
  const n1 = writeSession(sb, { id: 'n1', cwd: outside, user: 'u', assistant: 'a', commands: [], files: ['tmp.ts'] });

  createFakeCodexState(sb.codexHome, {
    projects: [
      { id: 'proj-a', name: 'Repo A', roots: [repoA] },
      { id: 'proj-b', name: 'Repo B', roots: [repoB] },
    ],
    threads: [
      { id: 'a1', project_id: 'proj-a', cwd: repoA, rollout_path: a1, recency_at_ms: 100 },
      { id: 'a2', project_id: 'proj-a', cwd: repoA, rollout_path: a2, recency_at_ms: 300 },
      { id: 'b1', project_id: 'proj-b', cwd: repoB, rollout_path: b1, recency_at_ms: 200 },
      { id: 'n1', project_id: null, cwd: outside, rollout_path: n1, recency_at_ms: 400 },
    ],
  });

  const cfg = getConfig({ codexHome: sb.codexHome });

  // 1. cwd nested inside a project root → longest root wins
  const nested = path.join(repoA, 'packages', 'web');
  const byCwd = resolveProject({ cwd: nested }, cfg);
  assert.equal(byCwd.codex_project_id, 'proj-a');
  assert.equal(byCwd.project_key, `p_${sha1Hex('proj-a').slice(0, 10)}`);
  assert.equal(byCwd.name, 'Repo A');
  assert.deepEqual(byCwd.roots, [repoA]);

  // 2. session id lookup resolves project even without cwd
  const bySession = resolveProject({ sessionId: 'b1' }, cfg);
  assert.equal(bySession.codex_project_id, 'proj-b');
  assert.equal(bySession.name, 'Repo B');

  // 3. non-project directory → default project
  const byDefault = resolveProject({ cwd: outside }, cfg);
  assert.equal(byDefault.project_key, DEFAULT_PROJECT_KEY);
  assert.equal(byDefault.name, 'default');

  // 4. recent sessions for proj-a ordered by recency desc, limited to k
  const recentA = listRecentSessions(byCwd, 1, cfg);
  assert.deepEqual(recentA.map((s) => s.session_id), ['a2']);
  const recentA2 = listRecentSessions(byCwd, 5, cfg);
  assert.deepEqual(recentA2.map((s) => s.session_id), ['a2', 'a1']);

  // 5. default project lists threads whose project_id is NULL
  const recentDefault = listRecentSessions(byDefault, 5, cfg);
  assert.deepEqual(recentDefault.map((s) => s.session_id), ['n1']);

  cleanupSandbox(sb);
});

test('project-resolver: falls back to sessions/ JSONL scan when state DB is absent', () => {
  const sb = makeSandbox('resolver-fallback');
  const repoA = path.join(sb.root, 'repoA');
  fs.mkdirSync(repoA, { recursive: true });
  const f1 = writeSession(sb, { id: 'f1', cwd: repoA, user: 'u', assistant: 'a', commands: [], files: ['src/x.ts'] });
  // no state_*.sqlite created
  const cfg = getConfig({ codexHome: sb.codexHome });
  const project = resolveProject({ cwd: repoA }, cfg);
  assert.equal(project.codex_project_id, null);
  assert.deepEqual(project.roots, [repoA]);
  assert.equal(project.name, 'repoA');
  const sessions = listRecentSessions(project, 5, cfg);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].session_id, 'f1');
  assert.equal(sessions[0].transcript_path, f1);

  const outside = resolveProject({ cwd: path.join(sb.root, 'elsewhere') }, cfg);
  assert.equal(outside.project_key, DEFAULT_PROJECT_KEY);
  cleanupSandbox(sb);
});

test('project-resolver: picks the newest state_<N>.sqlite and tolerates upgraded schemas', () => {
  const sb = makeSandbox('resolver-statever');
  const repoA = path.join(sb.root, 'repoA');
  fs.mkdirSync(repoA, { recursive: true });
  const f1 = writeSession(sb, { id: 'v1', cwd: repoA, user: 'u', assistant: 'a', commands: [], files: [] });
  // older DB has a different project; newer DB (state_7) has the real mapping
  createFakeCodexState(
    sb.codexHome,
    { projects: [{ id: 'old', name: 'Old', roots: ['/nonexistent'] }], threads: [] },
    'state_2.sqlite',
  );
  createFakeCodexState(
    sb.codexHome,
    {
      projects: [{ id: 'new-proj', name: 'New Repo', roots: [repoA] }],
      threads: [{ id: 'v1', project_id: 'new-proj', cwd: repoA, rollout_path: f1, recency_at_ms: 1 }],
    },
    'state_7.sqlite',
  );
  const cfg = getConfig({ codexHome: sb.codexHome });
  const p = resolveProject({ cwd: repoA }, cfg);
  assert.equal(p.codex_project_id, 'new-proj');
  assert.equal(p.name, 'New Repo');

  // Corrupt newest DB → resolver degrades gracefully instead of throwing
  fs.writeFileSync(path.join(sb.codexHome, 'state_8.sqlite'), 'not a sqlite file');
  const p2 = resolveProject({ cwd: repoA }, cfg);
  assert.equal(p2.codex_project_id, 'new-proj');
  cleanupSandbox(sb);
});