import { Category } from './types';

export const CONVENTION_RE =
  /(必须|禁止|不要|不得|约定|规范|红线|约束|convention|constraint|\bmust\b|\bnever\b|\balways\b)/i;
export const PITFALL_RE =
  /(=>\s*FAILED|error|exception|traceback|assertionerror|failed|失败|报错|踩坑|走不通|根因|root cause)/i;
export const RECENT_RE = /(决定|决策|取舍|重构|迁移|切换|改为|待续|TODO|decided|decision|next step)/i;

export interface CategorySignal {
  active: boolean;
  evidence: string[];
}

export function detectSignals(factPack: string): Record<Category, CategorySignal> {
  const lines = factPack.split('\n');
  const nonHeader = lines.filter((l) => l.trim() && !l.startsWith('#'));
  const pick = (re: RegExp, max = 6): string[] => {
    const out: string[] = [];
    for (const l of nonHeader) {
      if (re.test(l)) {
        out.push(l.trim().slice(0, 200));
        if (out.length >= max) break;
      }
    }
    return out;
  };

  const navEvidence: string[] = [];
  const filesSection = /## Files\n((?:- .+\n?)+)/.exec(factPack);
  const commandsSection = /## Commands\n((?:- .+\n?)+)/.exec(factPack);
  if (filesSection) {
    for (const l of filesSection[1].split('\n').filter(Boolean).slice(0, 3)) navEvidence.push(l.trim());
  }
  if (commandsSection) {
    for (const l of commandsSection[1].split('\n').filter(Boolean).slice(0, 3)) navEvidence.push(l.trim());
  }

  return {
    nav: { active: navEvidence.length > 0, evidence: navEvidence },
    convention: { active: false, evidence: pick(CONVENTION_RE) },
    pitfall: { active: false, evidence: pick(PITFALL_RE) },
    recent: { active: false, evidence: pick(RECENT_RE) },
  };
}

export function finalizeSignals(sig: Record<Category, CategorySignal>): Record<Category, CategorySignal> {
  sig.convention.active = sig.convention.evidence.length > 0;
  sig.pitfall.active = sig.pitfall.evidence.length > 0;
  sig.recent.active = sig.recent.evidence.length > 0;
  return sig;
}