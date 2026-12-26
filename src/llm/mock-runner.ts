import { clip, estimateTokens, normalizeErrorText, uniq } from '../util';
import { extractTagged, TAGS } from './prompts';
import { LLMRequest, LLMResult, LLMRunner } from './runner';

interface ParsedCommand {
  cmd: string;
  status: string;
  exit: number | null;
  summary: string;
}

function sectionLines(factPack: string, heading: string): string[] {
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
    const m = /^`(.+?)` => (OK|FAILED)(?: \\(exit=(-?\\d+)\\))? :: (.*)$/.exec(line);
    if (m) out.push({ cmd: m[1], status: m[2], exit: m[3] !== undefined ? Number(m[3]) : null, summary: m[4] });
  }
  return out;
}

/** Field names declared in the rendered prompt ("# 字段" block: `- name：desc`). */
function parseFieldNames(prompt: string): string[] {
  const m = /# 字段[^\n]*\n([\s\S]*?)(?:\n# |\n<<<|$)/.exec(prompt);
  if (!m) return [];
  const out: string[] = [];
  for (const line of m[1].split('\n')) {
    const mm = /^-\s*([a-zA-Z][a-zA-Z0-9_]*)\s*[：:]/.exec(line.trim());
    if (mm) out.push(mm[1]);
  }
  return out;
}

function pickFields(raw: Record<string, string>, allowed: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!v || !v.trim()) continue;
    if (allowed.length && !allowed.includes(k)) continue;
    out[k] = clip(v.trim(), 300);
  }
  if (Object.keys(out).length === 0 && allowed.length) {
    const first = Object.values(raw).find((v) => v && v.trim());
    if (first) out[allowed[0]] = clip(first.trim(), 300);
  }
  return out;
}

/** Text-bearing lines of the fact pack (user requests, assistant notes, key lines). */
function textLines(factPack: string): string[] {
  return uniq(
    ['User Requests', 'Assistant Notes', 'Key Lines']
      .flatMap((h) => sectionLines(factPack, h))
      .filter((l) => !l.startsWith('`'))
      .map((l) => l.replace(/^(?:约定|规则|规范|决定|决策|注意|TODO|经验|偏好)[:：]\s*/i, '').trim())
      .filter(Boolean),
  );
}

const PAGE_LINE_RE: Record<string, RegExp> = {
  convention: /(必须|禁止|不要|不得|约定|规范|红线|约束|convention|constraint|\bmust\b|\bnever\b|\balways\b)/i,
  recent: /(决定|决策|取舍|重构|迁移|切换|改为|待续|TODO|decided|decision|next step)/i,
  experience: /(经验|做法|套路|复盘|下次|以后|有效|奏效|learned|lesson|practice|pattern|playbook)/i,
  preference: /(偏好|喜欢|习惯|风格|口味|称呼|叫我|prefer|preference|style)/i,
  environment: /(环境|路径|CLI|lark-cli|凭证|token|代理|proxy|端口|安装|版本|npm|node|python|brew|PATH|HOME)/i,
  pointer: /(https?:\/\/|\.feishu\.|docx|wiki|看板|文档|链接|space_id|入口)/i,
  term: /(术语|简称|缩写|别名|指的是|含义|\baka\b|meaning)/i,
};

function firstMatch(lines: string[], re: RegExp): string | undefined {
  return lines.find((l) => re.test(l));
}

