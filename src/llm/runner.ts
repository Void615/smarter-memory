export interface LLMRequest {
  purpose: 'deposit_extract' | 'deposit_reconcile' | 'judge_rerank' | 'dream_l3' | string;
  system: string;
  prompt: string;
  outputSchema: Record<string, unknown>;
}

export interface LLMUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  thinking_tokens?: number;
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