/**
 * Zero-dependency terminal styling for line-based CLI output.
 * Contract: style helpers are pure wrappers over SGR codes; width helpers measure visible text
 * (ANSI stripped, East Asian wide characters = 2) so columns stay aligned with or without color.
 */
export interface TerminalStyle {
  readonly enabled: boolean;
  bold(text: string): string;
  dim(text: string): string;
  accent(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  red(text: string): string;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

const CODES = {
  bold: '1',
  dim: '2',
  red: '31',
  green: '32',
  yellow: '33',
  accent: '36',
} as const;

function wrap(enabled: boolean, code: string, text: string): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export function createTerminalStyle(enabled: boolean): TerminalStyle {
  return {
    enabled,
    bold: (text) => wrap(enabled, CODES.bold, text),
    dim: (text) => wrap(enabled, CODES.dim, text),
    accent: (text) => wrap(enabled, CODES.accent, text),
    green: (text) => wrap(enabled, CODES.green, text),
    yellow: (text) => wrap(enabled, CODES.yellow, text),
    red: (text) => wrap(enabled, CODES.red, text),
  };
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x200d ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp < 32 ||
    (cp >= 0x7f && cp <= 0x9f)
  );
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2329 && cp <= 0x232a) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function charWidth(cp: number): number {
  if (isZeroWidth(cp)) return 0;
  return isWide(cp) ? 2 : 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charWidth(cp);
  }
  return width;
}

export function padDisplay(text: string, width: number, align: 'left' | 'right' = 'left'): string {
  const pad = width - displayWidth(text);
  if (pad <= 0) return text;
  return align === 'right' ? ' '.repeat(pad) + text : text + ' '.repeat(pad);
}

export function middleTruncate(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 1) return '…';
  const chars = Array.from(text);
  const target = maxWidth - 1;
  const leftBudget = Math.ceil(target / 2);
  const rightBudget = target - leftBudget;
  let left = '';
  let leftWidth = 0;
  for (const ch of chars) {
    const cp = ch.codePointAt(0)!;
    const w = charWidth(cp);
    if (leftWidth + w > leftBudget) break;
    left += ch;
    leftWidth += w;
  }
  let right = '';
  let rightWidth = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i];
    const cp = ch.codePointAt(0)!;
    const w = charWidth(cp);
    if (rightWidth + w > rightBudget) break;
    right = ch + right;
    rightWidth += w;
  }
  return `${left}…${right}`;
}

function underPrefix(child: string, parent: string): number | null {
  const same =
    process.platform === 'win32'
      ? child.toLowerCase() === parent.toLowerCase()
      : child === parent;
  if (same) return parent.length;
  if (
    child.length > parent.length &&
    (child[parent.length] === '/' || child[parent.length] === '\\') &&
    (process.platform === 'win32'
      ? child.slice(0, parent.length).toLowerCase() === parent.toLowerCase()
      : child.slice(0, parent.length) === parent)
  ) {
    return parent.length;
  }
  return null;
}

export function shortenPath(p: string, roots: { home?: string; cwd?: string }): string {
  const strip = (value: string): string => value.replace(/[\\/]+$/, '');
  const clean = strip(p) || p;
  const home = roots.home ? strip(roots.home) : '';
  if (home.length > 1) {
    const matched = underPrefix(clean, home);
    if (matched !== null) return '~' + clean.slice(matched);
  }
  const cwd = roots.cwd ? strip(roots.cwd) : '';
  if (cwd) {
    const matched = underPrefix(clean, cwd);
    if (matched !== null) return '.' + clean.slice(matched);
  }
  return p;
}

export function renderColumns(rows: string[][], gap = 2): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, displayWidth(cell));
    });
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : padDisplay(cell, widths[i] ?? displayWidth(cell))))
      .join(' '.repeat(gap))
      .replace(/\s+$/, ''),
  );
}
