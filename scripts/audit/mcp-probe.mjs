// Usage: node scripts/audit/mcp-probe.mjs <workdir>  (run scripts/audit/run-cli.sh <workdir> first; it ingests the fixtures)
// Calls every vidilearn MCP tool over stdio with a real SDK client and records the raw result.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
const P = process.argv[2];
const transport = new StdioClientTransport({ command: process.execPath, args: [new URL('../../', import.meta.url).pathname + 'bin/vidilearn.js', 'mcp-server'],
  env: { ...process.env, VIDILEARN_HOME: `${P}/vh`, VIDILEARN_MODEL_CACHE: process.env.VIDILEARN_MODEL_CACHE ?? `${process.env.HOME}/.cache/vidilearn/models`, VIDILEARN_TELEMETRY: '0' }, stderr: 'ignore' });
const client = new Client({ name: 'probe', version: '0' });
await client.connect(transport);
const tools = (await client.listTools()).tools;
const out = { tools: tools.map(t => ({ name: t.name, inputSchema: t.inputSchema, annotations: t.annotations ?? null })), calls: {} };
const docs = await client.callTool({ name: 'list_documents', arguments: {} });
const firstDocId = (() => { try { return JSON.parse(docs.content[0].text)[0]?.id; } catch { return 1; } })();
const args = {
  search_memory: { query: 'reciprocal rank fusion', limit: 3 },
  get_transcript: { url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' },
  summarize_document: { docId: firstDocId },
  list_documents: {},
  retrieve_chunks: { docId: firstDocId },
  trace_chunk: { chunkId: '1' },
  validate_retrieval: { query: 'reciprocal rank fusion' },
  audit_vectors: {},
};
for (const t of tools) {
  const t0 = performance.now();
  try { const r = await client.callTool({ name: t.name, arguments: args[t.name] ?? {} }); out.calls[t.name] = { ms: +(performance.now() - t0).toFixed(1), isError: !!r.isError, text: (r.content?.[0]?.text ?? '').slice(0, 1500) }; }
  catch (e) { out.calls[t.name] = { ms: +(performance.now() - t0).toFixed(1), threw: String(e.message).slice(0, 500) }; }
}
// invalid-argument probes
for (const [n, a] of [['search_memory', { query: 123, limit: 'x' }], ['search_memory', { query: 'x', limit: 100000 }]]) {
  try { const r = await client.callTool({ name: n, arguments: a }); out.calls[`${n}_invalid_${JSON.stringify(a)}`] = { isError: !!r.isError, text: (r.content?.[0]?.text ?? '').slice(0, 400) }; }
  catch (e) { out.calls[`${n}_invalid_${JSON.stringify(a)}`] = { threw: String(e.message).slice(0, 300) }; }
}
fs.writeFileSync(`${P}/mcp_probe.json`, JSON.stringify(out, null, 2));
await client.close(); process.exit(0);
