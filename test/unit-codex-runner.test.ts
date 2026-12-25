import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getConfig } from '../src/config';
import {
  buildCodexArgs,
  CodexRunner,
  extractJsonFromText,
  parseCodexJsonl,
} from '../src/llm/codex-runner';

test('codex-runner: argv contains the hard isolation flags in both capability modes', () => {
  const base = { schemaPath: '/tmp/schema.json', prompt: 'PROMPT' };
  const a = buildCodexArgs({ ...base, caps: { noReadMemories: true, skipGitRepoCheck: true } });
  for (const required of ['exec', '--ephemeral', '--disable', 'hooks', '--sandbox', 'read-only', '--output-schema', '/tmp/schema.json', '--json', '--no-read-memories', '--skip-git-repo-check']) {
    assert.ok(a.includes(required), `missing ${required} in ${JSON.stringify(a)}`);
  }
  assert.ok(a.indexOf('--disable') + 1 === a.indexOf('hooks'), '--disable must be followed by hooks');
  assert.equal(a[a.length - 1], 'PROMPT');

  // older codex without --no-read-memories / --skip-git-repo-check fallbacks
  const b = buildCodexArgs({ ...base, caps: { noReadMemories: false, skipGitRepoCheck: false } });
  assert.ok(!b.includes('--no-read-memories'));
  assert.ok(!b.includes('--skip-git-repo-check'));
  const ci = b.indexOf('-c');
  assert.ok(ci >= 0 && b[ci + 1] === 'features.memories=false');

  const c = buildCodexArgs({ ...base, caps: { noReadMemories: true, skipGitRepoCheck: false }, model: 'gpt-5.2-codex' });
  const mi = c.indexOf('-m');
  assert.ok(mi >= 0 && c[mi + 1] === 'gpt-5.2-codex');
});

test('codex-runner: parses JSONL agent messages and turn usage; falls back to raw text', () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"thinking"}}',
    '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"{\\"operations\\":[{\\"op\\":\\"create\\"}]}"}}',
    '{"type":"turn.completed","usage":{"input_tokens":123,"output_tokens":45}}',
  ].join('\n');
  const p = parseCodexJsonl(stdout);
  assert.equal(p.text, '{"operations":[{"op":"create"}]}');
  assert.deepEqual(p.usage, { input_tokens: 123, output_tokens: 45 });
  assert.equal(p.eventCount, 5);

  const raw = parseCodexJsonl('plain text answer\nnot jsonl');
  assert.equal(raw.text, 'plain text answer\nnot jsonl');
  assert.equal(raw.eventCount, 0);

  assert.deepEqual(extractJsonFromText('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJsonFromText('prefix {"b":[1,2]} suffix'), { b: [1, 2] });
  assert.throws(() => extractJsonFromText('no json here'), /Could not extract JSON/);
});

test('codex-runner: spawns the binary with isolated env/args and returns structured result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-codex-'));
  const fakeBin = path.join(dir, 'fake-codex.sh');
  const argsFile = path.join(dir, 'args.txt');
  fs.writeFileSync(
    fakeBin,
    `#!/bin/sh
if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then
  echo "  --no-read-memories"
  echo "  --skip-git-repo-check"
  exit 0
fi
printf 'ARGS:' > "${argsFile}"
for a in "$@"; do printf '%s\\n' "$a" >> "${argsFile}"; done
printf 'INTERNAL:%s\\n' "$SMARTER_MEMORY_INTERNAL" >> "${argsFile}"
cat <<'JSON'
{"type":"thread.started","thread_id":"t1"}
{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"{\\"operations\\":[]}"}}
{"type":"turn.completed","usage":{"input_tokens":21,"output_tokens":7}}
JSON
`,
    { mode: 0o755 },
  );

  const cfg = getConfig({ codexBin: fakeBin, codexTimeoutMs: 10_000 });
  const runner = new CodexRunner(cfg);
  const res = await runner.run({
    system: 'SYS',
    prompt: 'PROMPT BODY',
    outputSchema: { type: 'object', properties: { operations: { type: 'array' } } },
    purpose: 'deposit_extract',
  });

  assert.deepEqual(res.json, { operations: [] });
  assert.deepEqual(res.usage, { input_tokens: 21, output_tokens: 7 });
  assert.equal(res.channel, 'codex');
  assert.equal(res.model, 'codex');

  const recorded = fs.readFileSync(argsFile, 'utf8');
  assert.match(recorded, /^ARGS:exec\n--ephemeral\n--disable\nhooks\n--sandbox\nread-only\n--output-schema\n/);
  assert.match(recorded, /\n--json\n--no-read-memories\n--skip-git-repo-check\n/);
  assert.match(recorded, /\[SYSTEM INSTRUCTIONS\]\nSYS\n\n\[TASK\]\nPROMPT BODY/);
  assert.match(recorded, /INTERNAL:1/, 'codex child must carry SMARTER_MEMORY_INTERNAL=1 to avoid hook recursion');
  // schema temp file is cleaned up
  const schemaPath = recorded.match(/--output-schema\n(\S+)/)?.[1];
  assert.ok(schemaPath);
  assert.equal(fs.existsSync(schemaPath), false);

  // timeout path
  const slowBin = path.join(dir, 'slow-codex.sh');
  fs.writeFileSync(slowBin, '#!/bin/sh\nif [ "$2" = "--help" ]; then exit 0; fi\nsleep 5\n', { mode: 0o755 });
  const slowRunner = new CodexRunner(getConfig({ codexBin: slowBin, codexTimeoutMs: 300 }));
  await assert.rejects(
    slowRunner.run({ system: 's', prompt: 'p', outputSchema: { type: 'object' }, purpose: 'deposit_extract' }),
    /timed out/,
  );

  // missing binary path
  const missingRunner = new CodexRunner(getConfig({ codexBin: path.join(dir, 'does-not-exist'), codexTimeoutMs: 1000 }));
  await assert.rejects(
    missingRunner.run({ system: 's', prompt: 'p', outputSchema: { type: 'object' }, purpose: 'deposit_extract' }),
    /codex binary not found|ENOENT/,
  );

  fs.rmSync(dir, { recursive: true, force: true });
});