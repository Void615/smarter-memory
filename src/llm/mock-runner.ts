import { Category } from '../types';
import { CONVENTION_RE, PITFALL_RE, RECENT_RE } from '../signals';
import { clip, estimateTokens, normalizeErrorText, tokenize, uniq } from '../util';
import {
  extractTagged,
  TAGS,
} from './prompts';
import { LLMRequest, LLMResult, LLMRunner } from './runner';

interface ParsedCommand {
  cmd: string;
  status: string;
  exit: number | null;
  summary: string;
}

const STOP_TOKENS = new Set([
  '必须',
  '禁止',
  '不要',
  '不得',
  '约定',
  '决定',
  '决策',
  '注意',
  '规则',
  '规范',
  '可以',
  '需要',
  '通过',
  '使用',
  '应该',
  '推荐',
  '以及',
  '进行',
  '并且',
  '如果',
  '那么',
]);

function sectionLines(factPack: string, heading: string): string[] {
  // A combined fact pack may contain several sessions → collect every matching section.
  const re = new RegExp(`## ${heading}\\n((?:- .+\\n?)+)`, 'g');
  const out: string[] = [];
  for (const m of factPack.matchAll(re)) {
    for (const l of m[1].split('\n')) {
      const line = l.replace(/^- /, '').trim();
      if (line) out.push(line);
    }
  }
  return out;
}

function parseCommands(factPack: string): ParsedCommand[] {
  const out: ParsedCommand[] = [];
  for (const line of sectionLines(factPack, 'Commands')) {
    const m = /^`(.+?)` => (OK|FAILED)(?: \(exit=(-?\d+)\))? :: (.*)$/.exec(line);
    if (m) {
      out.push({
        cmd: m[1],
        status: m[2],
        exit: m[3] !== undefined ? Number(m[3]) : null,
        summary: m[4],
      });
    }
  }
  return out;
}

function stripSignalLabel(line: string): string {
  return line.replace(/^(?:约定|规则|规范|决定|决策|注意|TODO)[:：]\s*/i, '').trim();
}

