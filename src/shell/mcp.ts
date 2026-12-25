#!/usr/bin/env node
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { getConfig } from '../config';
import { callDaemon } from '../daemon/client';
import { VERSION } from '../version';

const TOOLS = [
  {
    name: 'memory_search',
    description:
      'Search the project local business memory (navigation, conventions, pitfalls, recent decisions). ' +
      'Runs category routing → keyword localization → optional judge rerank, and returns refined items with item_id and provenance. ' +
      'Returns an explicit empty result when nothing is relevant.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'What you want to recall, in natural language.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max items to return (default 5).' },
        cwd: { type: 'string', description: 'Project working directory (defaults to the MCP server cwd).' },
        session_id: { type: 'string', description: 'Current Codex session id, if available.' },
      },
    },
  },
  {
    name: 'memory_mutate',
    description:
      'Correct or invalidate one memory item after verifying it against current code / user instructions. ' +
      'Updated or invalidated items are protected: later deposits from old sessions can never roll them back.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['item_id', 'action', 'reason'],
      properties: {
        item_id: { type: 'string', description: 'Item id returned by memory_search.' },
        action: { type: 'string', enum: ['update', 'invalidate'], description: 'update with new facts, or invalidate.' },
        title: { type: 'string', description: 'New title (for update).' },
        content: { type: 'string', description: 'New content (for update).' },
        triggers: {
          type: 'object',
          description: 'Optional new triggers: { paths, commands, keywords, error_fingerprints }.',
        },
        reason: { type: 'string', description: 'Why this item is wrong / outdated.' },
        cwd: { type: 'string', description: 'Project working directory (defaults to the MCP server cwd).' },
        session_id: { type: 'string', description: 'Current Codex session id, if available.' },
      },
    },
  },
];

function send(msg: unknown): void {
  try {
    fs.writeSync(1, JSON.stringify(msg) + '\n');
  } catch {
    /* ignore */
  }
}

function toolText(text: string, isError = false): unknown {
  return { content: [{ type: 'text', text }], isError };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const cfg = getConfig();
  if (fs.existsSync(cfg.disableFlagPath)) {
    return toolText('smarter-memory is disabled. Run `smarter-memory enable` to re-enable.', true);
  }
  const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd();
  const sessionId = typeof args.session_id === 'string' ? args.session_id : undefined;

  if (name === 'memory_search') {
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query.trim()) return toolText('query is required', true);
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'memory_search',
      { query, limit: args.limit, cwd, session_id: sessionId },
      { timeoutMs: 60_000, autoStart: true, waitMs: 3_000 },
    );
    return toolText(JSON.stringify(res, null, 2));
  }

  if (name === 'memory_mutate') {
    const itemId = typeof args.item_id === 'string' ? args.item_id : '';
    const action = typeof args.action === 'string' ? args.action : '';
    const reason = typeof args.reason === 'string' ? args.reason : '';
    if (!itemId || !action || !reason) return toolText('item_id, action and reason are required', true);
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'memory_mutate',
      {
        item_id: itemId,
        action,
        title: args.title,
        content: args.content,
        triggers: args.triggers,
        reason,
        actor: 'agent',
        cwd,
        session_id: sessionId,
      },
      { timeoutMs: 30_000, autoStart: true, waitMs: 3_000 },
    );
    return toolText(JSON.stringify(res, null, 2));
  }

  return toolText(`unknown tool: ${name}`, true);
}

async function handleMessage(msg: any): Promise<void> {
  if (!msg || typeof msg !== 'object') return;
  const hasId = msg.id !== undefined && msg.id !== null;
  const method = typeof msg.method === 'string' ? msg.method : '';
  if (!hasId) return; // notifications (initialized, cancelled, ...) need no reply
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code: number, message: string) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

  try {
    if (method === 'initialize') {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18';
      reply({
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: 'smarter-memory', version: VERSION },
      });
      return;
    }
    if (method === 'ping') {
      reply({});
      return;
    }
    if (method === 'tools/list') {
      reply({ tools: TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      if (!TOOLS.some((t) => t.name === name)) {
        error(-32602, `unknown tool: ${name}`);
        return;
      }
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(name, args);
        reply(result);
      } catch (e: any) {
        reply(toolText(`smarter-memory error: ${String(e?.message ?? e)}`, true));
      }
      return;
    }
    error(-32601, `method not found: ${method}`);
  } catch (e: any) {
    error(-32603, String(e?.message ?? e));
  }
}

async function main(): Promise<void> {
  // Recursion guard for codex exec subprocesses spawned by LLMRunner.
  if (process.env.SMARTER_MEMORY_INTERNAL === '1') return;
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const queue: Promise<void>[] = [];
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const p = handleMessage(msg);
    queue.push(p);
    void p.finally(() => {
      const i = queue.indexOf(p);
      if (i >= 0) queue.splice(i, 1);
    });
  });
  rl.on('close', async () => {
    await Promise.allSettled(queue);
    process.exit(0);
  });
}

void main();