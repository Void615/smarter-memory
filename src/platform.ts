import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const isWindows = process.platform === 'win32';

const CMD_EXT_RE = /\.(cmd|bat)$/i;
const HAS_PATH_SEP_RE = /[\\/]/;

const codexBinCache = new Map<string, string>();
const winCmdCache = new Map<string, string>();

function sha1Hex(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex');
}

/** Resolve symlinks and normalize path; walks up to nearest existing ancestor for non-existent subpaths. */
export function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  const real = fs.realpathSync.native ?? fs.realpathSync;
  try {
    return real(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        return path.join(real(cur), ...tail.reverse());
      } catch {
        /* keep walking up */
      }
    }
  }
}

/** Canonical comparison/hash key: lowercase on Windows to handle drive-letter & FS case mismatches. */
export function normalizePathKey(p: string): string {
  const c = canonicalPath(p);
  return isWindows ? c.toLowerCase() : c;
}

export function isNamedPipe(p: string): boolean {
  return p.startsWith('\\\\.\\pipe\\');
}

/**
 * Derive the daemon IPC endpoint for a project directory:
 * - POSIX: short Unix domain socket path in tmpdir (< 108 bytes on Linux).
 * - Windows: Named Pipe (no filesystem artifact, no path length issues).
 */
export function defaultIpcPath(projectDir: string): string {
  const key = sha1Hex(normalizePathKey(projectDir)).slice(0, 12);
  return isWindows ? `\\\\.\\pipe\\sm-${key}` : path.join(os.tmpdir(), `sm-${key}.sock`);
}

/** Remove stale Unix domain socket file; no-op for Windows Named Pipes. */
export function cleanupIpcPath(p: string): void {
  if (isNamedPipe(p)) return;
  try {
    fs.unlinkSync(p);
  } catch {
    /* ignore */
  }
}

/** Restrict Unix domain socket permissions to owner; no-op on Windows / Named Pipes. */
export function secureIpcPath(p: string): void {
  if (isWindows || isNamedPipe(p)) return;
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    /* ignore */
  }
}

function whereExe(command: string): string | null {
  try {
    const res = spawnSync('where.exe', [command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/\.ps1$/i.test(l) && fs.existsSync(l));
    if (lines.length === 0) return null;
    // Prefer direct executables over .cmd/.bat shims so we avoid shell invocation when possible.
    return lines.find((l) => /\.exe$/i.test(l)) ?? lines.find((l) => CMD_EXT_RE.test(l)) ?? lines[0];
  } catch {
    return null;
  }
}

function probeWindowsAppsCodex(): string | null {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const windowsApps = path.join(programFiles, 'WindowsApps');
  try {
    const entries = fs
      .readdirSync(windowsApps)
      .filter((name) => /^OpenAI\.Codex_/i.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const entry of entries) {
      const candidate = path.join(windowsApps, entry, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    /* Standard users typically receive EPERM listing WindowsApps; fall back to Get-AppxPackage. */
  }

  try {
    const res = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation",
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8000,
        windowsHide: true,
      },
    );
    if (res.status === 0 && res.stdout) {
      const loc = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (loc) {
        const candidate = path.join(loc, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    /* ignore */
  }

  return null;
}

/**
 * Resolve the Codex CLI binary path.
 * On Windows, bare `codex` (when not on PATH) falls back to the Microsoft Store / MSIX
 * Codex Desktop bundle under `WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`.
 */
export function resolveCodexBin(configured: string): string {
  if (!isWindows || !configured) return configured;
  const cached = codexBinCache.get(configured);
  if (cached) return cached;

  if (HAS_PATH_SEP_RE.test(configured)) {
    codexBinCache.set(configured, configured);
    return configured;
  }

  const fromWhere = whereExe(configured);
  if (fromWhere) {
    codexBinCache.set(configured, fromWhere);
    return fromWhere;
  }

  if (configured.toLowerCase() === 'codex') {
    const bundled = probeWindowsAppsCodex();
    if (bundled) {
      codexBinCache.set(configured, bundled);
      return bundled;
    }
  }

  codexBinCache.set(configured, configured);
  return configured;
}

function resolveWindowsBin(bin: string): string {
  if (!isWindows || !bin || HAS_PATH_SEP_RE.test(bin) || path.extname(bin)) return bin;
  const cached = winCmdCache.get(bin);
  if (cached) return cached;
  const found = whereExe(bin);
  if (found) {
    winCmdCache.set(bin, found);
    return found;
  }
  return bin;
}

/** Quote a single argument for `cmd.exe /d /s /c "..."`. */
function quoteCmdArg(arg: string): string {
  if (arg === '' || /[\s"&|<>^()%!]/.test(arg)) {
    return `"${arg.replace(/"/g, '""')}"`;
  }
  return arg;
}

function buildWindowsCommand(bin: string, args: string[]): {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
} {
  const resolved = resolveWindowsBin(bin);
  if (CMD_EXT_RE.test(resolved)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = [quoteCmdArg(resolved), ...args.map(quoteCmdArg)].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: resolved, args };
}

/** Spawn a CLI process cross-platform, handling Windows `.cmd`/`.bat` shims and hiding console windows. */
export function spawnCli(bin: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  if (!isWindows) {
    return spawn(bin, args, opts);
  }
  const cmd = buildWindowsCommand(bin, args);
  return spawn(cmd.command, cmd.args, {
    ...opts,
    windowsHide: true,
    ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

/** Synchronously execute a CLI process cross-platform, handling Windows `.cmd`/`.bat` shims. */
export function execCliSync(
  bin: string,
  args: string[],
  opts: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'> & { encoding?: BufferEncoding } = {},
): SpawnSyncReturns<string> {
  const encoding = opts.encoding ?? 'utf8';
  if (!isWindows) {
    return spawnSync(bin, args, { ...opts, encoding });
  }
  const cmd = buildWindowsCommand(bin, args);
  return spawnSync(cmd.command, cmd.args, {
    ...opts,
    encoding,
    windowsHide: true,
    ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

/** Terminate a spawned process and any child processes it started. */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (isWindows && pid) {
    try {
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      if (res.status === 0) return;
    } catch {
      /* fallback below */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

function escapePowerShellSingle(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * Format a hook `command` string for hooks.json:
 * - POSIX: `"<nodeBin>" "<hookJs>" <args...>`
 * - Windows: `& '<nodeBin>' '<hookJs>' <args...>` (Codex/Antigravity run Windows hooks via PowerShell,
 *   where a quoted executable path without `&` is a syntax error, and single quotes protect `$` and spaces).
 */
export function formatHookCommand(
  nodeBin: string,
  hookJs: string,
  args: string[],
  win32 = isWindows,
): string {
  const tail = args.length > 0 ? ` ${args.join(' ')}` : '';
  if (win32) {
    return `& '${escapePowerShellSingle(nodeBin)}' '${escapePowerShellSingle(hookJs)}'${tail}`;
  }
  return `"${nodeBin}" "${hookJs}"${tail}`;
}
