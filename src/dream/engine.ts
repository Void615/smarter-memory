import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppConfig } from '../config';
import { isUsageUnknown, LLMRunner } from '../llm/runner';
import { DEFAULT_PAGES, dreamLimits, dreamWikiIndexHeading, loadMemoryConfig } from '../memory-config';
import { listPageCatalog } from '../recall';
import { Store } from '../store/store';
import { DreamGuardReport, DreamResult, DreamWikiOpResult, ResolvedProject, WikiPageSummary } from '../types';
import { atomicWriteFileSync, ensureDir, isPathWithin, nowMs, safeJsonParse, sha256 } from '../util';
import { applyDreamGuards, applyWikiGuards, RawDreamWikiOp } from './guard';
import { buildDreamPrompt, DREAM_OUTPUT_SCHEMA, ExistingWikiPage } from './prompts';

export interface RunDreamOptions {
  cfg: AppConfig;
  store: Store;
  runner: LLMRunner;
  project: ResolvedProject;
  dryRun?: boolean;
  force?: boolean;
  recordJob?: boolean;
  /** Manual vs automatic task attribution recorded in the job payload. */
  trigger?: 'manual' | 'auto';
}

function readTextIfExists(filePath: string): { exists: boolean; content: string } {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return { exists: true, content: raw.replace(/\r\n/g, '\n') };
  } catch {
    return { exists: false, content: '' };
  }
}

function extractWikiTitle(slug: string, content: string): string {
  const m = /^#\s+(.+)$/m.exec(content);
  return m?.[1]?.trim() || slug;
}

export function listWikiPages(wikiDir: string): WikiPageSummary[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(wikiDir);
  } catch {
    return [];
  }
  const pages: WikiPageSummary[] = [];
  for (const name of entries) {
    if (!name.endsWith('.md')) continue;
    const slug = name.slice(0, -3);
    const fullPath = path.join(wikiDir, name);
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) continue;
      const content = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
      pages.push({ slug, title: extractWikiTitle(slug, content), path: fullPath });
    } catch {
      /* ignore unreadable entries */
    }
  }
  return pages.sort((a, b) => a.slug.localeCompare(b.slug));
}

function readExistingWikiWithContent(wikiDir: string): Array<ExistingWikiPage & { path: string; content: string }> {
  const summaries = listWikiPages(wikiDir);
  const out: Array<ExistingWikiPage & { path: string; content: string }> = [];
  for (const s of summaries) {
    const res = readTextIfExists(s.path);
    if (!res.exists) continue;
    const trimmed = res.content.trimEnd();
    out.push({
      slug: s.slug,
      title: s.title,
      path: s.path,
      content: trimmed,
      line_count: trimmed.length === 0 ? 0 : trimmed.split('\n').length,
      char_count: trimmed.length,
      excerpt: trimmed,
    });
  }
  return out;
}

function computeWikiStateHash(pages: Array<{ slug: string; content: string }>): string {
  if (!pages.length) return '';
  const sorted = [...pages].sort((a, b) => a.slug.localeCompare(b.slug));
  return sha256(sorted.map((p) => `${p.slug}:${sha256(p.content)}`).join('\n'));
}

function emptyGuardReport(md: string): DreamGuardReport {
  const normalized = md.replace(/\r\n/g, '\n').trimEnd();
  return {
    truncated_lines: false,
    truncated_chars: false,
    line_count: normalized.length === 0 ? 0 : normalized.split('\n').length,
    char_count: normalized.length,
    missing_protected_ids: [],
    appended_protected_fallback: false,
    resurrected_invalidated_ids: [],
    dropped_wiki_ops: [],
    appended_wiki_index: false,
    warnings: [],
  };
}

