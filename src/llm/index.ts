import { AppConfig } from '../config';
import { CodexRunner } from './codex-runner';
import { MockRunner } from './mock-runner';
import { LLMRunner } from './runner';

export function createRunner(cfg: AppConfig): LLMRunner {
  if (cfg.llmMode === 'mock') return new MockRunner();
  // 'codex' (default) and 'auto' both use the real channel; auto simply shares the same code path.
  return new CodexRunner(cfg);
}

export * from './runner';
export * from './prompts';
export { MockRunner } from './mock-runner';
export { CodexRunner, buildCodexArgs, parseCodexJsonl, extractJsonFromText, detectCodexCaps } from './codex-runner';