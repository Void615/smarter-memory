import { AppConfig } from '../config';
import { execCliSync, resolveCodexBin } from '../platform';
import { AgyRunner, isAgyRunnable } from './agy-runner';
import { ClaudeRunner, isClaudeRunnable } from './claude-runner';
import { CodexRunner } from './codex-runner';
import { MockRunner } from './mock-runner';
import { LLMRunner } from './runner';

function isCodexRunnable(codexBin: string): boolean {
  try {
    return execCliSync(resolveCodexBin(codexBin), ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

export function createRunner(cfg: AppConfig): LLMRunner {
  if (cfg.llmMode === 'mock') return new MockRunner();
  if (cfg.llmMode === 'agy') return new AgyRunner(cfg);
  if (cfg.llmMode === 'claude') return new ClaudeRunner(cfg);
  if (cfg.llmMode === 'auto') {
    if (isCodexRunnable(cfg.codexBin)) return new CodexRunner(cfg);
    if (isAgyRunnable(cfg.agyBin)) return new AgyRunner(cfg);
    if (isClaudeRunnable(cfg.claudeBin)) return new ClaudeRunner(cfg);
    return new CodexRunner(cfg);
  }
  return new CodexRunner(cfg);
}

export * from './runner';
export * from './prompts';
export { MockRunner } from './mock-runner';
export { CodexRunner, buildCodexArgs, parseCodexJsonl, extractJsonFromText, detectCodexCaps } from './codex-runner';
export { AgyRunner, buildAgyArgs, parseAgyJson, INTERNAL_PROMPT_MARKER } from './agy-runner';
export { ClaudeRunner, buildClaudeArgs, parseClaudeJson, isClaudeRunnable } from './claude-runner';