function parseDreamOutput(
  json: unknown,
  raw: string,
): { memory_md: string; wiki_ops: RawDreamWikiOp[]; cited_item_ids: string[]; summary: string } {
  let obj: Record<string, unknown> | undefined;
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    obj = json as Record<string, unknown>;
  } else {
    const parsed = safeJsonParse<unknown>(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  }

  const memoryMd =
    typeof obj?.memory_md === 'string' && obj.memory_md.trim().length > 0 ? obj.memory_md : raw.trim();
  const wikiOps: RawDreamWikiOp[] = Array.isArray(obj?.wiki_ops)
    ? obj.wiki_ops.filter((x): x is RawDreamWikiOp => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
    : [];
  const citedItemIds = Array.isArray(obj?.cited_item_ids)
    ? Array.from(new Set(obj.cited_item_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)))
    : [];
  const summary =
    typeof obj?.summary === 'string' && obj.summary.trim().length > 0
      ? obj.summary.trim()
      : '已生成 L3 项目工作雷达 MEMORY.md';

  return { memory_md: memoryMd, wiki_ops: wikiOps, cited_item_ids: citedItemIds, summary };
}

/**
 * Phase 2 Dreaming: synthesize bounded L3 `<project>/.smemory/MEMORY.md`
 * and organically emerging L2 `<project>/.smemory/wiki/<slug>.md` topic documents
 * from L1 SQLite items and optional `<project>/.smemory/PINNED.md`.
 */
