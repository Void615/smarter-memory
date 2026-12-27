#!/usr/bin/env node
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { getConfig } from '../config';
import { callDaemon } from '../daemon/client';
import { RECALL_INSTRUCTIONS } from '../recall-instructions';
import { VERSION } from '../version';

const TOOLS = [
  {
    name: 'memory_pages',
    description:
      'List the project memory pages (目录): what each page is for, which fields it has, and how many active items it holds. ' +
      'Call this first to decide which page to search. No parameters.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'memory_search',
    description:
      'Search one memory page of the current project (in-page lexical retrieval, 0-LLM). ' +
      'Returns matching active items with item_id, title, fields and updated_at; empty items means nothing recorded on that page for the query.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['page', 'query'],
      properties: {
        page: { type: 'string', description: 'Page id from memory_pages (e.g. nav, convention, pitfall, recent, experience, preference, environment, pointer, term).' },
        query: { type: 'string', description: 'What you want to recall, keywords or a short natural-language phrase.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max items to return (default 5).' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'memory_edit',
    description:
      'Edit an existing active memory item after verifying it against the current code or user instructions (feedback tool). ' +
      'Can only edit title/fields of an existing item returned by memory_search — it cannot create, delete or invalidate items. ' +
      'Edited items become protected against later automatic deposits.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Item id returned by memory_search.' },
        title: { type: 'string', description: 'New title (optional, at least one of title/fields required).' },
        fields: {
          type: 'object',
          description: 'Fields to replace on this item; keys must be declared on the item page (see memory_pages).',
          additionalProperties: { type: 'string' },
        },
        reason: { type: 'string', description: 'Why the edit is needed (recorded in revision history).' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
  const cfg = getConfig({ cwd: process.cwd() });
  if (fs.existsSync(cfg.disableFlagPath)) {
    return toolText('smarter-memory is disabled. Run `smarter-memory enable` to re-enable.', true);
  }

  if (name === 'memory_pages') {
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'pages',
      {},
      { timeoutMs: 60_000, autoStart: true, waitMs: 3_000 },
    );
    return toolText(JSON.stringify(res, null, 2));
  }

  if (name === 'memory_search') {
    const page = typeof args.page === 'string' ? args.page.trim() : '';
    const query = typeof args.query === 'string' ? args.query : '';
    if (!page) return toolText('page is required (call memory_pages to see available pages)', true);
    if (!query.trim()) return toolText('query is required', true);
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'memory_search',
      { page, query, limit: args.limit },
      { timeoutMs: 60_000, autoStart: true, waitMs: 3_000 },
    );
    return toolText(JSON.stringify(res, null, 2));
  }

  if (name === 'memory_edit') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return toolText('id is required', true);
    if (typeof args.title !== 'string' && !args.fields) return toolText('at least one of title / fields is required', true);
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'memory_edit',
      { id, title: args.title, fields: args.fields, reason: args.reason, actor: 'agent' },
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
        instructions: RECALL_INSTRUCTIONS,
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
