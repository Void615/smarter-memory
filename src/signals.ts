import { PageDef } from './types';

// Generic high-signal line filters used by Stage 1 when building the fact pack's "Key Lines".
export const CONVENTION_RE = /(always|never|\bmust\b|should|convention|prefer|记住|规范|约定|不要|必须)/i;
export const PITFALL_RE = /(pitfall|gotcha|watch out|注意|踩坑|不要用|avoid|caveat)/i;
export const RECENT_RE = /(currently|in progress|\btodo\b|next step|正在|目前|下一步|待办)/i;

export interface PageSignal {
  active: boolean;
  evidence: string[];
}

/**
 * Deterministic, 0-LLM page gate: each page declares `signals` (regex sources) in the config.
 * A page runs only when at least one line of the Stage1 fact pack matches. Pages without signals always run.
 */
export function detectPageSignal(page: PageDef, factPack: string): PageSignal {
  const sources = page.signals ?? [];
  if (!sources.length) return { active: true, evidence: [] };
  const regexes: RegExp[] = [];
  for (const s of sources) {
    try {
      regexes.push(new RegExp(s, 'i'));
    } catch {
      /* invalid regex in config → skip */
    }
  }
  if (!regexes.length) return { active: true, evidence: [] };
  // Some signals (e.g. nav) are multi-line anchors, so match against the whole fact pack first;
  // line-level matches are collected as evidence when the pattern is single-line.
  const lines = factPack
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'));
  const evidence: string[] = [];
  let active = false;
  for (const re of regexes) {
    const whole = factPack.match(re);
    if (!whole) continue;
    active = true;
    if (/\\n|\n/.test(re.source)) {
      const snippet = whole[0].replace(/\s+/g, ' ').trim().slice(0, 200);
      if (snippet && !evidence.includes(snippet)) evidence.push(snippet);
    } else {
      for (const l of lines) {
        if (re.test(l)) {
          const item = l.trim().slice(0, 200);
          if (!evidence.includes(item)) evidence.push(item);
        }
        if (evidence.length >= 6) break;
      }
    }
    if (evidence.length >= 6) break;
  }
  return { active, evidence: evidence.slice(0, 6) };
}

export function detectPageSignals(pages: PageDef[], factPack: string): Record<string, PageSignal> {
  const out: Record<string, PageSignal> = {};
  for (const p of pages) out[p.id] = detectPageSignal(p, factPack);
  return out;
}
