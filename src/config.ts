import * as os from 'node:os';
import * as path from 'node:path';
import { sha1 } from './util';

export interface AppConfig {
  home: string;
  codexHome: string;
  dbPath: string;
  projectsDir: string;
  spoolDir: string;
  socketPath: string;
  pidPath: string;
  logPath: string;
  disableFlagPath: string;
  manifestPath: string;
  skillsDir: string;
  idleTimeoutMs: number;
  debounceMs: number;
  hookBudgetsMs: Record<string, number>;
  daemonStartWaitMs: number;
  llmMode: 'codex' | 'mock' | 'auto';
  codexBin: string;
  codexTimeoutMs: number;
  defaultK: number;
  searchDefaultLimit: number;
  rerankMinRelevance: number;
  pushMaxItems: number;
  digestMaxChars: number;
  debug: boolean;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Resolve runtime configuration from environment variables.
 * Everything is derived per-call so tests can isolate state via SMARTER_MEMORY_HOME / CODEX_HOME.
 */
export function getConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const home = path.resolve(
    process.env.SMARTER_MEMORY_HOME || path.join(os.homedir(), '.smarter-memory'),
  );
  const codexHome = path.resolve(
    process.env.SMARTER_MEMORY_CODEX_HOME ||
      process.env.CODEX_HOME ||
      path.join(os.homedir(), '.codex'),
  );
  // Keep the Unix socket path short (< 108 bytes on Linux) and unique per data home.
  const socketPath =
    process.env.SMARTER_MEMORY_SOCKET ||
    path.join(os.tmpdir(), `sm-${sha1(home).slice(0, 12)}.sock`);
  const llmRaw = (process.env.SMARTER_MEMORY_LLM || 'codex').toLowerCase();

  const cfg: AppConfig = {
    home,
    codexHome,
    dbPath: path.join(home, 'memory.db'),
    projectsDir: path.join(home, 'projects'),
    spoolDir: path.join(home, 'spool'),
    socketPath,
    pidPath: path.join(home, 'daemon.pid'),
    logPath: path.join(home, 'daemon.log'),
    disableFlagPath: path.join(home, 'disabled'),
    manifestPath: path.join(home, 'install-manifest.json'),
    skillsDir: path.join(path.resolve(process.env.SMARTER_MEMORY_AGENTS_HOME || path.join(os.homedir(), '.agents')), 'skills'),
    idleTimeoutMs: envInt('SMARTER_MEMORY_IDLE_TIMEOUT_MS', 60_000),
    debounceMs: envInt('SMARTER_MEMORY_DEBOUNCE_MS', 1_500),
    hookBudgetsMs: {
      SessionStart: envInt('SMARTER_MEMORY_HOOK_BUDGET_SESSION_START_MS', 25),
      UserPromptSubmit: envInt('SMARTER_MEMORY_HOOK_BUDGET_USER_PROMPT_MS', 20),
      PreToolUse: envInt('SMARTER_MEMORY_HOOK_BUDGET_PRE_TOOL_MS', 15),
      PostToolUse: envInt('SMARTER_MEMORY_HOOK_BUDGET_POST_TOOL_MS', 10),
      Stop: envInt('SMARTER_MEMORY_HOOK_BUDGET_STOP_MS', 10),
    },
    daemonStartWaitMs: envInt('SMARTER_MEMORY_START_WAIT_MS', 2_500),
    llmMode: llmRaw === 'mock' ? 'mock' : llmRaw === 'auto' ? 'auto' : 'codex',
    codexBin: process.env.SMARTER_MEMORY_CODEX_BIN || 'codex',
    codexTimeoutMs: envInt('SMARTER_MEMORY_CODEX_TIMEOUT_MS', 180_000),
    defaultK: envInt('SMARTER_MEMORY_K', 5),
    searchDefaultLimit: envInt('SMARTER_MEMORY_SEARCH_LIMIT', 5),
    rerankMinRelevance: Number(process.env.SMARTER_MEMORY_RERANK_MIN ?? 0.35),
    pushMaxItems: envInt('SMARTER_MEMORY_PUSH_MAX_ITEMS', 2),
    digestMaxChars: envInt('SMARTER_MEMORY_DIGEST_MAX_CHARS', 400),
    debug: process.env.SMARTER_MEMORY_DEBUG === '1',
  };
  return { ...cfg, ...overrides };
}