function basename(p: string): string {
  const s = p.replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

function dirOf(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : p;
}

function mockExtract(pageId: string, prompt: string): { operations: any[] } {
  const factPack = extractTagged(prompt, TAGS.FACT_PACK_OPEN, TAGS.FACT_PACK_CLOSE);
  if (!factPack) return { operations: [] };
  const allowed = parseFieldNames(prompt);
  const files = sectionLines(factPack, 'Files');
  const commands = parseCommands(factPack);
  const lines = textLines(factPack);
  const keyLines = sectionLines(factPack, 'Key Lines');
  const ok = commands.filter((c) => c.status === 'OK');
  const failed = commands.find((c) => c.status === 'FAILED');

  const mk = (title: string, fields: Record<string, string>, reason: string) => {
    const picked = pickFields(fields, allowed);
    if (!Object.keys(picked).length) return { operations: [] };
    return {
      operations: [{ op: 'create', title: clip(title, 50), fields: picked, reason: `mock:${pageId}` }],
    };
  };

  switch (pageId) {
    case 'nav': {
      if (!files.length && !commands.length) return { operations: [] };
      const top = files[0] ?? ok[0]?.cmd ?? commands[0]?.cmd ?? '';
      return mk(`导航 · ${basename(top)}`, {
        area: dirOf(top) || 'repo',
        what: files.length ? `涉及文件：${files.slice(0, 3).join('、')}` : '代码库常用操作',
        entry: top,
        howto: ok.length ? ok.map((c) => c.cmd).join('；') : commands.map((c) => c.cmd).join('；'),
      }, 'mock:nav');
    }
    case 'pitfall': {
      if (failed) {
        const err = failed.summary.trim();
        return mk(`避坑 · ${clip(err, 24)}`, {
          symptom: `命令 \`${failed.cmd}\` 失败：${err}`,
          cause: err,
          fix: '',
          where: files.slice(0, 2).join('、'),
        }, 'mock:pitfall');
      }
      const l = firstMatch(lines, /(踩坑|失败|报错|走不通|根因|error|failed|pitfall)/i);
      if (!l) return { operations: [] };
      return mk(`避坑 · ${clip(l, 24)}`, { symptom: l, cause: l, where: files.slice(0, 2).join('、') }, 'mock:pitfall-line');
    }
    case 'convention': {
      const l = firstMatch(lines, PAGE_LINE_RE.convention!);
      if (!l) return { operations: [] };
      return mk(`约定 · ${clip(l, 24)}`, { rule: l, scope: files.length ? dirOf(files[0]) : '项目' }, 'mock:convention');
    }
    case 'recent': {
      const l = firstMatch(lines, PAGE_LINE_RE.recent!);
      if (!l) return { operations: [] };
      return mk(`动态 · ${clip(l, 24)}`, { event: l, status: '进行中' }, 'mock:recent');
    }
    case 'experience': {
      const l = firstMatch(lines, PAGE_LINE_RE.experience!);
      if (!l) return { operations: [] };
      return mk(`经验 · ${clip(l, 24)}`, { scene: files.length ? dirOf(files[0]) : '同类任务', practice: l }, 'mock:experience');
    }
    case 'preference': {
      const l = firstMatch(lines, PAGE_LINE_RE.preference!) ?? firstMatch(keyLines, /(偏好|喜欢|习惯|不要)/);
      if (!l) return { operations: [] };
      return mk(`偏好 · ${clip(l, 24)}`, { who: '用户', pref: l }, 'mock:preference');
    }
    case 'environment': {
      const l = firstMatch(lines, PAGE_LINE_RE.environment!);
      if (!l) return { operations: [] };
      const cmd = ok[0]?.cmd ?? commands[0]?.cmd;
      return mk(`环境 · ${clip(l, 24)}`, { item: cmd ? basename(cmd.split(/\s+/)[0]) : '工具链', fact: l }, 'mock:environment');
    }
    case 'pointer': {
      const l = firstMatch(lines, PAGE_LINE_RE.pointer!);
      if (!l) return { operations: [] };
      const url = /(https?:\/\/\S+|[\w./-]+\.(?:md|feishu|docx|wiki)\S*)/i.exec(l)?.[1] ?? l;
      return mk(`指针 · ${clip(l, 24)}`, { name: clip(l, 30), loc: url, when: '需要查阅相关资料时' }, 'mock:pointer');
    }
    case 'term': {
      const l = firstMatch(lines, PAGE_LINE_RE.term!);
      if (!l) return { operations: [] };
      const term = /([\w.-]+)\s*(?:是|指的是|含义[:：]|means|:)/.exec(l)?.[1] ?? clip(l, 12);
      return mk(`术语 · ${clip(term, 20)}`, { term, meaning: l }, 'mock:term');
    }
    default: {
      // Custom page defined in project config: assistant conclusions first, then any high-signal line.
      const notes = sectionLines(factPack, 'Assistant Notes')
        .map((l) => l.replace(/^(?:约定|规则|规范|决定|决策|注意|TODO|经验|偏好)[:：]\s*/i, '').trim())
        .filter((l) => l.length >= 4);
      const l = notes[0] ?? lines.find((x) => x.length >= 4) ?? keyLines.find((x) => x.length >= 4);
      if (!l) return { operations: [] };
      const fields: Record<string, string> = {};
      for (const f of allowed) fields[f] = l;
      return mk(`${pageId} · ${clip(l, 24)}`, fields, `mock:${pageId}`);
    }
  }
}

function mockReconcile(prompt: string): { operations: any[] } {
  const raw = extractTagged(prompt, TAGS.OPS_OPEN, TAGS.OPS_CLOSE);
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { operations: parsed };
    if (parsed && Array.isArray(parsed.operations)) {
      // Drop exact duplicate titles among creates; keep everything else (deterministic guards still apply downstream).
      const seen = new Set<string>();
      const ops = [];
      for (const o of parsed.operations) {
        if (o && o.op === 'create') {
          const k = String(o.title ?? '').toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k);
        }
        ops.push(o);
      }
      return { operations: ops };
    }
  } catch {
    /* ignore */
  }
  return { operations: [] };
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
      const m = /^PAGE:\s*(\S+)/m.exec(req.prompt);
      json = mockExtract(m?.[1] ?? 'nav', req.prompt);
    } else if (req.purpose === 'deposit_reconcile') {
      json = mockReconcile(req.prompt);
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
      model: 'mock-heuristic-v2',
      duration_ms: Math.max(1, Date.now() - started),
      channel: 'mock',
    };
  }
}

// keep unused import referenced for callers relying on error fingerprint helper re-export
void normalizeErrorText;
