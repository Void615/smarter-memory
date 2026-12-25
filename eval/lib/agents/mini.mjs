import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MINI_SYSTEM_PROMPT, buildTaskPrompt } from './prompt.mjs';
import { clipText } from '../providers/util.mjs';

export const MINI_TOOLS = [
  {
    name: 'bash',
    description: 'Run a bash command in the repository root. Returns exit code and combined stdout/stderr (truncated).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to execute.' },
        timeout_ms: { type: 'integer', description: 'Optional timeout in milliseconds (default: agent.command_timeout_ms).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 file inside the repository. Optionally specify 1-based start_line/end_line.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the repository root.' },
        start_line: { type: 'integer' },
        end_line: { type: 'integer' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file inside the repository with the given content.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the repository root.' },
        content: { type: 'string', description: 'Full new file content.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
];

function resolveInside(workspace, relPath) {
  const base = path.resolve(workspace);
  const target = path.resolve(base, String(relPath || ''));
  const rel = path.relative(base, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path escapes the workspace: ${relPath}`);
  }
  return target;
}

function runBash(workspace, command, timeoutMs) {
  const res = spawnSync('bash', ['-lc', command], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error) {
    return { ok: false, text: `tool error: ${String(res.error.message || res.error)}` };
  }
  const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
  const header = `exit code: ${res.status ?? 'null'}${res.signal ? ` (signal ${res.signal})` : ''}`;
  return { ok: res.status === 0, text: clipText(`${header}\n${combined || '(no output)'}`, 16000) };
}

function readFile(workspace, args) {
  const p = resolveInside(workspace, args.path);
  if (!fs.existsSync(p)) return { ok: false, text: `file not found: ${args.path}` };
  const stat = fs.statSync(p);
  if (stat.isDirectory()) return { ok: false, text: `is a directory: ${args.path}` };
  if (stat.size > 2 * 1024 * 1024) return { ok: false, text: `file too large (${stat.size} bytes); use bash with head/sed` };
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  let start = 1;
  let end = lines.length;
  if (Number.isInteger(args.start_line)) start = Math.max(1, args.start_line);
  if (Number.isInteger(args.end_line)) end = Math.min(lines.length, args.end_line);
  if (end < start) return { ok: false, text: 'invalid line range' };
  const body = lines.slice(start - 1, end).join('\n');
  return { ok: true, text: clipText(`lines ${start}-${end} of ${args.path} (total ${lines.length}):\n${body}`, 20000) };
}

function writeFile(workspace, args) {
  const p = resolveInside(workspace, args.path);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, String(args.content ?? ''), 'utf8');
  return { ok: true, text: `wrote ${Buffer.byteLength(String(args.content ?? ''), 'utf8')} bytes to ${args.path}` };
}

export function executeMiniTool(name, args, { workspace, cfg }) {
  try {
    if (args && args.__parse_error) return { ok: false, text: `bad tool arguments: ${args.__parse_error}` };
    if (name === 'bash') {
      if (typeof args.command !== 'string' || !args.command.trim()) return { ok: false, text: 'bash requires a non-empty command' };
      const timeoutMs = Math.min(Math.max(1000, args.timeout_ms || cfg.agent.command_timeout_ms || 60000), 1800000);
      return runBash(workspace, args.command, timeoutMs);
    }
    if (name === 'read_file') return readFile(workspace, args);
    if (name === 'write_file') return writeFile(workspace, args);
    return { ok: false, text: `unknown tool: ${name}` };
  } catch (e) {
    return { ok: false, text: `tool error: ${String(e.message || e)}` };
  }
}

/**
 * Lightweight ReAct-style agent loop that works with any chat provider
 * (OpenAI-compatible / Anthropic / Mock). This is what makes the harness
 * "provider-ready": plug in a provider config and the loop runs unchanged.
 */
export async function runMiniAgent({ task, workspace, provider, cfg, log = () => {} }) {
  const started = Date.now();
  const messages = [
    { role: 'system', content: MINI_SYSTEM_PROMPT },
    { role: 'user', content: buildTaskPrompt(task) },
  ];
  const stats = { steps: 0, tool_calls: 0, tool_ok: 0, tokens_in: 0, tokens_out: 0 };
  let finalText = '';
  let status = 'max_steps';
  let error = null;
  const maxSteps = Number(cfg.agent.max_steps) || 40;

  try {
    for (let step = 1; step <= maxSteps; step++) {
      stats.steps = step;
      const res = await provider.chat({ messages, tools: MINI_TOOLS, model: cfg.provider.model });
      stats.tokens_in += res.usage?.input_tokens ?? 0;
      stats.tokens_out += res.usage?.output_tokens ?? 0;
      const toolCalls = res.toolCalls || [];
      messages.push({ role: 'assistant', content: res.text || '', tool_calls: toolCalls });
      if (!toolCalls.length) {
        finalText = res.text || '';
        status = 'completed';
        break;
      }
      for (const tc of toolCalls) {
        stats.tool_calls++;
        const out = executeMiniTool(tc.name, tc.arguments, { workspace, cfg });
        if (out.ok) stats.tool_ok++;
        messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.name, content: out.text });
        log(`  [step ${step}] ${tc.name} → ${out.ok ? 'ok' : 'error'} (${out.text.length} chars)`);
      }
    }
    if (status !== 'completed' && !finalText) {
      finalText = `(stopped after ${stats.steps} steps without a final answer)`;
    }
  } catch (e) {
    status = 'error';
    error = String(e?.message || e);
  }

  return {
    status,
    error,
    final_text: clipText(finalText, 8000),
    duration_ms: Date.now() - started,
    ...stats,
    transcript: messages,
  };
}