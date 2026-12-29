import type { UsageEstimate, UsageReferenceSample, UsageSample } from './protocol';

export type { UsageEstimate, UsageReferenceSample, UsageSample } from './protocol';

/** A sample is "similar scale" when its session count is within ±50% (at least ±1) of the request. */
export const DEFAULT_SCALE_TOLERANCE = 0.5;

export interface EstimateUsageOptions {
  /** Target model; when set, only samples recorded for the same model qualify. */
  model?: string | null;
  /** Stage kind to compare (default `extract`; `reconcile`/`dream` are separate stages). */
  kind?: string;
  scaleTolerance?: number;
}

/**
 * Reference usage sample from this repository's single agy run on 2026-12-28.
 * Extract and reconcile are separate stages; this illustrates the difference only and must not
 * be used to infer pricing, duration promises or the cost of a one-session trial.
 */
export const USAGE_REFERENCE_SAMPLE: UsageReferenceSample = {
  recorded_at: '2026-12-28',
  channel: 'agy',
  note:
    '本仓库 2026-12-28 单次 agy 记录：5 个会话提取用时 28 秒（输入 28,082 / 输出 3,441 Token），后续整合另耗 39.5 秒（输入 24,590 / 输出 5,189 Token）。该样例只说明提取与整合两阶段的区别，不代表计价或时长承诺，不能推算单会话试用费用。',
  samples: [
    {
      kind: 'extract',
      model: 'agy',
      sessions: 5,
      calls: null,
      duration_ms: 28_000,
      tokens_in: 28_082,
      tokens_out: 3_441,
      source: 'reference',
    },
    {
      kind: 'reconcile',
      model: 'agy',
      sessions: 5,
      calls: null,
      duration_ms: 39_500,
      tokens_in: 24_590,
      tokens_out: 5_189,
      source: 'reference',
    },
  ],
};

function scaledMean(
  samples: UsageSample[],
  count: number,
  pick: (sample: UsageSample) => number | null,
): number | null {
  const values: number[] = [];
  for (const sample of samples) {
    if (!(sample.sessions > 0)) continue;
    const raw = pick(sample);
    if (raw === null || raw === undefined || !Number.isFinite(raw) || raw < 0) continue;
    values.push((raw / sample.sessions) * count);
  }
  if (values.length === 0) return null;
  return Math.max(0, Math.round(values.reduce((sum, v) => sum + v, 0) / values.length));
}

function sampleSource(samples: UsageSample[]): UsageEstimate['source'] {
  const hasLocal = samples.some((s) => s.source !== 'reference');
  const hasReference = samples.some((s) => s.source === 'reference');
  if (hasLocal && hasReference) return 'mixed';
  if (hasReference) return 'reference';
  return 'local';
}

/**
 * Estimate duration/tokens/calls for `count` sessions from local history.
 * Pure and offline: it never calls a model. Only same-kind, same-model and similar-scale samples
 * qualify; when none exist the result is explicitly unknown (null metrics, never 0).
 */
export function estimateUsage(
  samples: UsageSample[],
  count: number,
  opts: EstimateUsageOptions = {},
): UsageEstimate {
  const requested = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const kind = opts.kind ?? 'extract';
  const targetModel = opts.model !== undefined ? opts.model : null;
  const tolerance =
    typeof opts.scaleTolerance === 'number' && Number.isFinite(opts.scaleTolerance) && opts.scaleTolerance >= 0
      ? opts.scaleTolerance
      : DEFAULT_SCALE_TOLERANCE;
  const empty: UsageEstimate = {
    known: false,
    sample_count: 0,
    sessions: requested,
    model: targetModel,
    kind,
    source: 'none',
    calls: null,
    duration_ms: null,
    tokens_in: null,
    tokens_out: null,
    basis: '',
  };
  if (requested === 0) {
    return { ...empty, basis: '计划会话数为 0，无需估算' };
  }
  const all = Array.isArray(samples) ? samples.filter(Boolean) : [];
  const kindMatches = all.filter((s) => (s.kind ?? 'extract') === kind);
  const distinctModels = new Set(kindMatches.map((s) => s.model));
  if (targetModel === null && distinctModels.size > 1) {
    return { ...empty, basis: '样本包含多个模型，未指定目标模型，用量未知' };
  }
  const effectiveModel = targetModel ?? (distinctModels.size === 1 ? [...distinctModels][0] : null);
  const modelMatches =
    targetModel === null ? kindMatches : kindMatches.filter((s) => s.model === targetModel);
  const scaleMatches = modelMatches.filter((s) => {
    if (!(s.sessions > 0) || !Number.isFinite(s.sessions)) return false;
    return Math.abs(s.sessions - requested) <= Math.max(1, Math.ceil(requested * tolerance));
  });

  if (scaleMatches.length === 0) {
    let reason = '暂无历史用量记录';
    if (all.length > 0) {
      if (kindMatches.length === 0) reason = `无 ${kind} 阶段的历史记录`;
      else if (modelMatches.length === 0) {
        reason = targetModel !== null ? `无模型 ${targetModel} 的同通道历史记录` : '无同类型历史记录';
      } else {
        reason = `已有 ${modelMatches.length} 条同模型记录但会话规模与本次（${requested} 个）不相近`;
      }
    }
    return { ...empty, model: effectiveModel, basis: `${reason}，用量未知` };
  }

  const source = sampleSource(scaleMatches);
  const lacksUsage = scaleMatches.some((s) => s.tokens_in === null || s.tokens_out === null);
  const modelLabel = effectiveModel ?? scaleMatches.find((s) => s.model)?.model ?? '未知模型';
  const sampleLabel = source === 'reference' ? '参考样例（非本机历史）' : '本机历史样本';
  const basisParts = [
    `基于 ${scaleMatches.length} 条同模型（${modelLabel}）且规模相近的${sampleLabel}按每会话均值推算 ${requested} 个会话`,
  ];
  if (lacksUsage) basisParts.push('部分样本缺少 usage，缺失项仍为未知');
  if (source === 'reference' || source === 'mixed') basisParts.push('参考样例不代表计价或时长承诺');

  return {
    known: true,
    sample_count: scaleMatches.length,
    sessions: requested,
    model: effectiveModel,
    kind,
    source,
    calls: scaledMean(scaleMatches, requested, (s) => s.calls),
    duration_ms: scaledMean(scaleMatches, requested, (s) => s.duration_ms),
    tokens_in: scaledMean(scaleMatches, requested, (s) => s.tokens_in),
    tokens_out: scaledMean(scaleMatches, requested, (s) => s.tokens_out),
    basis: basisParts.join('；'),
  };
}

/** Format one token count; missing usage renders as 未知, never as zero. */
export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '未知';
  return Math.round(value).toLocaleString('en-US');
}

/** Format input/output tokens side by side; either missing side renders as 未知. */
export function formatTokenPair(tokensIn: number | null | undefined, tokensOut: number | null | undefined): string {
  return `${formatTokenCount(tokensIn)} / ${formatTokenCount(tokensOut)}`;
}
