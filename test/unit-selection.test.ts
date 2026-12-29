import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HarnessId } from '../src/adapters/types';
import { sourceKeyFor, type SessionRef, type SourceProject } from '../src/discovery';
import { INTERNAL_PROMPT_MARKER } from '../src/llm/agy-runner';
import { selectSessions } from '../src/selection';
import { readTranscript } from '../src/session-reader';
import { sessionKey } from '../src/session-key';
import type { Settings } from '../src/types';
import { sha256 } from '../src/util';

const DAY_MS = 24 * 60 * 60 * 1000;
const SHOP = '/work/shop';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sm-selection-${prefix}-`));
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function sourceProject(harness: HarnessId, sessions: SessionRef[], projectId = SHOP): SourceProject {
  const sourceKey = sourceKeyFor(harness, projectId);
  return {
    harness,
    projectId,
    sourceKey,
    name: path.basename(projectId),
    root: projectId,
    sessions,
  };
}

function sessionRef(sourceKey: string, sessionId: string, file: string, lastActiveMs: number): SessionRef {
  return { sourceKey, sessionId, path: file, lastActiveMs };
}

function writeFile(root: string, name: string, lines: string[]): string {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function codexRecord(ts: number, role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({
    timestamp: new Date(ts).toISOString(),
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    },
  });
}

function codexMeta(ts: number, id: string, cwd: string): string {
  return JSON.stringify({ timestamp: new Date(ts).toISOString(), type: 'session_meta', payload: { id, cwd } });
}

function claudeRecord(ts: number, id: string, role: 'user' | 'assistant', text: string, idx: number): string {
  return JSON.stringify({
    timestamp: new Date(ts).toISOString(),
    type: role,
    sessionId: id,
    cwd: SHOP,
    uuid: `${id}-${idx}`,
    message: { role, content: text },
  });
}

function agyRecord(ts: number, step: number, type: 'USER_INPUT' | 'PLANNER_RESPONSE', content: string): string {
  return JSON.stringify({ step_index: step, type, content, timestamp: new Date(ts).toISOString() });
}

function reasonFor(skipped: Array<{ sourceKey: string; sessionId: string; reason: string }>, sourceKey: string, id: string): string | undefined {
  return skipped.find((s) => s.sourceKey === sourceKey && s.sessionId === id)?.reason;
}

test('selection: filters internal/current/unchanged/out-of-window before applying the per-source cold-start cap', () => {
  const root = makeTempDir('cold');
  try {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const codexKey = sourceKeyFor('codex', SHOP);
    const claudeKey = sourceKeyFor('claude', SHOP);

    const aRefs: SessionRef[] = [];
    for (let i = 1; i <= 8; i++) {
      const file = writeFile(root, `a/a-${i}.jsonl`, [`{"id":"a-${i}","text":"session ${i}"}`]);
      aRefs.push(sessionRef(codexKey, `a-${i}`, file, now - i * 60_000));
    }

    const boundaryFile = writeFile(root, 'a/a-boundary.jsonl', ['{"id":"a-boundary"}']);
    const boundaryRef = sessionRef(codexKey, 'a-boundary', boundaryFile, now - 7 * DAY_MS);

    const currentFile = writeFile(root, 'a/a-current.jsonl', ['{"id":"a-current"}']);
    const currentRef = sessionRef(codexKey, 'a-current', currentFile, now - 5_000);

    const unchangedContent = '{"id":"a-unchanged","text":"already imported"}\n';
    const unchangedFile = path.join(root, 'a/a-unchanged.jsonl');
    fs.writeFileSync(unchangedFile, unchangedContent);
    const unchangedRef = sessionRef(codexKey, 'a-unchanged', unchangedFile, now - 10_000);

    const internalFile = writeFile(root, 'a/a-internal.jsonl', [
      JSON.stringify({ role: 'user', content: `${INTERNAL_PROMPT_MARKER}\ngenerate memory` }),
    ]);
    const internalRef = sessionRef(codexKey, 'a-internal', internalFile, now - 15_000);

    const aProject = sourceProject('codex', [
      ...aRefs,
      boundaryRef,
      currentRef,
      unchangedRef,
      internalRef,
    ]);

    const bRefs: SessionRef[] = [];
    for (let i = 1; i <= 3; i++) {
      const file = writeFile(root, `b/b-${i}.jsonl`, [`{"id":"b-${i}","text":"session ${i}"}`]);
      bRefs.push(sessionRef(claudeKey, `b-${i}`, file, now - i * 60_000));
    }
    const bProject = sourceProject('claude', bRefs);

    const processedHashes = { [sessionKey(unchangedRef)]: sha256(unchangedContent) };
    const result = selectSessions(
      [aProject, bProject],
      {
        mode: 'cold',
        windowDays: 7,
        limit: 5,
        enabledAt: now,
        currentSession: sessionKey(currentRef),
        processedHashes,
      },
      now,
    );

    assert.deepEqual(
      result.selected.map((x) => x.sourceKey),
      [...Array(5).fill(codexKey), ...Array(3).fill(claudeKey)],
    );
    assert.deepEqual(
      result.selected.map((x) => x.sessionId),
      ['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'b-1', 'b-2', 'b-3'],
    );

    assert.equal(reasonFor(result.skipped, codexKey, 'a-boundary'), 'out_of_window');
    assert.equal(reasonFor(result.skipped, codexKey, 'a-current'), 'current_session');
    assert.equal(reasonFor(result.skipped, codexKey, 'a-unchanged'), 'unchanged');
    assert.equal(reasonFor(result.skipped, codexKey, 'a-internal'), 'internal');
    for (const id of ['a-6', 'a-7', 'a-8']) {
      assert.equal(reasonFor(result.skipped, codexKey, id), 'limit_exceeded');
    }
    assert.equal(result.skipped.some((s) => s.sourceKey === claudeKey), false);
  } finally {
    cleanup(root);
  }
});

test('selection: skipping history leaves the cold plan empty and the first hook never backfills old content', () => {
  const root = makeTempDir('skip');
  try {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const enabledAt = now - 3 * DAY_MS;
    const codexKey = sourceKeyFor('codex', SHOP);

    const staleAt = enabledAt - DAY_MS;
    const oldFile = writeFile(root, 'sessions/old.jsonl', [
      codexMeta(staleAt, 'old', SHOP),
      codexRecord(staleAt + 1_000, 'user', 'stale question'),
      codexRecord(staleAt + 2_000, 'assistant', 'stale answer'),
    ]);
    const oldRef = sessionRef(codexKey, 'old', oldFile, staleAt + 2_000);

    const newFile = writeFile(root, 'sessions/new.jsonl', [
      codexMeta(now - 70_000, 'new', SHOP),
      codexRecord(now - 60_000, 'user', 'fresh new-session question'),
      codexRecord(now - 50_000, 'assistant', 'fresh new-session answer'),
    ]);
    const newRef = sessionRef(codexKey, 'new', newFile, now - 50_000);

    // An old session reopened after enable: old turns predate the boundary, new turns follow it.
    const reopenedFile = writeFile(root, 'sessions/reopened.jsonl', [
      codexMeta(enabledAt - 2 * DAY_MS, 'reopened', SHOP),
      codexRecord(enabledAt - 2 * DAY_MS + 1_000, 'user', 'stale reopened question'),
      codexRecord(enabledAt - 2 * DAY_MS + 2_000, 'assistant', 'stale reopened answer'),
      codexRecord(now - 40_000, 'user', 'fresh question'),
      codexRecord(now - 30_000, 'assistant', 'fresh answer'),
    ]);
    const reopenedRef = sessionRef(codexKey, 'reopened', reopenedFile, now - 30_000);

    const currentFile = writeFile(root, 'sessions/current.jsonl', [
      codexMeta(now - 10_000, 'current', SHOP),
      codexRecord(now - 9_000, 'user', 'current session turn'),
    ]);
    const currentRef = sessionRef(codexKey, 'current', currentFile, now - 9_000);

    const project = sourceProject('codex', [oldRef, newRef, reopenedRef, currentRef]);

    const cold = selectSessions(
      [project],
      {
        mode: 'cold',
        windowDays: 7,
        limit: 5,
        coldStart: { mode: 'skip', limit: 5 },
        enabledAt,
        currentSession: sessionKey(currentRef),
      },
      now,
    );
    assert.deepEqual(cold.selected, []);
    for (const ref of [oldRef, newRef, reopenedRef]) {
      assert.equal(reasonFor(cold.skipped, codexKey, ref.sessionId), 'history_skipped');
    }

    const incremental = selectSessions(
      [project],
      {
        mode: 'incremental',
        windowDays: 7,
        enabledAt,
        currentSession: sessionKey(currentRef),
        processedHashes: {},
      },
      now,
    );
    assert.deepEqual(
      incremental.selected.map((x) => x.sessionId),
      ['reopened', 'new'],
    );
    assert.ok(incremental.selected.every((x) => x.incrementalFromMs === enabledAt));
    assert.equal(reasonFor(incremental.skipped, codexKey, 'old'), 'before_enable');
    assert.equal(reasonFor(incremental.skipped, codexKey, 'current'), 'current_session');

    // Reopened old session: only the post-boundary turns reach extraction.
    const reopenedEvents = readTranscript(reopenedFile, { afterMs: incremental.selected[0].incrementalFromMs });
    assert.deepEqual(reopenedEvents.users, ['fresh question']);
    assert.deepEqual(reopenedEvents.assistants, ['fresh answer']);

    // The full transcript still holds the old turns, so file mtime alone would have re-read them.
    const fullReopened = readTranscript(reopenedFile);
    assert.deepEqual(fullReopened.users, ['stale reopened question', 'fresh question']);
  } finally {
    cleanup(root);
  }
});

test('selection: old sessions skipped by the cold cap are not backfilled, but reopening them extracts only new turns', () => {
  const root = makeTempDir('cap-boundary');
  try {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const enabledAt = now - 2 * DAY_MS;
    const codexKey = sourceKeyFor('codex', SHOP);

    const refs: SessionRef[] = [];
    for (let i = 1; i <= 5; i++) {
      const file = writeFile(root, `recent-${i}.jsonl`, [
        codexMeta(now - i * 60_000, `recent-${i}`, SHOP),
        codexRecord(now - i * 60_000 + 1_000, 'user', `recent ${i}`),
      ]);
      refs.push(sessionRef(codexKey, `recent-${i}`, file, now - i * 60_000));
    }
    const oldAt = enabledAt - 12 * 60 * 60 * 1000;
    const oldFile = writeFile(root, 'old-capped.jsonl', [
      codexMeta(oldAt, 'old-capped', SHOP),
      codexRecord(oldAt + 1_000, 'user', 'capped old question'),
      codexRecord(oldAt + 2_000, 'assistant', 'capped old answer'),
    ]);
    const oldRef = sessionRef(codexKey, 'old-capped', oldFile, oldAt + 2_000);
    refs.push(oldRef);
    const project = sourceProject('codex', refs);

    const cold = selectSessions([project], { mode: 'cold', windowDays: 7, limit: 5, enabledAt }, now);
    assert.equal(cold.selected.length, 5);
    assert.equal(reasonFor(cold.skipped, codexKey, 'old-capped'), 'limit_exceeded');

    // A window-mode cold start has no cap; an explicit pick also bypasses the cap.
    const windowCold = selectSessions(
      [project],
      { mode: 'cold', windowDays: 7, limit: 5, coldStart: { mode: 'window', limit: 5 }, enabledAt },
      now,
    );
    assert.equal(windowCold.selected.length, 6);
    const explicitCold = selectSessions(
      [project],
      { mode: 'cold', windowDays: 7, limit: 5, enabledAt, explicitSessions: [sessionKey(oldRef)] },
      now,
    );
    assert.ok(explicitCold.selected.some((x) => x.sessionId === 'old-capped'));

    // Not reopened yet: incremental never backfills it.
    const beforeReopen = selectSessions(
      [project],
      { mode: 'incremental', windowDays: 7, enabledAt, processedHashes: {} },
      now,
    );
    assert.equal(beforeReopen.selected.some((x) => x.sessionId === 'old-capped'), false);
    assert.equal(reasonFor(beforeReopen.skipped, codexKey, 'old-capped'), 'before_enable');

    // Reopen after enable: only the appended turns are extracted.
    fs.appendFileSync(oldFile, `${codexRecord(now - 5_000, 'user', 'new turn after reopen')}\n`);
    const refsAfter = refs.map((r) => (r.sessionId === 'old-capped' ? { ...r, lastActiveMs: now - 5_000 } : r));
    const afterReopen = selectSessions(
      [sourceProject('codex', refsAfter)],
      { mode: 'incremental', windowDays: 7, enabledAt, processedHashes: {} },
      now,
    );
    const picked = afterReopen.selected.find((x) => x.sessionId === 'old-capped');
    assert.ok(picked);
    assert.equal(picked!.incrementalFromMs, enabledAt);
    const events = readTranscript(oldFile, { afterMs: picked!.incrementalFromMs });
    assert.deepEqual(events.users, ['new turn after reopen']);
    assert.deepEqual(events.assistants, []);
  } finally {
    cleanup(root);
  }
});

test('selection: explicit manual backfill crosses the window while unrelated sessions stay unrequested', () => {
  const root = makeTempDir('manual');
  try {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const enabledAt = now - 2 * DAY_MS;
    const codexKey = sourceKeyFor('codex', SHOP);

    const oldAt = now - 30 * DAY_MS;
    const oldFile = writeFile(root, 'old.jsonl', [
      codexMeta(oldAt, 'old', SHOP),
      codexRecord(oldAt + 1_000, 'user', 'ancient question'),
      codexRecord(oldAt + 2_000, 'assistant', 'ancient answer'),
    ]);
    const oldRef = sessionRef(codexKey, 'old', oldFile, oldAt + 2_000);

    const recentFile = writeFile(root, 'recent.jsonl', [
      codexMeta(now - 10_000, 'recent', SHOP),
      codexRecord(now - 9_000, 'user', 'recent turn'),
    ]);
    const recentRef = sessionRef(codexKey, 'recent', recentFile, now - 9_000);

    const result = selectSessions(
      [sourceProject('codex', [oldRef, recentRef])],
      {
        mode: 'manual',
        windowDays: 7,
        enabledAt,
        explicitSessions: [sessionKey(oldRef)],
        processedHashes: {},
      },
      now,
    );
    assert.deepEqual(result.selected.map((x) => x.sessionId), ['old']);
    assert.equal(result.selected[0].incrementalFromMs, undefined, 'backfill reads the full session');
    assert.equal(reasonFor(result.skipped, codexKey, 'recent'), 'not_requested');
    const events = readTranscript(result.selected[0].path);
    assert.deepEqual(events.users, ['ancient question']);
  } finally {
    cleanup(root);
  }
});

test('selection: same-directory sources keep separate progress, current-session exclusion, and enable policy', () => {
  const root = makeTempDir('sources');
  try {
    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const codexKey = sourceKeyFor('codex', SHOP);
    const claudeKey = sourceKeyFor('claude', SHOP);

    const content = '{"role":"user","content":"identical transcript"}\n';
    const codexFile = path.join(root, 'codex-shared.jsonl');
    const claudeFile = path.join(root, 'claude-shared.jsonl');
    fs.writeFileSync(codexFile, content);
    fs.writeFileSync(claudeFile, content);
    const codexRef = sessionRef(codexKey, 'shared-1', codexFile, now - 10_000);
    const claudeRef = sessionRef(claudeKey, 'shared-1', claudeFile, now - 10_000);
    const projects = [sourceProject('codex', [codexRef]), sourceProject('claude', [claudeRef])];

    // Progress keyed by sessionKey: codex processed, claude with the same ID is unaffected.
    const processed = selectSessions(
      projects,
      {
        mode: 'cold',
        windowDays: 7,
        limit: 5,
        enabledAt: now,
        processedHashes: { [sessionKey(codexRef)]: sha256(content) },
      },
      now,
    );
    assert.equal(reasonFor(processed.skipped, codexKey, 'shared-1'), 'unchanged');
    assert.deepEqual(processed.selected.map((x) => x.sourceKey), [claudeKey]);

    // Current-session exclusion is also source-qualified.
    const current = selectSessions(
      projects,
      { mode: 'cold', windowDays: 7, limit: 5, enabledAt: now, currentSession: sessionKey(codexRef) },
      now,
    );
    assert.equal(reasonFor(current.skipped, codexKey, 'shared-1'), 'current_session');
    assert.deepEqual(current.selected.map((x) => x.sourceKey), [claudeKey]);

    const baseSettings: Settings = {
      sources: ['codex', 'claude'],
      modules: {
        codex: { guidance: true, mcp: true, hook: true, dreaming: true, skill: true },
        antigravity: { guidance: true, mcp: true, hook: true, dreaming: true, skill: true },
        claude: { guidance: true, mcp: true, hook: true, dreaming: true, skill: true },
      },
      provider: { kind: 'codex' },
      autoEnable: true,
      windowDays: 7,
      coldStart: { mode: 'recent', limit: 5 },
      ignoreGit: true,
      overrides: {},
    };

    // Explicitly closed source only affects that source; the sibling in the same directory still runs.
    const closed = selectSessions(projects, {
      mode: 'cold',
      enabledAt: now,
      settings: { ...baseSettings, overrides: { [codexKey]: 'off' } },
    }, now);
    assert.equal(reasonFor(closed.skipped, codexKey, 'shared-1'), 'source_disabled');
    assert.deepEqual(closed.selected.map((x) => x.sourceKey), [claudeKey]);

    // Manual new-project policy: unseen projects stay disabled until explicitly enabled.
    const manualClosed = selectSessions(projects, {
      mode: 'cold',
      enabledAt: now,
      settings: { ...baseSettings, autoEnable: false },
    }, now);
    assert.equal(reasonFor(manualClosed.skipped, codexKey, 'shared-1'), 'not_enabled');
    assert.equal(reasonFor(manualClosed.skipped, claudeKey, 'shared-1'), 'not_enabled');
    const manualOn = selectSessions(projects, {
      mode: 'cold',
      enabledAt: now,
      settings: { ...baseSettings, autoEnable: false, overrides: { [claudeKey]: 'on' } },
    }, now);
    assert.equal(reasonFor(manualOn.skipped, codexKey, 'shared-1'), 'not_enabled');
    assert.deepEqual(manualOn.selected.map((x) => x.sourceKey), [claudeKey]);

    // Unselected harnesses never enable even with a stale explicit `on` override.
    const unselected = selectSessions(projects, {
      mode: 'cold',
      enabledAt: now,
      settings: {
        ...baseSettings,
        sources: ['codex'],
        autoEnable: false,
        overrides: { [claudeKey]: 'on' },
      },
    }, now);
    assert.equal(reasonFor(unselected.skipped, claudeKey, 'shared-1'), 'source_disabled');
  } finally {
    cleanup(root);
  }
});

test('transcript boundary: codex, claude, and antigravity parsers drop records at or before afterMs', () => {
  const root = makeTempDir('boundary');
  try {
    const boundary = Date.parse('2026-12-29T12:00:00.000Z');
    const before = boundary - 10_000;
    const after = boundary + 10_000;

    const codexFile = writeFile(root, 'codex.jsonl', [
      codexMeta(before, 'c1', SHOP),
      codexRecord(before, 'user', 'old codex question'),
      codexRecord(before + 1_000, 'assistant', 'old codex answer'),
      codexRecord(boundary, 'user', 'exact boundary codex'),
      codexRecord(after, 'user', 'new codex question'),
      codexRecord(after + 1_000, 'assistant', 'new codex answer'),
    ]);
    const codex = readTranscript(codexFile, { afterMs: boundary });
    assert.deepEqual(codex.users, ['new codex question']);
    assert.deepEqual(codex.assistants, ['new codex answer']);

    const claudeFile = writeFile(root, 'claude.jsonl', [
      claudeRecord(before, 'cl1', 'user', 'old claude question', 1),
      claudeRecord(before + 1_000, 'cl1', 'assistant', 'old claude answer', 2),
      claudeRecord(after, 'cl1', 'user', 'new claude question', 3),
      claudeRecord(after + 1_000, 'cl1', 'assistant', 'new claude answer', 4),
    ]);
    const claude = readTranscript(claudeFile, { afterMs: boundary });
    assert.deepEqual(claude.users, ['new claude question']);
    assert.deepEqual(claude.assistants, ['new claude answer']);

    const agyFile = writeFile(root, 'agy.jsonl', [
      agyRecord(before, 0, 'USER_INPUT', 'old agy content'),
      agyRecord(after, 1, 'USER_INPUT', 'new agy content'),
      agyRecord(after + 1_000, 2, 'PLANNER_RESPONSE', 'new agy answer'),
    ]);
    const agy = readTranscript(agyFile, { afterMs: boundary });
    assert.deepEqual(agy.users, ['new agy content']);
    assert.deepEqual(agy.assistants, ['new agy answer']);
  } finally {
    cleanup(root);
  }
});
