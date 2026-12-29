import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import { depositSessions } from '../src/deposit/engine';
import { sourceKeyFor, type SessionRef } from '../src/discovery';
import { MockRunner } from '../src/llm/mock-runner';
import { defaultMemoryConfig } from '../src/memory-config';
import { resolveProject } from '../src/project-resolver';
import { sessionKey } from '../src/session-key';
import { Store } from '../src/store/store';
import { canonicalPath, sha256 } from '../src/util';
import { cleanupSandbox, makeSandbox, writeSession } from './helpers';

function sessionRef(sourceKey: string, sessionId: string): SessionRef {
  return { sourceKey, sessionId, path: `${sessionId}.jsonl`, lastActiveMs: Date.now() };
}

function tableNames(store: Store): string[] {
  return (
    store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>
  ).map((t) => t.name);
}

test('provenance: sessionKey encodes source and raw session ID without collisions', () => {
  const ws = canonicalPath('/tmp/shop');
  const codex = sessionRef(sourceKeyFor('codex', ws), 'shared-1');
  const claude = sessionRef(sourceKeyFor('claude', ws), 'shared-1');
  const otherSession = sessionRef(sourceKeyFor('codex', ws), 'shared-2');

  assert.notEqual(sessionKey(codex), sessionKey(claude));
  assert.notEqual(sessionKey(codex), sessionKey(otherSession));
  assert.equal(sessionKey(codex), sessionKey(sessionRef(codex.sourceKey, 'shared-1')));
  assert.deepEqual(JSON.parse(sessionKey(codex)), [codex.sourceKey, 'shared-1']);
});

test('provenance: same-ID sources keep separate progress and batch revisions list all candidate sources', async () => {
  const sb = makeSandbox('provenance-batch');
  try {
    const cfg = getConfig({
      cwd: sb.projectDir,
      home: sb.home,
      codexHome: sb.codexHome,
      geminiHome: sb.geminiHome,
      llmMode: 'mock',
    });
    const store = new Store(cfg.dbPath);
    const project = resolveProject({ cwd: sb.projectDir });
    store.upsertProject(project);
    const workspace = canonicalPath(sb.projectDir);
    const codexSource = sourceKeyFor('codex', workspace);
    const claudeSource = sourceKeyFor('claude', workspace);
    const config = defaultMemoryConfig();
    const runner = new MockRunner();

    // Two hosts have the same session ID in the same directory, with byte-identical transcripts.
    const codexPath = writeSession(
      sb,
      {
        id: 'shared-1',
        cwd: sb.projectDir,
        user: '约定：所有提交必须先跑 npm test。',
        assistant: '已确认提交前运行测试。',
        commands: [{ cmd: 'npm test', output: 'Tests: 12 passed', exit: 0 }],
        files: ['src/app.ts'],
      },
      path.join(sb.root, 'codex-sessions'),
    );
    const claudeDir = path.join(sb.root, 'claude-sessions');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudePath = path.join(claudeDir, 'shared-1.jsonl');
    fs.copyFileSync(codexPath, claudePath);
    const sharedHash = sha256(fs.readFileSync(codexPath));

    const codexKey = sessionKey(sessionRef(codexSource, 'shared-1'));
    const claudeKey = sessionKey(sessionRef(claudeSource, 'shared-1'));

    // Process only source A: source B's hash must not hit even though the ID and directory match.
    const onlyA = await depositSessions(store, runner, cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'shared-1', sourceKey: codexSource, transcript_path: codexPath, cwd: sb.projectDir }],
      kind: 'deposit',
      config,
    });
    assert.equal(onlyA.sessions_processed, 1);
    assert.equal(store.hasSessionHash(codexKey, sharedHash), true);
    assert.equal(store.hasSessionHash(claudeKey, sharedHash), false);
    assert.equal(store.getSession(claudeKey), null);
    assert.equal(store.hasSessionHash('shared-1', sharedHash), false, 'raw session IDs are not storage keys');

    // Single-source deposit records one precise reference and one batch source.
    const singleRevs = store
      .db.prepare('SELECT id, item_id FROM revisions WHERE project_key = ? ORDER BY id')
      .all(project.project_key) as Array<{ id: number; item_id: string }>;
    assert.ok(singleRevs.length > 0);
    for (const row of singleRevs) {
      assert.deepEqual(store.revisionSources(row.id), [codexKey]);
      const rev = store.listRevisions(row.item_id).find((r) => r.id === row.id)!;
      assert.equal(rev.session_id, 'shared-1');
      assert.deepEqual(rev.session_keys, [codexKey]);
    }

    // Repeating the same source is skipped without regenerating.
    const revsBeforeRepeat = store.latestRevisionId(project.project_key);
    const repeatA = await depositSessions(store, runner, cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'shared-1', sourceKey: codexSource, transcript_path: codexPath, cwd: sb.projectDir }],
      kind: 'deposit',
      config,
    });
    assert.equal(repeatA.sessions_processed, 0);
    assert.equal(repeatA.totals.llm_calls, 0);
    assert.deepEqual(repeatA.sessions_skipped, [{ session_id: 'shared-1', reason: 'already_deposited' }]);
    assert.equal(store.latestRevisionId(project.project_key), revsBeforeRepeat);

    // The other source with the same raw ID is a distinct progress row and can write into the same database.
    const onlyB = await depositSessions(store, runner, cfg, {
      projectKey: project.project_key,
      sessions: [{ session_id: 'shared-1', sourceKey: claudeSource, transcript_path: claudePath, cwd: sb.projectDir }],
      kind: 'deposit',
      config,
    });
    assert.equal(onlyB.sessions_processed, 1);
    assert.ok(store.getSession(codexKey));
    assert.ok(store.getSession(claudeKey));
    assert.equal(
      (store.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE project_key = ?').get(project.project_key) as { n: number }).n,
      2,
    );

    // A batch spanning both sources attributes every revision to all candidate source keys.
    const batchCodexPath = writeSession(
      sb,
      {
        id: 'batch-1',
        cwd: sb.projectDir,
        user: '约定：批量来源必须记录全部候选来源。',
        assistant: '已确认批量来源追踪约定。',
        commands: [{ cmd: 'npm run build', output: 'Build finished', exit: 0 }],
        files: ['src/batch.ts'],
      },
      path.join(sb.root, 'codex-batch'),
    );
    const batchClaudeDir = path.join(sb.root, 'claude-batch');
    fs.mkdirSync(batchClaudeDir, { recursive: true });
    const batchClaudePath = path.join(batchClaudeDir, 'batch-1.jsonl');
    fs.copyFileSync(batchCodexPath, batchClaudePath);
    const batchCodexKey = sessionKey(sessionRef(codexSource, 'batch-1'));
    const batchClaudeKey = sessionKey(sessionRef(claudeSource, 'batch-1'));

    const revsBeforeBatch = store.latestRevisionId(project.project_key);
    const batch = await depositSessions(store, runner, cfg, {
      projectKey: project.project_key,
      sessions: [
        { session_id: 'batch-1', sourceKey: codexSource, transcript_path: batchCodexPath, cwd: sb.projectDir },
        { session_id: 'batch-1', sourceKey: claudeSource, transcript_path: batchClaudePath, cwd: sb.projectDir },
      ],
      kind: 'deposit',
      config,
    });
    assert.equal(batch.sessions_processed, 2);
    const batchRevs = store
      .db.prepare('SELECT id, item_id FROM revisions WHERE project_key = ? AND id > ? ORDER BY id')
      .all(project.project_key, revsBeforeBatch) as Array<{ id: number; item_id: string }>;
    assert.ok(batchRevs.length > 0, 'batch should produce revisions');
    for (const row of batchRevs) {
      assert.deepEqual(store.revisionSources(row.id), [batchCodexKey, batchClaudeKey]);
      const rev = store.listRevisions(row.item_id).find((r) => r.id === row.id)!;
      assert.equal(rev.session_id, null, 'multi-session batches do not attribute to the first session');
      assert.deepEqual(rev.session_keys, [batchCodexKey, batchClaudeKey]);
    }

    store.close();
  } finally {
    cleanupSandbox(sb);
  }
});