function extractKeywords(line: string): string[] {
  const clean = stripSignalLabel(line);
  const segs = clean
    .split(/[，。；：、,.:;！？!?\s（）()"'`]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 16 && !STOP_TOKENS.has(s));
  return uniq(segs).slice(0, 5);
}

function mockExtract(category: Category, prompt: string): { operations: any[] } {
  const factPack = extractTagged(prompt, TAGS.FACT_PACK_OPEN, TAGS.FACT_PACK_CLOSE);
  if (!factPack) return { operations: [] };
  const files = sectionLines(factPack, 'Files');
  const commands = parseCommands(factPack);
  const keyLines = sectionLines(factPack, 'Key Lines');

  if (category === 'nav') {
    if (!files.length && !commands.length) return { operations: [] };
    const topFiles = files.slice(0, 3);
    const okCmds = commands.filter((c) => c.status === 'OK').map((c) => c.cmd);
    const allCmds = commands.map((c) => c.cmd);
    const title = `代码导航 · ${topFiles[0] ?? allCmds[0]}`;
    const contentParts: string[] = [];
    if (topFiles.length) contentParts.push(`关键文件：${topFiles.join('、')}`);
    if (okCmds.length) contentParts.push(`常用命令：${okCmds.join('；')}`);
    else if (allCmds.length) contentParts.push(`相关命令：${allCmds.join('；')}`);
    return {
      operations: [
        {
          op: 'create',
          category: 'nav',
          title,
          content: clip(contentParts.join('。'), 200),
          triggers: {
            paths: topFiles,
            commands: allCmds.slice(0, 4),
            keywords: topFiles.map((f) => f.split('/').pop() || f).slice(0, 3),
            error_fingerprints: [],
          },
          reason: 'mock:nav',
        },
      ],
    };
  }

  if (category === 'convention') {
    const line = keyLines.find((l) => CONVENTION_RE.test(l));
    if (!line) return { operations: [] };
    const clean = clip(stripSignalLabel(line), 200);
    return {
      operations: [
        {
          op: 'create',
          category: 'convention',
          title: `约定 · ${clip(clean, 26)}`,
          content: clean,
          triggers: { paths: [], commands: [], keywords: extractKeywords(line), error_fingerprints: [] },
          reason: 'mock:convention',
        },
      ],
    };
  }

  if (category === 'recent') {
    const line = keyLines.find((l) => RECENT_RE.test(l));
    if (!line) return { operations: [] };
    const clean = clip(stripSignalLabel(line), 200);
    return {
      operations: [
        {
          op: 'create',
          category: 'recent',
          title: `近期动态 · ${clip(clean, 24)}`,
          content: clean,
          triggers: { paths: [], commands: [], keywords: extractKeywords(line), error_fingerprints: [] },
          reason: 'mock:recent',
        },
      ],
    };
  }

  // pitfall
  const failed = commands.find((c) => c.status === 'FAILED');
  if (failed) {
    const err = failed.summary.trim();
    return {
      operations: [
        {
          op: 'create',
          category: 'pitfall',
          title: `避坑 · ${clip(err, 26)}`,
          content: clip(`命令 \`${failed.cmd}\` 失败：${err}`, 200),
          triggers: {
            paths: files.slice(0, 2),
            commands: [failed.cmd],
            keywords: extractKeywords(err),
            error_fingerprints: [normalizeErrorText(err)],
          },
          reason: 'mock:pitfall',
        },
      ],
    };
  }
  const pitLine = keyLines.find((l) => PITFALL_RE.test(l));
  if (pitLine) {
    const clean = clip(pitLine, 200);
    return {
      operations: [
        {
          op: 'create',
          category: 'pitfall',
          title: `避坑 · ${clip(clean, 26)}`,
          content: clean,
          triggers: { paths: [], commands: [], keywords: extractKeywords(pitLine), error_fingerprints: [] },
          reason: 'mock:pitfall-keyline',
        },
      ],
    };
  }
  return { operations: [] };
}

function mockReconcile(prompt: string): { operations: any[] } {
  const raw = extractTagged(prompt, TAGS.OPS_OPEN, TAGS.OPS_CLOSE);
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { operations: parsed };
    if (parsed && Array.isArray(parsed.operations)) return { operations: parsed.operations };
  } catch {
    /* ignore */
  }
  return { operations: [] };
}

function mockJudge(prompt: string): { ranked: Array<{ item_id: string; relevance: number }> } {
  const query = extractTagged(prompt, TAGS.QUERY_OPEN, TAGS.QUERY_CLOSE);
  const candRaw = extractTagged(prompt, TAGS.CANDIDATES_OPEN, TAGS.CANDIDATES_CLOSE);
  let candidates: any[] = [];
  try {
    candidates = JSON.parse(candRaw);
  } catch {
    candidates = [];
  }
  const qTokens = tokenize(query);
  if (!qTokens.length || !Array.isArray(candidates)) return { ranked: [] };
  const scored = candidates.map((c) => {
    const trig = c.triggers ?? {};
    const text = [
      c.title ?? '',
      c.content ?? '',
      ...(trig.keywords ?? []),
      ...(trig.paths ?? []),
      ...(trig.commands ?? []),
    ].join('\n');
    const cTokens = new Set(tokenize(text));
    let matched = 0;
    for (const t of qTokens) if (cTokens.has(t)) matched++;
    const relevance = Math.round((matched / qTokens.length) * 100) / 100;
    return { item_id: String(c.item_id ?? c.id ?? ''), relevance };
  });
  const ranked = scored.filter((s) => s.item_id && s.relevance > 0).sort((a, b) => b.relevance - a.relevance);
  return { ranked };
}

/**
 * Deterministic offline runner used for tests and for environments without a logged-in Codex.
 * It never calls the network: outputs are derived purely from the prompt content.
 */
export class MockRunner implements LLMRunner {
  name = 'mock';

  async run(req: LLMRequest): Promise<LLMResult> {
    const started = Date.now();
    let json: unknown;
    if (req.purpose === 'deposit_extract') {
      const m = /^CATEGORY:\s*(\w+)/m.exec(req.prompt);
      const category = (m?.[1] ?? 'nav') as Category;
      json = mockExtract(category, req.prompt);
    } else if (req.purpose === 'deposit_reconcile') {
      json = mockReconcile(req.prompt);
    } else if (req.purpose === 'judge_rerank') {
      json = mockJudge(req.prompt);
    } else {
      json = {};
    }
    const raw = JSON.stringify(json);
    return {
      json,
      raw,
      usage: {
        input_tokens: estimateTokens(req.system + req.prompt),
        output_tokens: estimateTokens(raw),
      },
      model: 'mock-heuristic-v1',
      duration_ms: Math.max(1, Date.now() - started),
      channel: 'mock',
    };
  }
}