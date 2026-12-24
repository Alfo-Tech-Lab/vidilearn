// Phase 2 bugs, tested only through APIs that already existed before Phase 2 (search(),
// rerank(), handleToolCall), so the same file runs against the old code and fails there for
// the bug itself, not for a missing function. No model download: the cross-encoder and the
// query embedder are stubbed.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-p2reg-'));
process.env.VIDILEARN_HOME = HOME;
process.env.VIDILEARN_TELEMETRY = '0';
delete process.env.VIDILEARN_RERANK_POOL;
delete process.env.VIDILEARN_MCP_WRITE;

const { dbService } = await import('../src/services/db.js');
const { rerankerService } = await import('../src/services/reranker.js');
const { searchCache } = await import('../src/services/cache.js');
const { embeddingService } = await import('../src/services/embedding.js');
const { handleToolCall } = await import('../src/services/mcp.js');

const vec = (seed) => { const v = new Float32Array(384); for (let i = 0; i < 384; i++) v[i] = Math.sin(seed * 31 + i); return v; };
const byNumber = async (q, passages) => passages.map((p) => -Number((p.match(/number (\d+)/) || [0, 0])[1]));

before(() => {
  for (let d = 1; d <= 12; d++) {
    const id = dbService.insertDocument(`Doc ${d}`, `https://example.com/doc${d}`, d <= 6 ? 'article' : 'md', {});
    for (let c = 0; c < 4; c++) dbService.insertChunk(id, `doc ${d} chunk ${c}: reciprocal rank fusion text number ${d * 10 + c}`, vec(d * 10 + c), c, {});
  }
  embeddingService.embed = async (text) => [{ text, embedding: vec(text.length) }];
});
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

let pools = [];
let scoreImpl = byNumber;
beforeEach(() => {
  pools = [];
  searchCache.clear();
  delete process.env.VIDILEARN_RERANK;
  rerankerService.model = {};
  rerankerService.init = async () => {};
  rerankerService.score = async (q, passages) => { pools.push(passages.length); return scoreImpl(q, passages); };
  rerankerService.breaker.state = 'CLOSED';
  rerankerService.breaker.failureCount = 0;
  rerankerService.inFlight = 0;
  scoreImpl = byNumber;
});

