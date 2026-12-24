// Phase 2 search behaviour, on a small database with fake vectors and a stubbed cross-encoder
// (no model download needed):
// - the rerank pool does not depend on `limit`;
// - optional grouping returns one result per document;
// - a slow but successful rerank is not a failure;
// - whenever reranking is skipped the caller gets reranked:false and the reason.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-search-'));
process.env.VIDILEARN_HOME = HOME;
process.env.VIDILEARN_TELEMETRY = '0';
delete process.env.VIDILEARN_RERANK_POOL;
delete process.env.VIDILEARN_GROUP_BY_DOCUMENT;

const { dbService } = await import('../src/services/db.js');
const { rerankerService } = await import('../src/services/reranker.js');
const { searchCache } = await import('../src/services/cache.js');

const vec = (seed) => { const v = new Float32Array(384); for (let i = 0; i < 384; i++) v[i] = Math.sin(seed * 31 + i); return v; };

// 12 documents x 4 chunks, every chunk mentions "fusion" so keyword search returns all 48.
before(() => {
  for (let d = 1; d <= 12; d++) {
    const type = d <= 6 ? 'article' : 'md';
    const id = dbService.insertDocument(`Doc ${d}`, `https://example.com/doc${d}`, type, {});
    for (let c = 0; c < 4; c++) dbService.insertChunk(id, `doc ${d} chunk ${c}: reciprocal rank fusion text number ${d * 10 + c}`, vec(d * 10 + c), c, {});
  }
});
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

// Stub the model: score = higher for lower document numbers, so order is deterministic.
let seenPools = [];
let scoreImpl = async (q, passages) => passages.map((p) => -Number(p.match(/number (\d+)/)[1]));
beforeEach(() => {
  seenPools = [];
  searchCache.clear();
  delete process.env.VIDILEARN_RERANK;
  rerankerService.model = {};
  rerankerService.init = async () => {};
  rerankerService.score = async (q, passages) => { seenPools.push(passages.length); return scoreImpl(q, passages); };
  rerankerService.breaker.state = 'CLOSED';
  rerankerService.breaker.failureCount = 0;
  rerankerService.inFlight = 0;
});

describe('rerank pool', () => {
  test('the same number of candidates is reranked for limit 1, 5, 10 and 40', async () => {
    for (const limit of [1, 5, 10, 40]) await dbService.searchDetailed('fusion', null, limit, { groupByDocument: false });
    assert.equal(new Set(seenPools).size, 1, `pool sizes: ${seenPools}`);
    assert.equal(seenPools[0], 20);
  });
  test('VIDILEARN_RERANK_POOL sets it', async () => {
    process.env.VIDILEARN_RERANK_POOL = '8';
    try { await dbService.searchDetailed('fusion', null, 3, { groupByDocument: false }); } finally { delete process.env.VIDILEARN_RERANK_POOL; }
    assert.deepEqual(seenPools, [8]);
  });
});

describe('limit only truncates', () => {
  test('the top 10 at limit 10 are the top 10 at limit 40 (same candidates, same order)', async () => {
    for (const groupByDocument of [false, true]) {
      const ten = (await dbService.searchDetailed('fusion text', vec(55), 10, { groupByDocument })).results.map((r) => r.id);
      searchCache.clear();
      const forty = (await dbService.searchDetailed('fusion text', vec(55), 40, { groupByDocument })).results.map((r) => r.id);
      assert.deepEqual(ten, forty.slice(0, 10), `groupByDocument=${groupByDocument}`);
    }
  });
  test('the candidate depth sent to FTS and sqlite-vec is the same for limit 5, 10 and 100', async () => {
    const realPrepare = dbService.db.prepare.bind(dbService.db);
    const seen = [];
    dbService.db.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (/chunks_fts MATCH|v\.embedding MATCH/.test(sql)) {
        const all = stmt.all.bind(stmt);
        stmt.all = (...a) => { seen.push(typeof a[0] === 'object' && !Buffer.isBuffer(a[0]) ? a[0].k : a[1]); return all(...a); };
      }
      return stmt;
    };
    const ks = {};
    try {
      for (const limit of [5, 10, 100]) {
        seen.length = 0;
        await dbService.searchDetailed(`fusion depth ${limit}`, vec(3), limit, { groupByDocument: true });
        ks[limit] = [...seen];
      }
    } finally { dbService.db.prepare = realPrepare; }
    assert.equal(ks[5].length, 2, JSON.stringify(ks));
    assert.deepEqual(ks[5], ks[100], JSON.stringify(ks));
    assert.deepEqual(ks[10], ks[100], JSON.stringify(ks));
  });
  test('a large limit keeps the vector results (sqlite-vec allows k up to 4096)', async () => {
    // No keyword matches this query, so every result has to come from the vector index.
    const { results } = await dbService.searchDetailed('qqqqzzzz', vec(7), 1500, { groupByDocument: false });
    assert.equal(results.length, 48);
  });
});

