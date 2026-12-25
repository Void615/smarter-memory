import { AppConfig } from '../config';
import { callLLM } from '../deposit/stage2';
import { buildJudgePrompt, JUDGE_RERANK_SCHEMA, SYSTEM_JUDGE } from '../llm/prompts';
import { LLMRunner } from '../llm/runner';
import { Store } from '../store/store';
import {
  CATEGORIES,
  Category,
  ItemRecord,
  SearchItemResult,
  SearchResult,
} from '../types';
import { clip, tokenize, uniq } from '../util';

const CATEGORY_LEXICON: Record<Category, string[]> = {
  nav: ['导航', '入口', '模块', '结构', '目录', '文件', '路径', '架构', '主链路', '流程', '在哪', '哪里', '怎么跑', '构建', '命令', 'file', 'path', 'module', 'entry', 'structure', 'architecture', 'build', 'command', 'nav'],
  convention: ['约定', '规范', '规则', '约束', '必须', '禁止', '不要', '红线', '边界', '特例', 'convention', 'constraint', 'rule', 'must', 'never', 'policy'],
  pitfall: ['坑', '避坑', '踩坑', '报错', '错误', '故障', '异常', '失败', '根因', '走不通', 'error', 'exception', 'fail', 'failure', 'pitfall', 'bug', 'troubleshoot'],
  recent: ['最近', '近期', '动态', '决策', '决定', '改动', '变更', '重构', '迁移', '取舍', '待续', '进展', 'recent', 'decision', 'change', 'refactor', 'migration', 'todo'],
};

const SYNONYMS: Record<string, string[]> = {
  约定: ['规范', '规则', '约束', 'convention'],
  规范: ['约定', '规则', 'convention'],
  约束: ['约定', '红线', 'constraint'],
  坑: ['避坑', '踩坑', 'pitfall'],
  避坑: ['坑', 'pitfall'],
  踩坑: ['坑', 'pitfall'],
  导航: ['入口', '模块', 'entry', 'nav'],
  入口: ['导航', 'entry', 'nav'],
  架构: ['模块', '结构', 'nav'],
  动态: ['近期', '最近', '决策', 'recent'],
  近期: ['最近', '动态', 'recent'],
  决策: ['决定', 'decision', 'recent'],
  决定: ['决策', 'decision'],
  报错: ['错误', '异常', 'error'],
  错误: ['报错', '异常', 'error'],
  失败: ['报错', 'failed', 'error'],
  convention: ['约定', '规范'],
  pitfall: ['坑', '避坑'],
  nav: ['导航', '入口'],
  recent: ['动态', '近期', '决策'],
  entry: ['入口', '导航'],
  error: ['报错', '错误'],
  decision: ['决策', '决定'],
};

export function expandTokens(tokens: string[]): string[] {
  const out = new Set<string>(tokens);
  for (const t of tokens) {
    for (const s of SYNONYMS[t] ?? []) out.add(s);
  }
  return Array.from(out);
}