describe('Phase 2 regressions (old APIs)', () => {
  test('a slow but successful rerank does not open the circuit breaker', async () => {
    const saved = { ...rerankerService.breaker };
    rerankerService.breaker.slowThresholdMs = 1;
    rerankerService.breaker.perPairMs = 0;
    scoreImpl = async (q, passages) => { await new Promise((r) => setTimeout(r, 15)); return passages.map(() => 0); };
    try {
      for (let i = 0; i < 5; i++) await rerankerService.rerank('q', [{ text: 'a', score: 1 }, { text: 'b', score: 0.5 }], 2);
      assert.equal(rerankerService.breaker.state, 'CLOSED');
      assert.equal(pools.length, 5, 'every call reached the model');
    } finally { Object.assign(rerankerService.breaker, saved); }
  });

  test('the rerank pool is the same for limit 1, 5, 10 and 40', async () => {
    for (const limit of [1, 5, 10, 40]) await dbService.search('fusion', vec(5), limit);
    assert.equal(new Set(pools).size, 1, `pool sizes by limit: ${pools}`);
  });

  test('the candidate depth sent to FTS and sqlite-vec is the same for limit 5, 10 and 100', async () => {
    const realPrepare = dbService.db.prepare.bind(dbService.db);
    const seen = {};
    let current = [];
    dbService.db.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (/chunks_fts MATCH|v\.embedding MATCH/.test(sql)) {
        const all = stmt.all.bind(stmt);
        stmt.all = (...a) => { current.push(a[0] !== null && typeof a[0] === 'object' && !Buffer.isBuffer(a[0]) ? a[0].k : a[1]); return all(...a); };
      }
      return stmt;
    };
    try {
      for (const limit of [5, 10, 100]) { current = []; await dbService.search(`fusion depth ${limit}`, vec(3), limit); seen[limit] = current; }
    } finally { dbService.db.prepare = realPrepare; }
    assert.deepEqual(seen[5], seen[100], JSON.stringify(seen));
    assert.deepEqual(seen[10], seen[100], JSON.stringify(seen));
  });

  test('a large limit keeps the vector results (sqlite-vec allows k up to 4096)', async () => {
    process.env.VIDILEARN_GROUP_BY_DOCUMENT = '0'; // count chunks, not documents
    try {
      const results = await dbService.search('qqqqzzzz', vec(7), 1500);
      assert.equal(results.length, 48);
    } finally { delete process.env.VIDILEARN_GROUP_BY_DOCUMENT; }
  });

  test('when reranking is skipped, search() says so and why', async () => {
    scoreImpl = async () => { throw new Error('onnx failed'); };
    const reasons = [];
    for (let i = 0; i < 4; i++) {
      const r = await dbService.search(`fusion ${i}`, vec(2), 3);
      reasons.push(r.rerank ? `${r.rerank.reranked}:${r.rerank.reason}` : 'no status');
    }
    assert.deepEqual(reasons, ['false:error', 'false:error', 'false:error', 'false:circuit_open']);
  });

  test('MCP search_memory returns citable fields and the rerank status', async () => {
    const res = await handleToolCall('search_memory', { query: 'reciprocal rank fusion', limit: 2 });
    const body = JSON.parse(res.content[0].text);
    const top = body.results[0];
    for (const key of ['chunkId', 'documentId', 'title', 'url', 'sourceType', 'score', 'text']) assert.ok(top[key] !== undefined, `missing ${key}`);
    assert.equal(typeof body.reranked, 'boolean');
  });

  test('MCP search_memory filters by documentId and then returns several chunks of it', async () => {
    const res = await handleToolCall('search_memory', { query: 'reciprocal rank fusion', documentId: 3, limit: 10 });
    assert.ok(!res.isError, res.content[0].text);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.results.length, 4);
    assert.ok(body.results.every((r) => r.documentId === 3));
  });

  test('MCP search_memory filters by sourceType and pages with offset', async () => {
    const p1 = JSON.parse((await handleToolCall('search_memory', { query: 'reciprocal rank fusion', sourceType: 'md', limit: 3, groupByDocument: true })).content[0].text);
    const p2 = JSON.parse((await handleToolCall('search_memory', { query: 'reciprocal rank fusion', sourceType: 'md', limit: 3, offset: 3, groupByDocument: true })).content[0].text);
    const ids = [...p1.results, ...p2.results].map((r) => r.documentId);
    assert.equal(ids.length, 6);
    assert.equal(new Set(ids).size, 6, 'grouped pages do not overlap');
    assert.ok([...p1.results, ...p2.results].every((r) => r.sourceType === 'md'));
  });

  test('MCP retrieve_chunks and trace_chunk never return embedding bytes', async () => {
    const chunks = await handleToolCall('retrieve_chunks', { docId: 1 });
    assert.ok(!chunks.content[0].text.includes('"embedding"'), chunks.content[0].text.slice(0, 200));
    const traced = await handleToolCall('trace_chunk', { chunkId: '1' });
    assert.ok(!traced.content[0].text.includes('"embedding"'), traced.content[0].text.slice(0, 200));
  });

  test('MCP list_documents is paged', async () => {
    const res = await handleToolCall('list_documents', { limit: 5 });
    assert.ok(!res.isError, res.content[0].text);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.documents.length, 5);
    assert.equal(body.total, 12);
    assert.equal(body.nextOffset, 5);
  });

  test('MCP write tools are off unless VIDILEARN_MCP_WRITE=1', async () => {
    const res = await handleToolCall('ingest_text', { title: 't', text: 'x' });
    assert.equal(res.isError, true);
    assert.equal(JSON.parse(res.content[0].text).error.code, 'WRITE_TOOLS_DISABLED');
  });
});
