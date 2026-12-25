import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildCodexPrompt } from './prompt.mjs';

/**
 * Build the `codex exec` argument vector for an evaluation task.
 * Conditions:
 *   none            → -c features.memories=false
 *   native          → -c features.memories=true
 *   smarter-memory  → Smarter Memory hooks + MCP installed into the isolated CODEX_HOME,
 *                     --dangerously-bypass-hook-trust so hooks run unattended,
 *                     native memories off by default (override: agent.codex.native_memories=true)
 */
export function buildCodexArgs({ cfg, workspace, condition, lastMessagePath }) {
  const c = cfg.agent.codex || {};
  const args = ['exec', '--cd', workspace, '--sandbox', c.sandbox || 'workspace-write', '--json'];
  if (lastMessagePath) args.push('-o', lastMessagePath);
  if (cfg.provider?.model) args.push('-m', cfg.provider.model);

  if (condition === 'none') {
    args.push('-c', 'features.memories=false');
  } else if (condition === 'native') {
    args.push('-c', 'features.memories=true');
  } else if (condition === 'smarter-memory') {
    if (c.bypass_hook_trust !== false) args.push('--dangerously-bypass-hook-trust');
    args.push('-c', `features.memories=${c.native_memories === true ? 'true' : 'false'}`);
  }
  if (Array.isArray(c.extra_args)) args.push(...c.extra_args.map(String));
  args.push('-');
  return args;
}

/** Best-effort token usage extraction from `codex exec --json` JSONL output. */
export function parseCodexUsage(stdout) {
  let input = 0;
  let output = 0;
  let found = false;
  let toolEvents = 0;
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = obj.usage || obj.msg?.usage || obj.payload?.usage || obj.info?.usage || null;
    if (usage && typeof usage === 'object') {
      const i = usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens;
      const o = usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens;
      if (typeof i === 'number' && typeof o === 'number') {
        input = i; // codex reports cumulative usage per turn; keep the latest snapshot
        output = o;
        found = true;
      }
    }
    const t = obj.type || obj.msg?.type || '';
    const itemType = obj.item?.type || obj.msg?.item?.type || '';
    if (/function_call|command_execution|file_change|mcp_tool_call|tool_call/.test(`${t} ${itemType}`)) toolEvents++;
  }
  return {
    tokens_in: found ? input : null,
    tokens_out: found ? output : null,
    tool_events: toolEvents || null,
  };
}

/**
 * Run one task with the real Codex CLI as the agent backend.
 * `seqEnv` comes from memory.prepareCodexEnv (isolated CODEX_HOME + optional SMARTER_MEMORY_HOME/SOCKET).
 */
export function runCodexAgent({ task, workspace, cfg, seqEnv, taskDir, log = () => {} }) {
  const started = Date.now();
  const c = cfg.agent.codex || {};
  const prompt = buildCodexPrompt(task);
  const lastMessagePath = path.join(taskDir, 'codex-last-message.txt');
  const stdoutPath = path.join(taskDir, 'codex-exec.stdout.jsonl');
  const stderrPath = path.join(taskDir, 'codex-exec.stderr.log');
  const args = buildCodexArgs({ cfg, workspace, condition: cfg.condition, lastMessagePath });
  const timeoutMs = Number(cfg.agent.task_timeout_ms) || 1800000;

  log(`  [codex] ${c.bin || 'codex'} ${args.filter((a) => a !== prompt).join(' ')}`.slice(0, 300));
  const res = spawnSync(c.bin || 'codex', args, {
    cwd: workspace,
    input: prompt,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 128 * 1024 * 1024,
    env: seqEnv?.env || process.env,
  });

  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  try {
    fs.writeFileSync(stdoutPath, stdout);
    fs.writeFileSync(stderrPath, stderr);
  } catch {
    /* ignore log write failures */
  }
  const usage = parseCodexUsage(stdout);
  let finalText = '';
  try {
    if (fs.existsSync(lastMessagePath)) finalText = fs.readFileSync(lastMessagePath, 'utf8').trim();
  } catch {
    /* ignore */
  }
  let status = res.status === 0 ? 'completed' : 'error';
  let error = null;
  if (res.error) {
    status = 'error';
    error = String(res.error.message || res.error);
  } else if (res.status !== 0) {
    error = `codex exec exited with code ${res.status}: ${(stderr || stdout).slice(-400)}`;
  }

  return {
    status,
    error,
    final_text: finalText.slice(0, 8000),
    duration_ms: Date.now() - started,
    steps: null,
    tool_calls: usage.tool_events,
    tool_ok: null,
    tokens_in: usage.tokens_in,
    tokens_out: usage.tokens_out,
    transcript_path: stdoutPath,
    stderr_path: stderrPath,
  };
}