/** Stage A — semantic category routing (0-LLM, lexicon + synonym expansion). */
export function routeCategories(query: string): Category[] {
  const lower = query.toLowerCase();
  const tokens = tokenize(query);
  const expanded = new Set(expandTokens(tokens));
  const scored: Array<{ cat: Category; score: number }> = [];
  for (const cat of CATEGORIES) {
    let score = 0;
    for (const lex of CATEGORY_LEXICON[cat]) {
      const l = lex.toLowerCase();
      if (l.length >= 2 && lower.includes(l)) score += 2;
      else if (expanded.has(l)) score += 1;
    }
    if (score > 0) scored.push({ cat, score });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return [...CATEGORIES];
  return scored.map((s) => s.cat);
}

/** Stage B — keyword & synonym localization inside routed pages. */
export function scoreCandidates(
  items: ItemRecord[],
  query: string,
): Array<{ item: ItemRecord; score: number }> {
  const qTokens = uniq(tokenize(query));
  if (!qTokens.length) return [];
  const qSet = new Set(qTokens);
  const expanded = expandTokens(qTokens).filter((t) => !qSet.has(t));
  const scored: Array<{ item: ItemRecord; score: number }> = [];
  for (const it of items) {
    const title = it.title.toLowerCase();
    const content = it.content.toLowerCase();
    const trig = it.triggers ?? {};
    const kws = (trig.keywords ?? []).map((k) => k.toLowerCase());
    const paths = (trig.paths ?? []).map((k) => k.toLowerCase());
    const cmds = (trig.commands ?? []).map((k) => k.toLowerCase());
    let score = 0;
    const add = (tok: string, weight: number) => {
      if (tok.length < 2) return;
      for (const k of kws) {
        if (k.includes(tok) || tok.includes(k)) {
          score += 4 * weight;
          break;
        }
      }
      if (title.includes(tok)) score += 3 * weight;
      else if (content.includes(tok)) score += 1 * weight;
      if (paths.some((p) => p.includes(tok)) || cmds.some((c) => c.includes(tok))) score += 3 * weight;
    };
    for (const t of qTokens) add(t, 1);
    for (const t of expanded) add(t, 0.5);
    if (score > 0) scored.push({ item: it, score: Math.round(score * 100) / 100 });
  }
  scored.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  return scored;
}

function toResultItem(item: ItemRecord, score: number, relevance: number | undefined, store: Store): SearchItemResult {
  const src = store.latestSource(item.id);
  return {
    id: item.id,
    category: item.category,
    title: item.title,
    content: item.content,
    triggers: item.triggers,
    status: item.status,
    protection: item.protection,
    updated_at: item.updated_at,
    score,
    relevance,
    sources: [src],
  };
}

/**
 * Three-stage deep pull:
 *   A. category routing → B. keyword/synonym localization → C. short-circuit valve + judge rerank
 * Returns refined items with item_id + provenance, or an explicit empty result (never stuffs weak matches).
 */
export async function searchMemory(
  store: Store,
  runner: LLMRunner,
  cfg: AppConfig,
  input: { projectKey: string; query: string; limit?: number },
): Promise<SearchResult> {
  const started = Date.now();
  const limit = Math.max(1, Math.min(20, input.limit ?? cfg.searchDefaultLimit));
  const query = input.query ?? '';
  const routed = routeCategories(query);
  const active = store.listItems(input.projectKey).filter((i) => routed.includes(i.category));
  const scored = scoreCandidates(active, query);
  const maxCandidates = Math.max(8, limit * 2);
  let candidates = scored.slice(0, maxCandidates);

  const base: SearchResult = {
    project_key: input.projectKey,
    query,
    strategy: 'empty',
    routed_categories: routed,
    candidate_count: candidates.length,
    reranked: false,
    tokens: { input: 0, output: 0 },
    latency_ms: 0,
    result_count: 0,
    items: [],
  };

  if (candidates.length === 0) {
    base.latency_ms = Date.now() - started;
    store.addMetric('search', {
      project_key: input.projectKey,
      latency_ms: base.latency_ms,
      detail: { strategy: 'empty', routed, candidates: 0, results: 0, query: clip(query, 80) },
    });
    return base;
  }

  const top = candidates[0];
  const second = candidates[1];
  const shortCircuit = candidates.length === 1 || !second || top.score >= 2 * second.score;

  let picked: Array<{ item: ItemRecord; score: number; relevance?: number }>;
  if (shortCircuit) {
    base.strategy = 'short_circuit';
    picked = candidates.slice(0, limit).map((c) => ({ item: c.item, score: c.score }));
  } else {
    // Stage C — judge rerank only when multiple candidates are genuinely ambiguous.
    const judgeCandidates = candidates.map((c) => ({
      item_id: c.item.id,
      category: c.item.category,
      title: c.item.title,
      content: clip(c.item.content, 240),
      triggers: {
        keywords: c.item.triggers.keywords ?? [],
        paths: c.item.triggers.paths ?? [],
        commands: c.item.triggers.commands ?? [],
      },
    }));
    try {
      const res = await callLLM(store, runner, input.projectKey, {
        purpose: 'judge_rerank',
        system: SYSTEM_JUDGE,
        prompt: buildJudgePrompt(query, judgeCandidates),
        outputSchema: JUDGE_RERANK_SCHEMA,
      });
      base.tokens = { input: res.tokens_in, output: res.tokens_out };
      base.reranked = true;
      base.strategy = 'judge';
      const rankedRaw = (res.json as any)?.ranked;
      const byId = new Map(candidates.map((c) => [c.item.id, c]));
      const ranked: Array<{ item: ItemRecord; score: number; relevance: number }> = [];
      if (Array.isArray(rankedRaw)) {
        for (const r of rankedRaw) {
          if (!r || typeof r !== 'object') continue;
          const id = String((r as any).item_id ?? '');
          const rel = Number((r as any).relevance);
          const c = byId.get(id);
          if (!c || !Number.isFinite(rel)) continue;
          if (rel < cfg.rerankMinRelevance) continue;
          ranked.push({ item: c.item, score: c.score, relevance: rel });
        }
      }
      ranked.sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0) || b.score - a.score);
      picked = ranked.slice(0, limit);
    } catch (err: any) {
      // Judge failure degrades gracefully to lexical ranking — never block the agent.
      base.strategy = 'judge_fallback';
      picked = candidates.slice(0, limit).map((c) => ({ item: c.item, score: c.score }));
      store.addMetric('llm_error', {
        project_key: input.projectKey,
        detail: { purpose: 'judge_rerank', error: String(err?.message ?? err).slice(0, 200) },
      });
    }
  }

  base.items = picked.map((p) => toResultItem(p.item, p.score, p.relevance, store));
  base.result_count = base.items.length;
  for (const it of base.items) store.markItemUsed(it.id);
  base.latency_ms = Date.now() - started;
  store.addMetric('search', {
    project_key: input.projectKey,
    tokens_in: base.tokens.input,
    tokens_out: base.tokens.output,
    latency_ms: base.latency_ms,
    detail: {
      strategy: base.strategy,
      routed,
      candidates: candidates.length,
      results: base.result_count,
      reranked: base.reranked,
      query: clip(query, 80),
    },
  });
  return base;
}