export async function runDream(opts: RunDreamOptions): Promise<DreamResult> {
  const started = nowMs();
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const recordJob = opts.recordJob !== false;
  const { cfg, store, runner, project } = opts;

  const loaded = loadMemoryConfig(cfg.projectRoot);
  if (loaded.ok === false) throw new Error(loaded.error);
  const config = loaded.config;
  const limits = dreamLimits(config);

  const allItems = store.listItems(project.project_key, { includeInvalidated: true });
  const activeItems = allItems.filter((i) => i.status === 'active');
  const invalidatedItems = allItems.filter((i) => i.status === 'invalidated');
  const protectedHumanItems = activeItems.filter((i) => i.protection >= 2);
  const protectedAgentItems = activeItems.filter((i) => i.protection === 1);
  const latestRevisionId = store.latestRevisionId(project.project_key);

  const pinned = readTextIfExists(cfg.pinnedMdPath);
  const pinnedTrimmed = pinned.content.trim();
  const hasPinned = pinned.exists && pinnedTrimmed.length > 0;
  const pinnedHash = hasPinned ? sha256(pinned.content) : '';

  const previous = readTextIfExists(cfg.memoryMdPath);
  const hadPrevious = previous.exists;

  const existingWiki = readExistingWikiWithContent(cfg.wikiDir);
  const existingWikiSummaries: WikiPageSummary[] = existingWiki.map((w) => ({
    slug: w.slug,
    title: w.title,
    path: w.path,
  }));
  const wikiStateHash = computeWikiStateHash(existingWiki);

  const inputCounts = {
    active: activeItems.length,
    protected_human: protectedHumanItems.length,
    protected_agent: protectedAgentItems.length,
    invalidated: invalidatedItems.length,
    has_pinned: hasPinned,
    had_previous: hadPrevious,
  };

  if (activeItems.length === 0 && !hasPinned) {
    return {
      project_key: project.project_key,
      project_name: project.name,
      dry_run: dryRun,
      skipped: true,
      skip_reason: 'no_items',
      memory_md_path: cfg.memoryMdPath,
      wiki_dir: cfg.wikiDir,
      written: false,
      memory_md: '',
      wiki_ops: [],
      active_wiki_pages: existingWikiSummaries,
      summary: '无可用 L1 条目且无 PINNED.md，跳过生成',
      cited_item_ids: [],
      input_counts: inputCounts,
      guard: emptyGuardReport(''),
      last_revision_id: latestRevisionId,
      tokens_in: 0,
      tokens_out: 0,
      duration_ms: Math.max(0, nowMs() - started),
    };
  }

  const lastRevStr = store.getMeta('dream_last_revision_id');
  const lastPinnedHash = store.getMeta('dream_last_pinned_hash') ?? '';
  const lastWikiHash = store.getMeta('dream_last_wiki_hash') ?? '';
  const isUpToDate =
    !force &&
    !dryRun &&
    hadPrevious &&
    lastRevStr !== null &&
    lastRevStr !== '' &&
    Number(lastRevStr) === latestRevisionId &&
    lastPinnedHash === pinnedHash &&
    lastWikiHash === wikiStateHash;

  if (isUpToDate) {
    const existingMd = previous.content.trimEnd();
    return {
      project_key: project.project_key,
      project_name: project.name,
      dry_run: dryRun,
      skipped: true,
      skip_reason: 'up_to_date',
      memory_md_path: cfg.memoryMdPath,
      wiki_dir: cfg.wikiDir,
      written: false,
      memory_md: existingMd,
      wiki_ops: [],
      active_wiki_pages: existingWikiSummaries,
      summary: store.getMeta('dream_last_summary') ?? 'MEMORY.md 已是最新，跳过重新生成',
      cited_item_ids: [],
      input_counts: inputCounts,
      guard: emptyGuardReport(existingMd),
      last_revision_id: latestRevisionId,
      tokens_in: 0,
      tokens_out: 0,
      duration_ms: Math.max(0, nowMs() - started),
    };
  }

  const catalog = listPageCatalog(store, config, project.project_key);
  const disallowedSlugs = new Set<string>([
    ...DEFAULT_PAGES.map((p) => p.id.toLowerCase()),
    ...config.pages.map((p) => p.id.toLowerCase()),
  ]);
  const wikiIndexHeading = dreamWikiIndexHeading(config);

  const { system, prompt } = buildDreamPrompt({
    projectName: project.name,
    projectKey: project.project_key,
    activeItems,
    invalidatedItems,
    catalog,
    pinnedMd: hasPinned ? pinned.content : '',
    previousMemoryMd: hadPrevious ? previous.content : '',
    existingWikiPages: existingWiki,
    dream: config.dream,
    disallowedWikiSlugs: Array.from(disallowedSlugs).sort(),
  });

  const llmRes = await runner.run({
    purpose: 'dream_l3',
    system,
    prompt,
    outputSchema: DREAM_OUTPUT_SCHEMA,
    context: {
      kind: 'dream',
      projectName: project.name,
      projectKey: project.project_key,
      activeItems,
      invalidatedItems,
      catalog,
      pinnedMd: hasPinned ? pinned.content : '',
      previousMemoryMd: hadPrevious ? previous.content : '',
      existingWikiPages: existingWiki.map((w) => ({
        slug: w.slug,
        title: w.title,
        line_count: w.line_count,
        char_count: w.char_count,
        excerpt: w.excerpt,
      })),
      sections: config.dream.l3.sections,
      wikiIndexHeading,
      maxLines: limits.max_lines,
      maxChars: limits.max_chars,
      maxWikiPages: limits.max_wiki_pages,
      wikiMaxLines: limits.wiki_max_lines,
      wikiMaxChars: limits.wiki_max_chars,
      disallowedWikiSlugs: Array.from(disallowedSlugs).sort(),
    },
  });
  const tokensIn = llmRes.usage?.input_tokens ?? 0;
  const tokensOut = llmRes.usage?.output_tokens ?? 0;
  store.addMetric('llm_call', {
    project_key: project.project_key,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: llmRes.duration_ms,
    detail: {
      purpose: 'dream_l3',
      channel: llmRes.channel,
      model: llmRes.model ?? null,
      dry_run: dryRun,
      ...(isUsageUnknown(llmRes.usage) ? { usage_unknown: true } : {}),
      ...(llmRes.usage?.cache_read_tokens !== undefined ? { cache_read_tokens: llmRes.usage.cache_read_tokens } : {}),
      ...(llmRes.usage?.thinking_tokens !== undefined ? { thinking_tokens: llmRes.usage.thinking_tokens } : {}),
    },
  });

  const parsed = parseDreamOutput(llmRes.json, llmRes.raw);
  const activeIdSet = new Set(activeItems.map((i) => i.id));
  const wikiGuarded = applyWikiGuards(parsed.wiki_ops, {
    existingPages: existingWiki.map((w) => ({ slug: w.slug, title: w.title })),
    disallowedSlugs,
    invalidatedItems,
    activeItemIds: activeIdSet,
    maxWikiPages: limits.max_wiki_pages,
    wikiMaxLines: limits.wiki_max_lines,
    wikiMaxChars: limits.wiki_max_chars,
  });

  const guarded = applyDreamGuards(parsed.memory_md, {
    protectedHumanItems,
    protectedAgentItems,
    invalidatedItems,
    activeWikiPages: wikiGuarded.finalActivePages,
    wikiIndexHeading,
    maxLines: limits.max_lines,
    maxChars: limits.max_chars,
  });

  // Merge wiki guard findings into the unified DreamGuardReport.
  const combinedResurrected = Array.from(
    new Set([...guarded.report.resurrected_invalidated_ids, ...wikiGuarded.resurrectedInvalidatedIds]),
  );
  const combinedReport: DreamGuardReport = {
    ...guarded.report,
    resurrected_invalidated_ids: combinedResurrected,
    dropped_wiki_ops: wikiGuarded.droppedWikiOps,
    warnings: [...wikiGuarded.warnings, ...guarded.report.warnings],
  };

  const citedItemIds = Array.from(
    new Set([
      ...parsed.cited_item_ids,
      ...wikiGuarded.upserts.flatMap((u) => u.cited_item_ids),
    ]),
  ).filter((id) => activeIdSet.has(id));

  const durationMs = Math.max(0, nowMs() - started);
  const wikiOpResults: DreamWikiOpResult[] = [];
  let written = false;

  if (!dryRun) {
    // Execute archives first, strictly checking resolved path is inside cfg.wikiDir.
    for (const arch of wikiGuarded.archives) {
      const targetPath = path.resolve(cfg.wikiDir, `${arch.slug}.md`);
      if (!isPathWithin(targetPath, cfg.wikiDir) || targetPath === path.resolve(cfg.wikiDir)) {
        combinedReport.dropped_wiki_ops.push(`${arch.slug}:路径越界`);
        combinedReport.warnings.push(`拒绝归档越界路径: ${arch.slug}`);
        continue;
      }
      let removed = false;
      try {
        if (fs.existsSync(targetPath)) {
          fs.unlinkSync(targetPath);
          removed = true;
        }
      } catch {
        /* ignore */
      }
      wikiOpResults.push({
        slug: arch.slug,
        action: 'archive',
        title: arch.title,
        summary: arch.summary,
        line_count: 0,
        char_count: 0,
        applied: removed,
      });
    }

    if (wikiGuarded.upserts.length > 0) {
      ensureDir(cfg.wikiDir);
    }
    for (const up of wikiGuarded.upserts) {
      const targetPath = path.resolve(cfg.wikiDir, `${up.slug}.md`);
      if (!isPathWithin(targetPath, cfg.wikiDir) || targetPath === path.resolve(cfg.wikiDir)) {
        combinedReport.dropped_wiki_ops.push(`${up.slug}:路径越界`);
        combinedReport.warnings.push(`拒绝写入越界路径: ${up.slug}`);
        continue;
      }
      atomicWriteFileSync(targetPath, up.content + '\n');
      wikiOpResults.push({
        slug: up.slug,
        action: 'upsert',
        title: up.title,
        summary: up.summary,
        line_count: up.line_count,
        char_count: up.char_count,
        applied: true,
      });
    }

    atomicWriteFileSync(cfg.memoryMdPath, guarded.markdown + '\n');
    written = true;

    const finalWikiWithContent = readExistingWikiWithContent(cfg.wikiDir);
    const finalWikiHash = computeWikiStateHash(finalWikiWithContent);
    const finalWikiSummaries: WikiPageSummary[] = finalWikiWithContent.map((w) => ({
      slug: w.slug,
      title: w.title,
      path: w.path,
    }));

    store.setMeta('dream_last_run_at', new Date().toISOString());
    store.setMeta('dream_last_revision_id', String(latestRevisionId));
    store.setMeta('dream_last_pinned_hash', pinnedHash);
    store.setMeta('dream_last_wiki_hash', finalWikiHash);
    store.setMeta('dream_last_summary', parsed.summary);
    store.addMetric('dream', {
      project_key: project.project_key,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      latency_ms: durationMs,
      detail: {
        dry_run: false,
        force,
        cited_count: citedItemIds.length,
        wiki_upserted: wikiOpResults.filter((o) => o.action === 'upsert' && o.applied).length,
        wiki_archived: wikiOpResults.filter((o) => o.action === 'archive' && o.applied).length,
        active_wiki_count: finalWikiSummaries.length,
        input_counts: inputCounts,
        guard: combinedReport,
      },
    });
    if (recordJob) {
      store.recordCompletedJob(
        'dream',
        project.project_key,
        { force, dry_run: false, trigger: opts.trigger ?? 'manual' },
        {
          summary: parsed.summary,
          line_count: combinedReport.line_count,
          char_count: combinedReport.char_count,
          wiki_upserted: wikiOpResults.filter((o) => o.action === 'upsert' && o.applied).length,
          wiki_archived: wikiOpResults.filter((o) => o.action === 'archive' && o.applied).length,
          active_wiki_count: finalWikiSummaries.length,
          warnings: combinedReport.warnings,
          tokens_in: tokensIn,
          tokens_out: tokensOut,
        },
      );
    }

    return {
      project_key: project.project_key,
      project_name: project.name,
      dry_run: false,
      skipped: false,
      memory_md_path: cfg.memoryMdPath,
      wiki_dir: cfg.wikiDir,
      written,
      memory_md: guarded.markdown,
      wiki_ops: wikiOpResults,
      active_wiki_pages: finalWikiSummaries,
      summary: parsed.summary,
      cited_item_ids: citedItemIds,
      input_counts: inputCounts,
      guard: combinedReport,
      last_revision_id: latestRevisionId,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      duration_ms: durationMs,
    };
  }

  // dryRun preview
  for (const arch of wikiGuarded.archives) {
    wikiOpResults.push({
      slug: arch.slug,
      action: 'archive',
      title: arch.title,
      summary: arch.summary,
      line_count: 0,
      char_count: 0,
      applied: false,
    });
  }
  for (const up of wikiGuarded.upserts) {
    wikiOpResults.push({
      slug: up.slug,
      action: 'upsert',
      title: up.title,
      summary: up.summary,
      line_count: up.line_count,
      char_count: up.char_count,
      applied: false,
      content: up.content,
    });
  }

  const previewWikiSummaries: WikiPageSummary[] = wikiGuarded.finalActivePages.map((w) => ({
    slug: w.slug,
    title: w.title,
    path: path.join(cfg.wikiDir, `${w.slug}.md`),
  }));

  store.addMetric('dream', {
    project_key: project.project_key,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: durationMs,
    detail: {
      dry_run: true,
      force,
      cited_count: citedItemIds.length,
      wiki_upserted: wikiGuarded.upserts.length,
      wiki_archived: wikiGuarded.archives.length,
      active_wiki_count: previewWikiSummaries.length,
      input_counts: inputCounts,
      guard: combinedReport,
    },
  });

  return {
    project_key: project.project_key,
    project_name: project.name,
    dry_run: true,
    skipped: false,
    memory_md_path: cfg.memoryMdPath,
    wiki_dir: cfg.wikiDir,
    written: false,
    memory_md: guarded.markdown,
    wiki_ops: wikiOpResults,
    active_wiki_pages: previewWikiSummaries,
    summary: parsed.summary,
    cited_item_ids: citedItemIds,
    input_counts: inputCounts,
    guard: combinedReport,
    last_revision_id: latestRevisionId,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    duration_ms: durationMs,
  };
}
