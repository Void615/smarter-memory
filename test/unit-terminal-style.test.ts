import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTerminalStyle,
  displayWidth,
  middleTruncate,
  padDisplay,
  renderColumns,
  shortenPath,
  stripAnsi,
} from '../src/terminal-style';

test('displayWidth counts CJK as two columns and ignores ANSI escapes', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('中文'), 4);
  assert.equal(displayWidth('A中'), 3);
  const style = createTerminalStyle(true);
  assert.equal(displayWidth(style.accent('中文')), 4);
  assert.equal(stripAnsi(style.accent('中文')), '中文');
});

test('padDisplay and renderColumns align mixed-width and styled cells by visible width', () => {
  assert.equal(padDisplay('中', 4), '中  ');
  assert.equal(padDisplay('中', 4, 'right'), '  中');
  const style = createTerminalStyle(true);
  const lines = renderColumns([
    ['编号', '宿主'],
    ['1', style.accent('中文')],
  ]);
  assert.equal(stripAnsi(lines[0]), '编号  宿主');
  assert.equal(stripAnsi(lines[1]), '1     中文');
  assert.ok(lines[1].includes('\x1b['));
});

test('middleTruncate keeps both ends within the width budget', () => {
  const out = middleTruncate('/very/long/project/path/.smemory/config.yaml', 24);
  assert.ok(displayWidth(out) <= 24);
  assert.ok(out.includes('…'));
  assert.ok(out.startsWith('/very'));
  assert.ok(out.endsWith('.yaml'));
  assert.equal(middleTruncate('short', 10), 'short');
});

test('shortenPath replaces home and cwd prefixes', () => {
  const roots = { home: '/Users/me', cwd: '/Users/me/work/shop' };
  assert.equal(shortenPath('/Users/me/work/shop/.smemory', roots), '~/work/shop/.smemory');
  assert.equal(shortenPath('/Users/me', roots), '~');
  assert.equal(shortenPath('/tmp/other', { cwd: '/tmp/other' }), '.');
  assert.equal(shortenPath('/tmp/other/sub', { cwd: '/tmp/other' }), './sub');
  assert.equal(shortenPath('/var/data', roots), '/var/data');
  // Backslash paths are recognized on any platform (Windows users and mixed inputs).
  assert.equal(shortenPath('C:\\Users\\me\\work\\shop', { home: 'C:\\Users\\me' }), '~\\work\\shop');
});

test('createTerminalStyle(false) returns plain text', () => {
  const style = createTerminalStyle(false);
  assert.equal(style.enabled, false);
  assert.equal(style.bold('x'), 'x');
  assert.equal(style.dim('x'), 'x');
  assert.equal(style.accent('x'), 'x');
  assert.equal(style.green('x'), 'x');
  assert.equal(style.yellow('x'), 'x');
  assert.equal(style.red('x'), 'x');
});
