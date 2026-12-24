// MCP tools must reject invalid arguments with a clean, specific error (never a crash such as
// "text.replace is not a function"), and search limit must be an integer from 1 to 50.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.VIDILEARN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-mcpval-'));
const modelsAvailable = fs.existsSync(path.join(process.env.VIDILEARN_MODEL_CACHE || path.join(os.homedir(), '.cache/vidilearn/models'), 'Xenova/all-MiniLM-L6-v2'));

async function call(name, args) {
  const { handleToolCall } = await import('../src/services/mcp.js');
  const r = await handleToolCall(name, args);
  return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
}

function assertInvalid(r, field) {
  assert.equal(r.isError, true, JSON.stringify(r.body));
  assert.equal(r.body.error?.code, 'INVALID_ARGUMENTS', JSON.stringify(r.body));
  assert.match(r.body.error.message, new RegExp(field));
}

describe('invalid arguments return INVALID_ARGUMENTS', () => {
  const cases = [
    ['search_memory', { query: 123, limit: 'x' }, 'query'],
    ['search_memory', {}, 'query'],
    ['search_memory', { query: '' }, 'query'],
    ['search_memory', { query: 'a', limit: 0 }, 'limit'],
    ['search_memory', { query: 'a', limit: 51 }, 'limit'],
    ['search_memory', { query: 'a', limit: 100000 }, 'limit'],
    ['search_memory', { query: 'a', limit: 2.5 }, 'limit'],
    ['search_memory', { query: 'a', limit: '5' }, 'limit'],
    ['search_memory', { query: 'a', extra: true }, 'extra'],
    ['get_transcript', { url: 42 }, 'url'],
    ['get_transcript', { url: 'https://youtu.be/x', lang: 7 }, 'lang'],
    ['summarize_document', { docId: 'abc' }, 'docId'],
    ['summarize_document', { docId: -1 }, 'docId'],
    ['retrieve_chunks', {}, 'docId'],
    ['retrieve_chunks', { docId: 1.5 }, 'docId'],
    ['trace_chunk', { chunkId: { a: 1 } }, 'chunkId'],
    ['trace_chunk', {}, 'chunkId'],
  ];
  for (const [tool, args, field] of cases) {
    test(`${tool} ${JSON.stringify(args)}`, async () => assertInvalid(await call(tool, args), field));
  }
  test('arguments that are not an object', async () => assertInvalid(await call('search_memory', ['q']), 'arguments'));
});

describe('valid arguments pass validation', { skip: !modelsAvailable && 'embedding model not available' }, () => {
  test('search_memory limit 1 and 50', async () => {
    for (const limit of [1, 50]) {
      const r = await call('search_memory', { query: 'anything', limit });
      assert.equal(r.isError, false, JSON.stringify(r.body));
      assert.ok(Array.isArray(r.body.results));
    }
  });
  test('retrieve_chunks with an integer docId', async () => {
    const r = await call('retrieve_chunks', { docId: 1 });
    assert.notEqual(r.body.error?.code, 'INVALID_ARGUMENTS');
  });
});

test('tool list advertises the limits', async () => {
  const { TOOLS } = await import('../src/services/mcp.js');
  const search = TOOLS.find(t => t.name === 'search_memory');
  assert.deepEqual({ type: search.inputSchema.properties.limit.type, minimum: search.inputSchema.properties.limit.minimum, maximum: search.inputSchema.properties.limit.maximum }, { type: 'integer', minimum: 1, maximum: 50 });
  for (const t of TOOLS) assert.equal(t.inputSchema.additionalProperties, false, t.name);
});

test('over stdio: a bad call returns a clean error and the server keeps serving', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.resolve('bin/vidilearn.js'), 'mcp-server'],
    env: { ...process.env }, stderr: 'ignore',
  });
  const client = new Client({ name: 'validation-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const bad = await client.callTool({ name: 'search_memory', arguments: { query: 123, limit: 'x' } });
    assert.equal(bad.isError, true);
    assert.equal(JSON.parse(bad.content[0].text).error.code, 'INVALID_ARGUMENTS');
    const list = await client.callTool({ name: 'list_documents', arguments: {} });
    assert.ok(!list.isError, 'server still answers after a bad call');
  } finally {
    await client.close();
  }
});
