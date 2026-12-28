import { clip, estimateTokens, normalizeErrorText, uniq } from '../util';
import { DREAM_TAGS } from '../dream/prompts';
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
    const m = /^`(.+?)` => (OK|FAILED)(?: \(exit=(-?\d+)\))? :: (.*)$/.exec(line);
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
  environment: /(环境|路径|CLI|凭证|token|代理|proxy|端口|安装|版本|npm|node|python|brew|PATH|HOME)/i,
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

function mockExtractForPage(pageId: string, factPack: string, allowed: string[]): { operations: any[] } {
  const files = sectionLines(factPack, 'Files');
  const commands = parseCommands(factPack);
  const lines = textLines(factPack);
  const keyLines = sectionLines(factPack, 'Key Lines');
  const ok = commands.filter((c) => c.status === 'OK');
  const failed = commands.find((c) => c.status === 'FAILED');

  const mk = (title: string, fields: Record<string, string>, _reason: string) => {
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

function mockExtract(pageId: string, prompt: string): { operations: any[] } {
  const factPack = extractTagged(prompt, TAGS.FACT_PACK_OPEN, TAGS.FACT_PACK_CLOSE);
  if (!factPack) return { operations: [] };
  return mockExtractForPage(pageId, factPack, parseFieldNames(prompt));
}

function parseBatchSections(prompt: string): Array<{ pageId: string; allowed: string[] }> {
  const out: Array<{ pageId: string; allowed: string[] }> = [];
  const blockMatch = /# 页面定义与已有条目\n([\s\S]*?)(?:\n# |\n<<<|$)/.exec(prompt);
  if (!blockMatch) return out;
  for (const chunk of blockMatch[1].split(/(?=^## PAGE:)/m)) {
    const header = /^## PAGE:\s*([a-zA-Z][a-zA-Z0-9_-]*)\b[^\n]*\n([\s\S]*)$/.exec(chunk);
    if (!header) continue;
    const pageId = header[1];
    const body = header[2];
    const fieldStart = body.search(/^- 字段[^\n]*\n/m);
    const allowed: string[] = [];
    if (fieldStart >= 0) {
      const afterHeader = body.slice(fieldStart).replace(/^- 字段[^\n]*\n/, '');
      const fieldEnd = afterHeader.search(/^- 已有条目|\n## |\n# /m);
      const fieldBlock = fieldEnd >= 0 ? afterHeader.slice(0, fieldEnd) : afterHeader;
      for (const line of fieldBlock.split('\n')) {
        const fm = /^-\s*([a-zA-Z][a-zA-Z0-9_]*)\s*[：:]/.exec(line.trim());
        if (fm) allowed.push(fm[1]);
      }
    }
    out.push({ pageId, allowed });
  }
  return out;
}

function mockBatchExtract(prompt: string): { operations: any[] } {
  const factPack = extractTagged(prompt, TAGS.FACT_PACK_OPEN, TAGS.FACT_PACK_CLOSE);
  if (!factPack) return { operations: [] };
  const operations: any[] = [];
  for (const section of parseBatchSections(prompt)) {
    const res = mockExtractForPage(section.pageId, factPack, section.allowed);
    for (const op of res.operations) {
      operations.push({ page: section.pageId, ...op });
    }
  }
  return { operations };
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

interface ParsedDreamItem {
  id: string;
  page: string;
  protection: number;
  title: string;
  summary: string;
}

function parseDreamItems(block: string): ParsedDreamItem[] {
  if (!block || block === '（无）') return [];
  const out: ParsedDreamItem[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    const m = /^-\s*\[(itm_[a-zA-Z0-9]+)\]\s*\(([^)]*)\)\s*(.*)$/.exec(line);
    if (!m) continue;
    const id = m[1];
    const meta = m[2];
    const rest = m[3];
    const page = /page=([a-zA-Z0-9_-]+)/.exec(meta)?.[1] ?? 'nav';
    const protection = Number(/protection=(\d+)/.exec(meta)?.[1] ?? 0);
    const sep = rest.indexOf(' :: ');
    const title = (sep >= 0 ? rest.slice(0, sep) : rest).trim();
    const summary = sep >= 0 ? rest.slice(sep + 4).trim() : '';
    out.push({ id, page, protection, title, summary });
  }
  return out;
}

interface MockWikiOp {
  slug: string;
  action: 'upsert' | 'archive';
  title: string;
  summary: string;
  content: string;
  cited_item_ids: string[];
}

function mockDream(prompt: string): { memory_md: string; wiki_ops: MockWikiOp[]; cited_item_ids: string[]; summary: string } {
  const projectLine = /^PROJECT:\s*(.+)$/m.exec(prompt)?.[1]?.trim() ?? 'project';
  const maxWikiPages = Number(/max_wiki_pages=(\d+)/.exec(prompt)?.[1] ?? 6);
  const pinnedBlock = extractTagged(prompt, DREAM_TAGS.PINNED_OPEN, DREAM_TAGS.PINNED_CLOSE);
  const pagesBlock = extractTagged(prompt, DREAM_TAGS.PAGES_OPEN, DREAM_TAGS.PAGES_CLOSE);
  const itemsBlock = extractTagged(prompt, DREAM_TAGS.L1_ITEMS_OPEN, DREAM_TAGS.L1_ITEMS_CLOSE);

  const items = parseDreamItems(itemsBlock);
  const uniquePages = new Set(items.map((i) => i.page));
  const hasPinned = Boolean(pinnedBlock && pinnedBlock !== '（无）');
  const cited: string[] = [];
  const cite = (it: ParsedDreamItem, list = cited): string => {
    if (!list.includes(it.id)) list.push(it.id);
    const tag = it.protection >= 2 ? '（人工锁定）' : it.protection === 1 ? '（Agent 纠偏）' : '';
    const detail = it.summary ? `：${clip(it.summary, 90)}` : '';
    return `- [${it.id}] ${it.title}${tag}${detail}`;
  };

  const navItems = items.filter((i) => i.page === 'nav');
  const coreItems = items.filter((i) => i.protection >= 1 || i.page === 'convention');
  const pitfallEnvItems = items.filter((i) => i.page === 'pitfall' || i.page === 'environment');
  const recentItems = items.filter((i) => i.page === 'recent' || i.page === 'experience');

  const wikiOps: MockWikiOp[] = [];
  if (items.length >= 4 && uniquePages.size >= 2 && maxWikiPages > 0) {
    const wikiCited: string[] = [];
    const wikiLines: string[] = ['# 项目架构与工程约束', ''];
    wikiLines.push('## 核心模块与入口');
    if (navItems.length > 0) {
      for (const it of navItems.slice(0, 6)) wikiLines.push(cite(it, wikiCited));
    } else {
      wikiLines.push('- 入口详情请通过 `memory_pages` + `memory_search` 按页下钻。');
    }
    if (coreItems.length > 0) {
      wikiLines.push('', '## 工程约束与红线');
      for (const it of coreItems.slice(0, 10)) wikiLines.push(cite(it, wikiCited));
    }
    if (pitfallEnvItems.length > 0) {
      wikiLines.push('', '## 关键避坑与环境脉络');
      for (const it of pitfallEnvItems.slice(0, 8)) wikiLines.push(cite(it, wikiCited));
    }
    if (recentItems.length > 0) {
      wikiLines.push('', '## 演进决策');
      for (const it of recentItems.slice(0, 6)) wikiLines.push(cite(it, wikiCited));
    }
    wikiOps.push({
      slug: 'project-architecture',
      action: 'upsert',
      title: '项目架构与工程约束',
      summary: '综合导航、约定与避坑的专题脉络',
      content: wikiLines.join('\n').trim(),
      cited_item_ids: wikiCited,
    });
  }

  const lines: string[] = [`# ${projectLine} · MEMORY.md`, ''];

  lines.push('## 项目脉络');
  if (navItems.length > 0) {
    for (const it of navItems.slice(0, 6)) lines.push(cite(it));
  } else {
    lines.push('- 项目核心事实已收录于 `.smemory/memory.db`，可通过 MCP 工具按页查阅。');
  }
  lines.push('');

  if (hasPinned || coreItems.length > 0) {
    lines.push('## 核心红线与约定');
    if (hasPinned) {
      for (const pl of pinnedBlock.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 12)) {
        lines.push(pl.startsWith('-') ? pl : `- ${pl}`);
      }
    }
    for (const it of coreItems.slice(0, 16)) {
      lines.push(cite(it));
    }
    lines.push('');
  }

  if (pitfallEnvItems.length > 0) {
    lines.push('## 高频避坑与环境');
    for (const it of pitfallEnvItems.slice(0, 10)) {
      lines.push(cite(it));
    }
    lines.push('');
  }

  if (recentItems.length > 0) {
    lines.push('## 近期主线');
    for (const it of recentItems.slice(0, 8)) {
      lines.push(cite(it));
    }
    lines.push('');
  }

  if (wikiOps.length > 0) {
    lines.push('## L2 专题文档');
    for (const op of wikiOps) {
      lines.push(`- .smemory/wiki/${op.slug}.md — ${op.title}`);
    }
    lines.push('');
  }

  lines.push('## L1 页目录速查');
  if (pagesBlock && pagesBlock !== '（无）') {
    const activePages = pagesBlock
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('-') && !/active=0\b/.test(l));
    if (activePages.length > 0) {
      for (const p of activePages.slice(0, 12)) lines.push(p);
    } else {
      lines.push('- 暂无活跃 L1 页面。');
    }
  } else {
    lines.push('- 细节请先调用 `memory_pages` 查看目录，再调用 `memory_search` 页内检索。');
  }
  lines.push('- 细节下钻：先 `memory_pages` 看目录，再 `memory_search(page, query)` 精确检索。');

  const summary = `已整合 ${items.length} 条 L1 活跃条目${hasPinned ? '与 PINNED.md' : ''}，引用 ${cited.length} 条核心记录${wikiOps.length ? `，更新 ${wikiOps.length} 篇 L2 专题` : ''}`;
  return { memory_md: lines.join('\n').trim(), wiki_ops: wikiOps, cited_item_ids: cited, summary };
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
      if (/^PAGES:\s*/m.test(req.prompt)) {
        json = mockBatchExtract(req.prompt);
      } else {
        const m = /^PAGE:\s*(\S+)/m.exec(req.prompt);
        json = mockExtract(m?.[1] ?? 'nav', req.prompt);
      }
    } else if (req.purpose === 'deposit_reconcile') {
      json = mockReconcile(req.prompt);
    } else if (req.purpose === 'dream_l3') {
      json = mockDream(req.prompt);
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
