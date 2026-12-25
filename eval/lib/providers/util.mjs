/** Parse tool-call arguments (object | JSON string) into a plain object; never throws. */
export function parseToolArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return { __parse_error: 'arguments must be a JSON object' };
  } catch (e) {
    return { __parse_error: `invalid JSON arguments: ${String(e.message || e).slice(0, 200)}` };
  }
}

export function clipText(text, max = 16000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = s.slice(0, Math.floor(max * 0.6));
  const tail = s.slice(-Math.floor(max * 0.35));
  return `${head}\n… [${s.length - head.length - tail.length} chars truncated] …\n${tail}`;
}

export function safeJsonStringify(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}