import { DreamSection, ItemRecord, PageCatalogEntry, PageDef } from '../types';

export interface LLMContextLimits {
  title_max: number;
  field_max: number;
}

export interface LLMPageContext {
  page: PageDef;
  existing: ItemRecord[];
}

export type LLMRequestContext =
  | {
      kind: 'l1_extract';
      page: PageDef;
      existing: ItemRecord[];
      factPack: string;
      limits: LLMContextLimits;
    }
  | {
      kind: 'l1_batch_extract';
      pages: LLMPageContext[];
      factPack: string;
      limits: LLMContextLimits;
    }
  | {
      kind: 'l1_reconcile';
      page: PageDef;
      existing: ItemRecord[];
      factPack: string;
      ops: unknown;
      limits: LLMContextLimits;
    }
  | {
      kind: 'dream';
      projectName: string;
      projectKey: string;
      activeItems: ItemRecord[];
      invalidatedItems: ItemRecord[];
      catalog: PageCatalogEntry[];
      pinnedMd: string;
      previousMemoryMd: string;
      existingWikiPages: Array<{ slug: string; title: string; line_count: number; char_count: number; excerpt: string }>;
      sections: DreamSection[];
      wikiIndexHeading: string;
      maxLines: number;
      maxChars: number;
      maxWikiPages: number;
      wikiMaxLines: number;
      wikiMaxChars: number;
      disallowedWikiSlugs: string[];
    };

export interface LLMRequest {
  purpose: 'deposit_extract' | 'deposit_reconcile' | 'judge_rerank' | 'dream_l3' | string;
  system: string;
  prompt: string;
  outputSchema: Record<string, unknown>;
  /** Structured task inputs for deterministic offline runners; network runners ignore this field. */
  context?: LLMRequestContext;
}

export interface LLMUsage {
  /** null when the provider omitted the count; missing usage is unknown, never zero. */
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens?: number;
  thinking_tokens?: number;
}

export function isUsageUnknown(usage: LLMUsage): boolean {
  return usage.input_tokens === null || usage.output_tokens === null;
}

export interface LLMResult {
  json: unknown;
  raw: string;
  usage: LLMUsage;
  model?: string;
  duration_ms: number;
  channel: string;
}

export interface LLMRunner {
  name: string;
  run(req: LLMRequest): Promise<LLMResult>;
}
