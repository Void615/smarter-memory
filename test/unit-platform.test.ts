import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { entryIsOurs, removeManagedBlock } from '../src/adapters/codex';
import { cleanupIpcPath, defaultIpcPath, formatHookCommand, isNamedPipe, isWindows, normalizePathKey, secureIpcPath } from '../src/platform';
import { removeAgentsManagedBlock } from '../src/recall-instructions';
import { extractFilePaths } from '../src/session-reader';
import { atomicWriteFileSync, isPathWithin, normalizeErrorText } from '../src/util';

test('platform: defaultIpcPath returns Named Pipe on Windows and Unix socket on POSIX', () => {
  const dir = path.join(os.tmpdir(), 'sm-ipc-test');
  const ipc = defaultIpcPath(dir);
  if (isWindows) {
    assert.equal(isNamedPipe(ipc), true);
    assert.match(ipc, /^\\\\\.\\pipe\\sm-[0-9a-f]{12}$/);
    // Drive-letter / casing differences must hash to the same pipe on Windows.
    assert.equal(defaultIpcPath(dir.toLowerCase()), defaultIpcPath(dir.toUpperCase()));
  } else {
    assert.equal(isNamedPipe(ipc), false);
    assert.match(ipc, /sm-[0-9a-f]{12}\.sock$/);
  }
  assert.doesNotThrow(() => secureIpcPath(ipc));
  assert.doesNotThrow(() => cleanupIpcPath(ipc));
});

test('platform: normalizePathKey and isPathWithin handle platform casing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-case-'));
  try {
    const child = path.join(root, 'src', 'index.ts');
    assert.equal(isPathWithin(child, root), true);
    if (isWindows) {
      assert.equal(normalizePathKey(root.toLowerCase()), normalizePathKey(root.toUpperCase()));
      assert.equal(isPathWithin(child.toLowerCase(), root.toUpperCase()), true);
      assert.equal(isPathWithin(child.replace(/^[A-Za-z]:/, (d) => d.toLowerCase()), root.replace(/^[A-Za-z]:/, (d) => d.toUpperCase())), true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('platform: atomicWriteFileSync writes and overwrites cleanly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-atomic-'));
  try {
    const file = path.join(root, 'nested', 'state.json');
    atomicWriteFileSync(file, '{"v":1}\n');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"v":1}\n');
    atomicWriteFileSync(file, '{"v":2}\n');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"v":2}\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('platform: extractFilePaths recognizes Windows backslashes and drive letters', () => {
  const text = 'Modified src\\config.ts, .\\src\\platform.ts, C:\\Users\\dev\\repo\\app.ts and lib/util.ts';
  const files = extractFilePaths(text);
  assert.ok(files.includes('src/config.ts'), `got ${JSON.stringify(files)}`);
  assert.ok(files.includes('src/platform.ts'), `got ${JSON.stringify(files)}`);
  assert.ok(files.includes('C:/Users/dev/repo/app.ts'), `got ${JSON.stringify(files)}`);
  assert.ok(files.includes('lib/util.ts'), `got ${JSON.stringify(files)}`);
});

test('platform: normalizeErrorText scrubs both POSIX and Windows temp paths', () => {
  assert.match(normalizeErrorText('ENOENT: open /tmp/smtest-123/foo.json'), /<path>/);
  assert.match(normalizeErrorText('ENOENT: open C:\\Users\\Void\\AppData\\Local\\Temp\\smtest-123\\foo.json'), /<path>/);
});

test('platform: entryIsOurs and managed block removal handle Windows backslashes and CRLF', () => {
  assert.equal(
    entryIsOurs({ hooks: [{ command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\smarter-memory\\dist\\shell\\hook.js" Stop' }] }),
    true,
  );
  const toml = 'model = "gpt-5"\r\n\r\n# >>> smarter-memory (managed) >>>\r\n[mcp_servers.smarter-memory]\r\ncommand = "node"\r\n# <<< smarter-memory (managed) <<<\r\n\r\nother = 1\r\n';
  const removedToml = removeManagedBlock(toml);
  assert.equal(removedToml.removed, true);
  assert.equal(removedToml.text, 'model = "gpt-5"\r\n\r\nother = 1');

  const md = '# Title\r\n\r\n<!-- >>> smarter-memory (managed) >>> -->\r\nhello\r\n<!-- <<< smarter-memory (managed) <<< -->\r\n\r\n# Tail\r\n';
  const removedMd = removeAgentsManagedBlock(md);
  assert.equal(removedMd.removed, true);
  assert.equal(removedMd.text, '# Title\r\n\r\n# Tail');
});

test('platform: formatHookCommand uses PowerShell call operator on Windows and double quotes on POSIX', () => {
  const posixCmd = formatHookCommand('/usr/local/bin/node', '/repo/dist/shell/hook.js', ['Stop'], false);
  assert.equal(posixCmd, '"/usr/local/bin/node" "/repo/dist/shell/hook.js" Stop');

  const winCmd = formatHookCommand(
    'C:\\Program Files\\nodejs\\node.exe',
    "C:\\Users\\O'Neil\\$dev\\smarter-memory\\dist\\shell\\hook.js",
    ['Stop'],
    true,
  );
  assert.equal(
    winCmd,
    "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\O''Neil\\$dev\\smarter-memory\\dist\\shell\\hook.js' Stop",
  );
  assert.equal(entryIsOurs({ hooks: [{ command: winCmd }] }), true);
});
