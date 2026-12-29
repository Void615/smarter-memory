import * as os from 'node:os';
import * as path from 'node:path';
import { PROJECT_DIR_NAME, memoryConfigPath } from './memory-config';
import { defaultIpcPath } from './platform';
import { findProjectRoot } from './project-resolver';
import { settingsFilePath } from './settings';

export interface AppConfig {
  /** Global home: manifest, disable flag (~/.smarter-memory). Project data lives in <projectRoot>/.smemory. */
  home: string;
  /** <home>/config.yaml: user-level integration settings (never the project config). */
  settingsPath: string;
  /** Resolved project root (the directory that owns .smemory/). */
  projectRoot: string;
  /** <projectRoot>/.smemory */
  projectDir: string;
  /** <projectRoot>/.smemory/config.yaml */
  configPath: string;
  /** <projectRoot>/.smemory/MEMORY.md (L3 top-level project radar, Dream-derived) */
  memoryMdPath: string;
  /** <projectRoot>/.smemory/PINNED.md (optional human-authored authority input for Dream) */
  pinnedMdPath: string;
  /** <projectRoot>/.smemory/wiki (L2 organically synthesized topic documents) */
  wikiDir: string;
  codexHome: string;
  geminiHome: string;
  claudeHome: string;
  dbPath: string;
  runtimeDir: string;
  spoolDir: string;
  socketPath: string;
  pidPath: string;
  logPath: string;
  disableFlagPath: string;
  manifestPath: string;
  skillsDir: string;
  idleTimeoutMs: number;
  debounceMs: number;
  hookBudgetStopMs: number;
  daemonStartWaitMs: number;
  llmMode: 'codex' | 'agy' | 'claude' | 'mock' | 'auto';
  codexBin: string;
  codexTimeoutMs: number;
  agyBin: string;
  agyTimeoutMs: number;
  claudeBin: string;
  claudeTimeoutMs: number;
  apiTimeoutMs: number;
  defaultK: number;
  searchDefaultLimit: number;
  dreamAuto: boolean;
  debug: boolean;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === '0' || v === 'false') return false;
  if (v === '1' || v === 'true') return true;
  return fallback;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Resolve runtime configuration from environment variables.
 * Project scope is derived from cwd: walk up looking for `.smemory/`, otherwise the cwd itself.
 * Tests isolate state by pointing cwd at a sandbox project dir (and SMARTER_MEMORY_HOME at a temp home).
 */
export function getConfig(overrides: Partial<AppConfig> & { cwd?: string } = {}): AppConfig {
  const { cwd: cwdOverride, ...rest } = overrides;
  const home = path.resolve(
    process.env.SMARTER_MEMORY_HOME || path.join(os.homedir(), '.smarter-memory'),
  );
  const codexHome = path.resolve(
    process.env.SMARTER_MEMORY_CODEX_HOME ||
      process.env.CODEX_HOME ||
      path.join(os.homedir(), '.codex'),
  );
  const geminiHome = path.resolve(
    process.env.SMARTER_MEMORY_GEMINI_HOME || path.join(os.homedir(), '.gemini'),
  );
  const claudeHome = path.resolve(
    process.env.SMARTER_MEMORY_CLAUDE_HOME ||
      process.env.CLAUDE_CONFIG_DIR ||
      path.join(os.homedir(), '.claude'),
  );
  const startCwd = path.resolve(
    cwdOverride || process.env.SMARTER_MEMORY_PROJECT || process.cwd(),
  );
  const projectRoot = findProjectRoot(startCwd, home);
  const projectDir = path.join(projectRoot, PROJECT_DIR_NAME);
  // Unix domain socket on POSIX (< 108 bytes on Linux), Named Pipe on Windows.
  const socketPath = process.env.SMARTER_MEMORY_SOCKET || defaultIpcPath(projectDir);
  const llmRaw = (process.env.SMARTER_MEMORY_LLM || 'codex').toLowerCase();

  const cfg: AppConfig = {
    home,
    settingsPath: settingsFilePath(home),
    projectRoot,
    projectDir,
    configPath: memoryConfigPath(projectRoot),
    memoryMdPath: path.join(projectDir, 'MEMORY.md'),
    pinnedMdPath: path.join(projectDir, 'PINNED.md'),
    wikiDir: path.join(projectDir, 'wiki'),
    codexHome,
    geminiHome,
    claudeHome,
    dbPath: path.join(projectDir, 'memory.db'),
    runtimeDir: path.join(projectDir, 'runtime'),
    spoolDir: path.join(projectDir, 'runtime', 'spool'),
    socketPath,
    pidPath: path.join(projectDir, 'runtime', 'daemon.pid'),
    logPath: path.join(projectDir, 'runtime', 'daemon.log'),
    disableFlagPath: path.join(home, 'disabled'),
    manifestPath: path.join(home, 'install-manifest.json'),
    skillsDir: path.join(path.resolve(process.env.SMARTER_MEMORY_AGENTS_HOME || path.join(os.homedir(), '.agents')), 'skills'),
    idleTimeoutMs: envInt('SMARTER_MEMORY_IDLE_TIMEOUT_MS', 60_000),
    debounceMs: envInt('SMARTER_MEMORY_DEBOUNCE_MS', 1_500),
    hookBudgetStopMs: envInt('SMARTER_MEMORY_HOOK_BUDGET_STOP_MS', 200),
    daemonStartWaitMs: envInt('SMARTER_MEMORY_START_WAIT_MS', 2_500),
    llmMode:
      llmRaw === 'mock'
        ? 'mock'
        : llmRaw === 'agy'
          ? 'agy'
          : llmRaw === 'claude'
            ? 'claude'
            : llmRaw === 'auto'
              ? 'auto'
              : 'codex',
    codexBin: process.env.SMARTER_MEMORY_CODEX_BIN || 'codex',
    codexTimeoutMs: envInt('SMARTER_MEMORY_CODEX_TIMEOUT_MS', 180_000),
    agyBin: process.env.SMARTER_MEMORY_AGY_BIN || 'agy',
    agyTimeoutMs: envInt('SMARTER_MEMORY_AGY_TIMEOUT_MS', 180_000),
    claudeBin: process.env.SMARTER_MEMORY_CLAUDE_BIN || 'claude',
    claudeTimeoutMs: envInt('SMARTER_MEMORY_CLAUDE_TIMEOUT_MS', 180_000),
    apiTimeoutMs: envInt('SMARTER_MEMORY_API_TIMEOUT_MS', 180_000),
    defaultK: envInt('SMARTER_MEMORY_K', 5),
    searchDefaultLimit: envInt('SMARTER_MEMORY_SEARCH_LIMIT', 5),
    dreamAuto: envBool('SMARTER_MEMORY_DREAM_AUTO', true),
    debug: process.env.SMARTER_MEMORY_DEBUG === '1',
  };
  return { ...cfg, ...rest };
}