test('provenance: schema v2 databases rebuild session progress without misattributing old revisions', () => {
  const sb = makeSandbox('provenance-migrate');
  try {
    const cfg = getConfig({ cwd: sb.projectDir, home: sb.home });
    fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true });
    const old = new DatabaseSync(cfg.dbPath);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES ('schema_version', '2');
      CREATE TABLE revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        action TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        reason TEXT,
        session_id TEXT,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        cwd TEXT,
        transcript_path TEXT,
        transcript_hash TEXT,
        deposit_count INTEGER NOT NULL DEFAULT 1,
        first_deposited_at INTEGER NOT NULL,
        last_deposited_at INTEGER NOT NULL
      );
      INSERT INTO revisions(item_id, project_key, action, session_id, source, created_at)
        VALUES ('itm_legacy', 'p_old', 'create', 'raw-session', 'bootstrap', 1);
      INSERT INTO sessions(session_id, project_key, transcript_hash, deposit_count, first_deposited_at, last_deposited_at)
        VALUES ('raw-session', 'p_old', 'legacy-hash', 1, 1, 1);
    `);
    old.close();

    const store = new Store(cfg.dbPath);
    try {
      assert.equal(store.getMeta('schema_version'), '3');
      const names = tableNames(store);
      assert.ok(names.includes('legacy_v2_sessions'), 'old progress table preserved aside');
      assert.equal(
        (store.db.prepare('SELECT COUNT(*) AS n FROM legacy_v2_sessions').get() as { n: number }).n,
        1,
      );
      assert.equal(
        (store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n,
        0,
        'progress is rebuilt under source-qualified keys',
      );

      const oldRev = store.listRevisions('itm_legacy')[0];
      assert.equal(oldRev.session_id, 'raw-session');
      assert.deepEqual(oldRev.session_keys, []);
      assert.deepEqual(store.revisionSources(oldRev.id), [], 'legacy revisions are not attributed to any harness');

      const sourceKey = sourceKeyFor('codex', canonicalPath(sb.projectDir));
      const key = sessionKey(sessionRef(sourceKey, 'raw-session'));
      assert.equal(store.hasSessionHash(key, 'legacy-hash'), false);
      store.recordSession({
        session_id: 'raw-session',
        source_key: sourceKey,
        project_key: 'p_old',
        transcript_hash: 'new-hash',
      });
      assert.equal(store.hasSessionHash(key, 'new-hash'), true);
      assert.equal(store.getSession(key)?.source_key, sourceKey);
      assert.equal(store.getSession(key)?.session_id, 'raw-session');

      const item = store.createItem({
        project_key: 'p_old',
        page: 'nav',
        title: 'migrated write',
        fields: { area: 'a' },
        source: 'deposit',
        session_id: 'raw-session',
        session_keys: [key],
      });
      const newRev = store.listRevisions(item.id)[0];
      assert.deepEqual(store.revisionSources(newRev.id), [key]);
      assert.deepEqual(newRev.session_keys, [key]);
    } finally {
      store.close();
    }
  } finally {
    cleanupSandbox(sb);
  }
});
