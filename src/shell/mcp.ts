#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { antigravityPluginDir } from '../adapters/antigravity';
import { claudePluginDir } from '../adapters/claude';
import { getConfig } from '../config';
import { callDaemon, hasProjectStore } from '../daemon/client';
import { listWikiPages } from '../dream/engine';
import { findPage, loadMemoryConfig, pageFieldNames } from '../memory-config';
import { resolveProject } from '../project-resolver';
import { RECALL_INSTRUCTIONS } from '../recall-instructions';
import { fileExists } from '../store/store';
import { isPathWithin } from '../util';
import { VERSION } from '../version';

const CWD_PROP = {
  type: 'string',
  description:
    'Absolute path to the current project / workspace directory (optional; required when the MCP server process cwd is not inside the project, e.g. global Antigravity plugin).',
};

const TOOLS = [
  {
    name: 'memory_pages',
    description:
      'List the project memory pages (目录): what each page is for, which fields it has, and how many active items it holds, ' +
      'along with read-only L3/L2 entry indexes (`memory_md` and `wiki` metadata, without full file contents). ' +
      'Call this first to decide which doc to read or which page to search. Pass `cwd` (current workspace absolute path) when running via a global plugin MCP server.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { cwd: CWD_PROP } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'memory_search',
    description:
      'Search one memory page of the current project (in-page lexical retrieval, 0-LLM). ' +
      'Returns matching active items with item_id, title, fields and updated_at (weighted toward higher protection levels). ' +
      'Omit `query` or pass an empty string to list the top active items on that page ordered by protection and recency. ' +
      'Empty items means nothing recorded on that page for the query.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['page'],
      properties: {
        page: { type: 'string', description: 'Page id from memory_pages (e.g. nav, convention, pitfall, recent, experience, preference, environment, pointer, term).' },
        query: { type: 'string', description: 'Optional keywords or a short natural-language phrase. Omit or leave empty to list top active items by authority and recency.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max items to return (default 5).' },
        cwd: CWD_PROP,
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'memory_add',
    description:
      'Add a new protected memory item when the user explicitly asks to remember a project fact. ' +
      'Validates page, title and fields against the current project config; if an item with the same title already exists on that page (including invalidated), returns a conflict with its item id instead of overwriting or resurrecting it — use memory_search / memory_edit to handle the existing item. ' +
      'The new item is fixed to protection=1 and source=agent, immediately searchable from other hosts, and later automatic deposits cannot overwrite or invalidate it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['page', 'title', 'fields'],
      properties: {
        page: { type: 'string', description: 'Page id from memory_pages (e.g. convention, preference, environment).' },
        title: { type: 'string', description: 'Item title (≤ config limits.title_max).' },
        fields: {
          type: 'object',
          description: 'Business fields for the page; keys must be declared on the target page (see memory_pages), values must be strings.',
          additionalProperties: { type: 'string' },
        },
        reason: { type: 'string', description: 'Why this memory is added (recorded in revision history).' },
        cwd: CWD_PROP,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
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
        cwd: CWD_PROP,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

let clientSupportsRoots = false;
let cachedRoots: string[] | null = null;
let rootsFetchPromise: Promise<string[]> | null = null;
let nextServerReqId = 1;
const pendingServerRequests = new Map<string, (msg: any) => void>();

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

function isExistingDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseRootUri(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  try {
    const localPath = fileURLToPath(uri);
    return isExistingDir(localPath) ? localPath : null;
  } catch {
    return null;
  }
}

function sendServerRequest(method: string, params: Record<string, unknown>, timeoutMs = 1500): Promise<any> {
  const id = `sm-srv-${nextServerReqId++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingServerRequests.delete(id);
      reject(new Error(`MCP client request timed out: ${method}`));
    }, timeoutMs);
    pendingServerRequests.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function queryClientRoots(): Promise<string[]> {
  if (!clientSupportsRoots) return [];
  if (cachedRoots !== null) return cachedRoots;
  if (rootsFetchPromise) return rootsFetchPromise;
  rootsFetchPromise = (async () => {
    try {
      const resp = await sendServerRequest('roots/list', {}, 1500);
      if (resp?.error) {
        cachedRoots = [];
        return [];
      }
      const rawRoots = Array.isArray(resp?.result?.roots) ? resp.result.roots : [];
      const dirs: string[] = [];
      for (const r of rawRoots) {
        const dir = parseRootUri(r?.uri);
        if (dir) dirs.push(dir);
      }
      cachedRoots = dirs;
      return dirs;
    } catch {
      cachedRoots = [];
      return [];
    } finally {
      rootsFetchPromise = null;
    }
  })();
  return rootsFetchPromise;
}

function isNonProjectManagedDir(dir: string, geminiHome: string, claudeHome: string, globalHome: string): boolean {
  const pluginDir = antigravityPluginDir(geminiHome);
  const claudeDir = claudePluginDir(claudeHome);
  return isPathWithin(dir, pluginDir) || isPathWithin(dir, claudeDir) || isPathWithin(dir, globalHome);
}

async function resolveMcpConfig(
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ cfg: ReturnType<typeof getConfig> } | { error: string }> {
  const baseCfg = getConfig();
  const explicitCwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
  const envProject = (process.env.SMARTER_MEMORY_PROJECT || '').trim();

  let targetCwd: string;
  let source: 'arg' | 'env' | 'roots' | 'process_cwd';

  if (explicitCwd) {
    targetCwd = path.resolve(explicitCwd);
    source = 'arg';
    if (!isExistingDir(targetCwd)) {
      return { error: `cwd does not exist or is not a directory: ${targetCwd}` };
    }
  } else if (envProject) {
    targetCwd = path.resolve(envProject);
    source = 'env';
  } else {
    const roots = await queryClientRoots();
    if (roots.length > 0) {
      targetCwd = path.resolve(roots[0]);
      source = 'roots';
    } else {
      targetCwd = path.resolve(process.cwd());
      source = 'process_cwd';
    }
  }

  if (isNonProjectManagedDir(targetCwd, baseCfg.geminiHome, baseCfg.claudeHome, baseCfg.home)) {
    const hint =
      source === 'arg'
        ? `cwd (${targetCwd}) points inside the smarter-memory plugin/home directory, not a project workspace.`
        : `smarter-memory MCP server process cwd (${targetCwd}) is inside the plugin/home directory, not a project workspace. Pass cwd="<absolute_workspace_path>" to ${toolName} (or set SMARTER_MEMORY_PROJECT).`;
    return { error: hint };
  }

  const cfg = getConfig({ cwd: targetCwd });
  return { cfg };
}

/**
 * Empty/uninitialized projects are answered from read-only config without starting a daemon
 * or creating `.smemory/` / `memory.db`. Existing knowledge stays readable regardless of
 * current source activation settings.
 */
function emptyProjectToolResult(
  name: string,
  args: Record<string, unknown>,
  cfg: ReturnType<typeof getConfig>,
): unknown | null {
  const loaded = loadMemoryConfig(cfg.projectRoot);
  if (!loaded.ok) {
    return toolText(`smarter-memory error: ${loaded.error}`, true);
  }
  const project = resolveProject({ cwd: cfg.projectRoot });
  if (name === 'memory_pages') {
    return toolText(
      JSON.stringify(
        {
          project_key: project.project_key,
          config_source: loaded.source,
          pages: loaded.config.pages.map((p) => ({
            page: p.id,
            title: p.title,
            description: p.description,
            fields: pageFieldNames(p),
            count: 0,
          })),
          memory_md: { exists: fileExists(cfg.memoryMdPath), path: cfg.memoryMdPath, last_run_at: null },
          wiki: listWikiPages(cfg.wikiDir),
        },
        null,
        2,
      ),
    );
  }
  if (name === 'memory_search') {
    const page = typeof args.page === 'string' ? args.page.trim() : '';
    if (!page) return toolText('page is required (call memory_pages to see available pages)', true);
    if (!findPage(loaded.config, page)) {
      return toolText(
        `smarter-memory error: 未知页面 "${page}"，可用页面：${loaded.config.pages.map((p) => p.id).join(', ')}`,
        true,
      );
    }
    const query = typeof args.query === 'string' ? args.query : '';
    return toolText(
      JSON.stringify(
        {
          project_key: project.project_key,
          page,
          query: query.trim(),
          candidate_count: 0,
          result_count: 0,
          latency_ms: 0,
          items: [],
        },
        null,
        2,
      ),
    );
  }
  if (name === 'memory_edit') {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return toolText('id is required', true);
    if (typeof args.title !== 'string' && !args.fields) {
      return toolText('at least one of title / fields is required', true);
    }
    return toolText(`smarter-memory error: 条目不存在：${id}`, true);
  }
  return null;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const resolved = await resolveMcpConfig(name, args);
  if ('error' in resolved) {
    return toolText(resolved.error, true);
  }
  const { cfg } = resolved;
  if (fs.existsSync(cfg.disableFlagPath)) {
    return toolText('smarter-memory is disabled. Run `smarter-memory enable` to re-enable.', true);
  }
  if (!hasProjectStore(cfg)) {
    const empty = emptyProjectToolResult(name, args, cfg);
    if (empty !== null) return empty;
  }

  if (name === 'memory_pages') {
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'pages',
      { cwd: cfg.projectRoot },
      { timeoutMs: 60_000, autoStart: true, waitMs: 3_000 },
    );
    return toolText(JSON.stringify(res, null, 2));
  }

  if (name === 'memory_search') {
    const page = typeof args.page === 'string' ? args.page.trim() : '';
    const query = typeof args.query === 'string' ? args.query : '';
    if (!page) return toolText('page is required (call memory_pages to see available pages)', true);
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'memory_search',
      { page, query, limit: args.limit, cwd: cfg.projectRoot },
      { timeoutMs: 60_000, autoStart: true, waitMs: 3_000 },
    );
    return toolText(JSON.stringify(res, null, 2));
  }

  if (name === 'memory_add') {
    const page = typeof args.page === 'string' ? args.page.trim() : '';
    const title = typeof args.title === 'string' ? args.title : '';
    if (!page) return toolText('page is required (call memory_pages to see available pages)', true);
    if (!title.trim()) return toolText('title is required', true);
    if (!args.fields || typeof args.fields !== 'object' || Array.isArray(args.fields)) {
      return toolText('fields is required (object mapping page field names to strings)', true);
    }
    const res = await callDaemon<Record<string, unknown>>(
      cfg,
      'memory_add',
      { page, title, fields: args.fields, reason: args.reason, cwd: cfg.projectRoot },
      { timeoutMs: 30_000, autoStart: true, waitMs: 3_000 },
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
      { id, title: args.title, fields: args.fields, reason: args.reason, actor: 'agent', cwd: cfg.projectRoot },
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

  // Response to a server-initiated JSON-RPC request (e.g. roots/list).
  if (hasId && !method) {
    const key = String(msg.id);
    const waiter = pendingServerRequests.get(key);
    if (waiter) {
      pendingServerRequests.delete(key);
      waiter(msg);
    }
    return;
  }

  if (!hasId) {
    if (method === 'notifications/roots/list_changed') {
      cachedRoots = null;
    }
    return; // notifications (initialized, cancelled, ...) need no reply
  }
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code: number, message: string) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

  try {
    if (method === 'initialize') {
      clientSupportsRoots = Boolean(msg.params?.capabilities?.roots);
      cachedRoots = null;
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