describe('grouping by document', () => {
  test('groupByDocument returns one result per document, ungrouped can repeat documents', async () => {
    const grouped = await dbService.searchDetailed('fusion', null, 10, { groupByDocument: true });
    const flat = await dbService.searchDetailed('fusion', null, 10, { groupByDocument: false });
    const ids = grouped.results.map((r) => r.document_id);
    assert.equal(ids.length, 10);
    assert.equal(new Set(ids).size, 10);
    assert.ok(new Set(flat.results.map((r) => r.document_id)).size < 10);
  });
  test('the library search stays ungrouped unless asked (as before Phase 2)', async () => {
    const def = await dbService.searchDetailed('fusion', null, 8);
    assert.ok(new Set(def.results.map((r) => r.document_id)).size < 8);
    assert.equal(def.groupByDocument, false);
  });
  test('searchGroupingDefault: VIDILEARN_GROUP_BY_DOCUMENT overrides, documentId turns it off', async () => {
    const { searchGroupingDefault } = await import('../src/services/db.js');
    const saved = process.env.VIDILEARN_GROUP_BY_DOCUMENT;
    try {
      process.env.VIDILEARN_GROUP_BY_DOCUMENT = '0'; assert.equal(searchGroupingDefault(), false);
      process.env.VIDILEARN_GROUP_BY_DOCUMENT = '1'; assert.equal(searchGroupingDefault(), true);
      assert.equal(searchGroupingDefault({ documentId: 3 }), false);
    } finally { if (saved === undefined) delete process.env.VIDILEARN_GROUP_BY_DOCUMENT; else process.env.VIDILEARN_GROUP_BY_DOCUMENT = saved; }
  });
});

describe('filters and pagination', () => {
  test('sourceType and documentId filters', async () => {
    const md = await dbService.searchDetailed('fusion', null, 20, { sourceType: 'md', groupByDocument: false });
    assert.ok(md.results.length > 0 && md.results.every((r) => r.source_type === 'md'));
    const one = await dbService.searchDetailed('fusion', vec(30), 10, { documentId: 3, groupByDocument: false });
    assert.equal(one.results.length, 4);
    assert.ok(one.results.every((r) => r.document_id === 3));
  });
  test('documentId with default settings returns all of that document\'s matching chunks, not one', async () => {
    const { results } = await dbService.searchDetailed('fusion', vec(30), 10, { documentId: 3 });
    assert.equal(results.length, 4);
  });
  test('an explicit groupByDocument still applies with documentId', async () => {
    const { results } = await dbService.searchDetailed('fusion', vec(30), 10, { documentId: 3, groupByDocument: true });
    assert.equal(results.length, 1);
  });
  test('offset returns the next page without overlap', async () => {
    const p1 = await dbService.searchDetailed('fusion', null, 5, { groupByDocument: true });
    const p2 = await dbService.searchDetailed('fusion', null, 5, { groupByDocument: true, offset: 5 });
    const a = p1.results.map((r) => r.document_id); const b = p2.results.map((r) => r.document_id);
    assert.equal(b.length, 5);
    assert.equal(a.filter((x) => b.includes(x)).length, 0);
  });
  test('results carry no embedding bytes', async () => {
    const { results } = await dbService.searchDetailed('fusion', vec(1), 5);
    assert.ok(results.every((r) => !('embedding' in r)));
  });
});

describe('circuit breaker and rerank status', () => {
  test('a slow but successful rerank is not a failure', async () => {
    const old = rerankerService.breaker.slowThresholdMs;
    rerankerService.breaker.slowThresholdMs = 1;
    scoreImpl = async (q, passages) => { await new Promise((r) => setTimeout(r, 15)); return passages.map(() => 0); };
    try {
      for (let i = 0; i < 5; i++) {
        const r = await rerankerService.rerankDetailed('q', [{ text: 'a', score: 1 }, { text: 'b', score: 0.5 }], 2);
        assert.equal(r.reranked, true);
      }
      assert.equal(rerankerService.breaker.state, 'CLOSED');
      assert.equal(rerankerService.breaker.failureCount, 0);
    } finally {
      rerankerService.breaker.slowThresholdMs = old;
      scoreImpl = async (q, passages) => passages.map((p) => -Number(p.match(/number (\d+)/)[1]));
    }
  });
  test('errors open the breaker, and the caller is told why results were not reranked', async () => {
    scoreImpl = async () => { throw new Error('onnx failed'); };
    try {
      const reasons = [];
      for (let i = 0; i < 4; i++) reasons.push((await dbService.searchDetailed(`fusion ${i}`, null, 3)).rerank.reason);
      assert.deepEqual(reasons, ['error', 'error', 'error', 'circuit_open']);
    } finally { scoreImpl = async (q, passages) => passages.map((p) => -Number(p.match(/number (\d+)/)[1])); }
  });
  test('reranked:true with a pool size on success', async () => {
    const { rerank } = await dbService.searchDetailed('fusion', null, 3);
    assert.equal(rerank.reranked, true);
    assert.equal(rerank.reason, null);
    assert.equal(rerank.pool, 20);
  });
  test('VIDILEARN_RERANK=0 gives reranked:false, reason disabled', async () => {
    process.env.VIDILEARN_RERANK = '0';
    const { rerank } = await dbService.searchDetailed('fusion', null, 3);
    assert.deepEqual([rerank.reranked, rerank.reason], [false, 'disabled']);
  });
  test('a busy reranker gives reason busy, and that fallback is not cached', async () => {
    rerankerService.inFlight = rerankerService.maxConcurrent;
    const busy = await dbService.searchDetailed('fusion busy', null, 3);
    assert.deepEqual([busy.rerank.reranked, busy.rerank.reason], [false, 'busy']);
    rerankerService.inFlight = 0;
    const again = await dbService.searchDetailed('fusion busy', null, 3);
    assert.equal(again.rerank.reranked, true);
  });
  test('search() still returns an array, with the status on .rerank', async () => {
    const r = await dbService.search('fusion', null, 3);
    assert.ok(Array.isArray(r));
    assert.equal(r.rerank.reranked, true);
  });
});
