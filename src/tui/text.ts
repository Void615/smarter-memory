/**
 * Terminal text helpers for the zero-dependency TUI.
 * East-Asian wide characters count as 2 columns so borders and columns stay aligned.
 */

export const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

export const CODES = {
  reset: '0',
  bold: '1',
  dim: '2',
  inverse: '7',
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
  gray: '90',
} as const;

export function paint(text: string, code: string, enabled = true): string {
  if (!enabled || !code) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

export function stripAnsi(text: string): string {
  return String(text).replace(ANSI_RE, '');
}

function isCombining(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200b ||
    cp === 0x200d ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  );
}

function isWide(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isCombining(cp)) return 0;
  return isWide(cp) ? 2 : 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) width += charWidth(ch);
  return width;
}

/** Truncate to a visible column width, appending an ellipsis when cut. */
export function truncateToWidth(text: string, width: number, ellipsis = '…'): string {
  const plain = stripAnsi(text);
  if (width <= 0) return '';
  if (displayWidth(plain) <= width) return plain;
  const eWidth = displayWidth(ellipsis);
  const budget = Math.max(0, width - eWidth);
  let out = '';
  let used = 0;
  for (const ch of plain) {
    const w = charWidth(ch);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return out + ellipsis;
}

export function padEndWidth(text: string, width: number): string {
  const w = displayWidth(text);
  return text + ' '.repeat(Math.max(0, width - w));
}

export function padStartWidth(text: string, width: number): string {
  const w = displayWidth(text);
  return ' '.repeat(Math.max(0, width - w)) + text;
}

/** Hard-wrap plain text into lines of at most `width` visible columns. */
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(1, width);
  const lines: string[] = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    if (rawLine === '') {
      lines.push('');
      continue;
    }
    let cur = '';
    let curW = 0;
    const isWord = (c: string | undefined) => !!c && /[A-Za-z0-9_\-.:/=@]/.test(c);
    for (const ch of rawLine) {
      const w = charWidth(ch);
      if (curW + w > max && cur.length > 0) {
        // Prefer breaking ASCII runs at a space instead of mid-word (paths, provider ids, URLs).
        let keep = cur.length;
        if (isWord(ch) && isWord(cur[cur.length - 1])) {
          const sp = cur.lastIndexOf(' ');
          if (sp > 0 && sp >= cur.length * 0.4) keep = sp;
        }
        const head = cur.slice(0, keep).replace(/ +$/, '');
        const tail = cur.slice(keep).replace(/^ +/, '');
        lines.push(head);
        cur = tail;
        curW = displayWidth(tail);
      }
      cur += ch;
      curW += w;
    }
    lines.push(cur);
  }
  return lines;
}

export function wrapWithPrefix(prefix: string, text: string, width: number): string[] {
  const prefixW = displayWidth(prefix);
  const content = wrapText(text, Math.max(8, width - prefixW));
  return content.map((l, i) => (i === 0 ? prefix + l : ' '.repeat(prefixW) + l));
}

/** Draw a full-width horizontal rule using box-drawing characters. */
export function hline(width: number, ch = '─'): string {
  const w = Math.max(1, width);
  return (ch === '─' ? '─' : ch).repeat(w);
}

/** Replace control characters (except newline/tab) so foreign content cannot inject ANSI escapes. */
export function sanitize(text: string): string {
  return String(text ?? '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}