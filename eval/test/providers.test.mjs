import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { OpenAIProvider } from '../lib/providers/openai.mjs';
import { AnthropicProvider } from '../lib/providers/anthropic.mjs';
import { MockProvider } from '../lib/providers/mock.mjs';
import { createProvider, providerLabel } from '../lib/providers/index.mjs';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const json = body ? JSON.parse(body) : null;
      const out = handler({ method: req.method, url: req.url, headers: req.headers, body: json });
      res.writeHead(out.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('OpenAIProvider: sends chat/completions payload with tools + parses tool_calls', async () => {
  let captured = null;
  const { server, baseUrl } = await startServer((req) => {
    captured = req;
    return {
      body: {
        id: 'chatcmpl-1',
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Let me look.',
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } },
                { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: 'oops-not-json' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      },
    };
  });
  try {
    const p = new OpenAIProvider({ type: 'openai', model: 'test-model', base_url: `${baseUrl}/v1`, api_key: 'k-test', temperature: 0, max_tokens: 123 });
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok', tool_calls: [{ id: 'call_1', name: 'bash', arguments: { command: 'ls' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'file.txt' },
    ];
    const tools = [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } }];
    const res = await p.chat({ messages, tools });
    assert.equal(captured.url, '/v1/chat/completions');
    assert.equal(captured.headers.authorization, 'Bearer k-test');
    assert.equal(captured.body.model, 'test-model');
    assert.equal(captured.body.max_tokens, 123);
    assert.equal(captured.body.messages[0].role, 'system');
    assert.equal(captured.body.messages[2].tool_calls[0].function.arguments, JSON.stringify({ command: 'ls' }));
    assert.equal(captured.body.messages[3].tool_call_id, 'call_1');
    assert.equal(captured.body.tools[0].function.name, 'bash');
    assert.equal(captured.body.tool_choice, 'auto');
    assert.equal(res.text, 'Let me look.');
    assert.equal(res.toolCalls.length, 2);
    assert.deepEqual(res.toolCalls[0].arguments, { command: 'ls' });
    assert.ok(res.toolCalls[1].arguments.__parse_error);
    assert.deepEqual(res.usage, { input_tokens: 11, output_tokens: 7 });
  } finally {
    server.close();
  }
});

test('OpenAIProvider: exposes API error body and requires a key', async () => {
  const { server, baseUrl } = await startServer(() => ({ status: 401, body: { error: { message: 'bad key' } } }));
  try {
    const p = new OpenAIProvider({ type: 'openai', model: 'm', base_url: baseUrl, api_key: 'bad' });
    await assert.rejects(() => p.chat({ messages: [{ role: 'user', content: 'x' }] }), /401/);
    assert.throws(() => new OpenAIProvider({ type: 'openai', model: 'm', base_url: baseUrl, api_key: null, api_key_env: 'SOME_UNSET_ENV_FOR_TEST' }), /Missing API key/);
  } finally {
    server.close();
  }
});

test('AnthropicProvider: system/tool blocks, alternating merge, tool_use parsing', async () => {
  let captured = null;
  const { server, baseUrl } = await startServer((req) => {
    captured = req;
    return {
      body: {
        id: 'msg_1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will run a command.' },
          { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } },
        ],
        usage: { input_tokens: 21, output_tokens: 9 },
      },
    };
  });
  try {
    const p = new AnthropicProvider({ type: 'anthropic', model: 'claude-test', base_url: baseUrl, api_key: 'ak', max_tokens: 256 });
    const messages = [
      { role: 'system', content: 'sys-a' },
      { role: 'system', content: 'sys-b' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'calling', tool_calls: [{ id: 'toolu_1', name: 'bash', arguments: { command: 'ls' } }] },
      { role: 'tool', tool_call_id: 'toolu_1', content: 'a.txt' },
    ];
    const tools = [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } }];
    const res = await p.chat({ messages, tools });
    assert.equal(captured.url, '/v1/messages');
    assert.equal(captured.headers['x-api-key'], 'ak');
    assert.equal(captured.headers['anthropic-version'], '2023-06-01');
    assert.equal(captured.body.system, 'sys-a\n\nsys-b');
    assert.equal(captured.body.messages[0].role, 'user');
    assert.equal(captured.body.messages[1].role, 'assistant');
    assert.deepEqual(captured.body.messages[1].content[1], { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } });
    const lastUser = captured.body.messages[2];
    assert.equal(lastUser.role, 'user');
    assert.equal(lastUser.content[0].type, 'tool_result');
    assert.equal(lastUser.content[0].tool_use_id, 'toolu_1');
    assert.equal(captured.body.tools[0].input_schema.type, 'object');
    assert.equal(res.text, 'I will run a command.');
    assert.deepEqual(res.toolCalls, [{ id: 'toolu_1', name: 'bash', arguments: { command: 'ls' } }]);
    assert.deepEqual(res.usage, { input_tokens: 21, output_tokens: 9 });
  } finally {
    server.close();
  }
});

test('AnthropicProvider: merges consecutive tool results into one user message and errors on HTTP failure', async () => {
  const { system, messages } = AnthropicProvider.toRequest([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', name: 'a', arguments: {} }, { id: 't2', name: 'b', arguments: {} }] },
    { role: 'tool', tool_call_id: 't1', content: '1' },
    { role: 'tool', tool_call_id: 't2', content: '2' },
  ]);
  assert.equal(system, '');
  assert.equal(messages.length, 3);
  assert.equal(messages[2].content.length, 2);
  assert.equal(messages[2].content[1].tool_use_id, 't2');

  const { server, baseUrl } = await startServer(() => ({ status: 500, body: { error: 'boom' } }));
  try {
    const p = new AnthropicProvider({ type: 'anthropic', model: 'm', base_url: baseUrl, api_key: 'k' });
    await assert.rejects(() => p.chat({ messages: [{ role: 'user', content: 'x' }] }), /500/);
    assert.throws(() => new AnthropicProvider({ type: 'anthropic', model: 'm', api_key: null, api_key_env: 'SOME_UNSET_ENV_FOR_TEST' }), /Missing API key/);
  } finally {
    server.close();
  }
});

test('MockProvider: scripted tool calls, exhaustion error, provider factory', async () => {
  const script = [{ text: 'thinking', tool_calls: [{ name: 'bash', arguments: { command: 'echo hi' } }] }, { text: 'done' }];
  const p = new MockProvider({ model: 'mock-x', script });
  const r1 = await p.chat({ messages: [] });
  assert.equal(r1.text, 'thinking');
  assert.equal(r1.toolCalls[0].name, 'bash');
  assert.deepEqual(r1.toolCalls[0].arguments, { command: 'echo hi' });
  const r2 = await p.chat({ messages: [] });
  assert.equal(r2.toolCalls.length, 0);
  await assert.rejects(() => p.chat({ messages: [] }), /exhausted/);
  const fnProvider = new MockProvider({ script: (n) => ({ text: `call ${n}` }) });
  assert.equal((await fnProvider.chat({ messages: [] })).text, 'call 1');
  assert.equal(createProvider({ type: 'mock' }).type, 'mock');
  assert.equal(providerLabel({ type: 'openai', model: 'gpt-x' }, 'mini'), 'openai:gpt-x');
  assert.equal(providerLabel({ type: 'codex', model: null }, 'codex'), 'codex-cli:default');
  assert.equal(providerLabel({ type: 'codex', model: null }, 'mini'), 'codex-local:default');
  assert.throws(() => createProvider({ type: 'codex' }, { agentType: 'codex' }), /agent\.type=codex/);
});
