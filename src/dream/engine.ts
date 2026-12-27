import * as fs from 'node:fs';
import { AppConfig } from '../config';
import { LLMRunner } from '../llm/runner';
import { dreamLimits, loadMemoryConfig } from '../memory-config';
import { listPageCatalog } from '../recall';
import { Store } from '../store/store';
import { DreamGuardReport, DreamResult, ResolvedProject } from '../types';
import { atomicWriteFileSync, nowMs, safeJsonParse, sha256 } from '../util';
import { applyDreamGuards } from './guard';
import { buildDreamPrompt, DREAM_OUTPUT_SCHEMA } from './prompts';

export interface RunDreamOptions {
  cfg: AppConfig;
  store: Store;
  runner: LLMRunner;
  project: ResolvedProject;
  dryRun?: boolean;
  force?: boolean;
}

function readTextIfExists(filePath: string): { exists: boolean; content: string } {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return { exists: true, content: raw.replace(/\r\n/g, '\n') };
  } catch {
    return { exists: false, content: '' };
  }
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
    warnings: [],
  };
}

function parseDreamOutput(json: unknown, raw: string): { memory_md: string; cited_item_ids: string[]; summary: string } {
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
  const citedItemIds = Array.isArray(obj?.cited_item_ids)
    ? Array.from(new Set(obj.cited_item_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)))
    : [];
  const summary =
    typeof obj?.summary === 'string' && obj.summary.trim().length > 0
      ? obj.summary.trim()
      : '已生成 L3 项目工作雷达 MEMORY.md';

  return { memory_md: memoryMd, cited_item_ids: citedItemIds, summary };
}

/**
 * Phase 1 Dreaming: synthesize bounded L3 `<project>/.smemory/MEMORY.md`
 * from L1 SQLite items and optional `<project>/.smemory/PINNED.md`.
 */
export async function runDream(opts: RunDreamOptions): Promise<DreamResult> {
  const started = nowMs();
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const { cfg, store, runner, project } = opts;

  const loaded = loadMemoryConfig(cfg.projectRoot);
  const limits = dreamLimits(loaded.config);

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
      written: false,
      memory_md: '',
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
  const isUpToDate =
    !force &&
    !dryRun &&
    hadPrevious &&
    lastRevStr !== null &&
    lastRevStr !== '' &&
    Number(lastRevStr) === latestRevisionId &&
    lastPinnedHash === pinnedHash;

  if (isUpToDate) {
    const existingMd = previous.content.trimEnd();
    return {
      project_key: project.project_key,
      project_name: project.name,
      dry_run: dryRun,
      skipped: true,
      skip_reason: 'up_to_date',
      memory_md_path: cfg.memoryMdPath,
      written: false,
      memory_md: existingMd,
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

  const catalog = listPageCatalog(store, loaded.config, project.project_key);
  const { system, prompt } = buildDreamPrompt({
    projectName: project.name,
    projectKey: project.project_key,
    activeItems,
    invalidatedItems,
    catalog,
    pinnedMd: hasPinned ? pinned.content : '',
    previousMemoryMd: hadPrevious ? previous.content : '',
    maxLines: limits.max_lines,
    maxChars: limits.max_chars,
  });

  const llmRes = await runner.run({
    purpose: 'dream_l3',
    system,
    prompt,
    outputSchema: DREAM_OUTPUT_SCHEMA,
  });
  const tokensIn = llmRes.usage?.input_tokens ?? 0;
  const tokensOut = llmRes.usage?.output_tokens ?? 0;
  store.addMetric('llm_call', {
    project_key: project.project_key,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: llmRes.duration_ms,
    detail: { purpose: 'dream_l3', channel: llmRes.channel, model: llmRes.model ?? null, dry_run: dryRun },
  });

  const parsed = parseDreamOutput(llmRes.json, llmRes.raw);
  const guarded = applyDreamGuards(parsed.memory_md, {
    protectedHumanItems,
    invalidatedItems,
    maxLines: limits.max_lines,
    maxChars: limits.max_chars,
  });

  const activeIdSet = new Set(activeItems.map((i) => i.id));
  const citedItemIds = parsed.cited_item_ids.filter((id) => activeIdSet.has(id));
  const durationMs = Math.max(0, nowMs() - started);

  let written = false;
  if (!dryRun) {
    atomicWriteFileSync(cfg.memoryMdPath, guarded.markdown + '\n');
    written = true;
    store.setMeta('dream_last_run_at', new Date().toISOString());
    store.setMeta('dream_last_revision_id', String(latestRevisionId));
    store.setMeta('dream_last_pinned_hash', pinnedHash);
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
        input_counts: inputCounts,
        guard: guarded.report,
      },
    });
    store.recordCompletedJob(
      'dream',
      project.project_key,
      { force, dry_run: false },
      {
        summary: parsed.summary,
        line_count: guarded.report.line_count,
        char_count: guarded.report.char_count,
        warnings: guarded.report.warnings,
        tokens_in: tokensIn,
        tokens_out: tokensOut,
      },
    );
  } else {
    store.addMetric('dream', {
      project_key: project.project_key,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      latency_ms: durationMs,
      detail: {
        dry_run: true,
        force,
        cited_count: citedItemIds.length,
        input_counts: inputCounts,
        guard: guarded.report,
      },
    });
  }

  return {
    project_key: project.project_key,
    project_name: project.name,
    dry_run: dryRun,
    skipped: false,
    memory_md_path: cfg.memoryMdPath,
    written,
    memory_md: guarded.markdown,
    summary: parsed.summary,
    cited_item_ids: citedItemIds,
    input_counts: inputCounts,
    guard: guarded.report,
    last_revision_id: latestRevisionId,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    duration_ms: durationMs,
  };
}
