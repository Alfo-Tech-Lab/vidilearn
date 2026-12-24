#!/usr/bin/env node
// BEIR SciFact retrieval benchmark for vidilearn. Every number in docs/BENCHMARKS.md comes from a
// JSON file this script writes.
//
//   node scripts/bench/scifact.mjs --data <scifact dir> --work <dir> --out <file.json>
//        [--ingest] [--rerank 1|0] [--code <repo or worktree to test>] [--label <name>]
//
// --data  BEIR scifact folder (corpus.jsonl, queries.jsonl, qrels/test.tsv); get it with
//         scripts/bench/get-scifact.sh
// --work  folder for the benchmark database (<work>/home); reused between runs
// --ingest  (re)build the database from the corpus first, through ingestionService.storeDocument
// --code  vidilearn source to load (default: this repo); lets two versions be scored on copies of
//         the same database
//
// Scoring follows BEIR / pytrec_eval: nDCG@10 with gain 2^rel - 1 and a log2(rank + 1) discount,
// Recall@k = relevant documents in the top k / all relevant documents, MRR@10. Chunk results are
// collapsed to documents in rank order. Run it alone: other CPU load changes the latency numbers
// and can trip the reranker's circuit breaker (the run is then marked invalid).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const readJsonl = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const pct = (p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  const r = (x) => Number(x.toFixed(2));
  return { n: s.length, min: r(s[0]), p50: r(pct(50)), p95: r(pct(95)), p99: r(pct(99)), max: r(s[s.length - 1]), mean: r(s.reduce((a, b) => a + b, 0) / s.length) };
}
function git(CODE, ...a) {
  try { return execFileSync('git', ['-C', CODE, ...a], { encoding: 'utf8' }).trim(); } catch { return null; }
}

// --- metrics (same formulas as BEIR / pytrec_eval) ---
function ndcgAt(ranked, qrel, k) {
  let dcg = 0;
  ranked.slice(0, k).forEach((d, i) => { const rel = qrel[d] || 0; if (rel > 0) dcg += (2 ** rel - 1) / Math.log2(i + 2); });
  const ideal = Object.values(qrel).sort((a, b) => b - a).slice(0, k);
  const idcg = ideal.reduce((s, rel, i) => s + (2 ** rel - 1) / Math.log2(i + 2), 0);
  return idcg > 0 ? dcg / idcg : 0;
}
const recallAt = (ranked, qrel, k) => ranked.slice(0, k).filter((d) => (qrel[d] || 0) > 0).length / Object.keys(qrel).length;
function mrrAt(ranked, qrel, k) {
  const i = ranked.slice(0, k).findIndex((d) => (qrel[d] || 0) > 0);
  return i >= 0 ? 1 / (i + 1) : 0;
}
export function score(run, qrels) {
  const per = {};
  for (const [qid, qrel] of Object.entries(qrels)) {
    const r = run[qid] || [];
    per[qid] = { ndcg10: ndcgAt(r, qrel, 10), recall10: recallAt(r, qrel, 10), recall100: recallAt(r, qrel, 100), mrr10: mrrAt(r, qrel, 10) };
  }
  const ids = Object.keys(per);
  const mean = (k) => Number((ids.reduce((s, q) => s + per[q][k], 0) / ids.length).toFixed(4));
  return { num_queries: ids.length, ndcg_at_10: mean('ndcg10'), recall_at_10: mean('recall10'), recall_at_100: mean('recall100'), mrr_at_10: mean('mrr10'), per_query: per };
}

async function main() {
  const DATA = arg('data');
  const WORK = arg('work');
  const OUT = arg('out');
  if (!DATA || !WORK || !OUT) {
    console.error('usage: scifact.mjs --data <dir> --work <dir> --out <file.json> [--ingest] [--rerank 1|0] [--limit 100] [--group 1|0] [--split test|train] [--code <dir>] [--label <name>]');
    process.exit(2);
  }
  const CODE = path.resolve(arg('code', path.join(import.meta.dirname, '..', '..')));
  const RERANK = String(arg('rerank', '1'));
  const LABEL = arg('label', RERANK === '1' ? 'default' : 'no_rerank');
  const INGEST = arg('ingest', false) === true;
  // limit is passed to dbService.search. It also sets the reranker pool (min(fused, max(limit, 10), 20)
  // in db.js), so quality and latency must always be reported for the same limit.
  const LIMIT = Number(arg('limit', '100'));
  if (!Number.isInteger(LIMIT) || LIMIT < 1) throw new Error('--limit must be a positive integer');
  // --split train is for choosing settings; test is scored once, with the chosen defaults.
  const SPLIT = String(arg('split', 'test'));
  if (!['test', 'train'].includes(SPLIT)) throw new Error('--split must be test or train');
  // --group: unset uses the default of `vidilearn search` and MCP search_memory; 1/0 forces it.
  const GROUP = arg('group', null);

  process.env.VIDILEARN_HOME = path.resolve(WORK, 'home');
  process.env.VIDILEARN_RERANK = RERANK;
  process.env.VIDILEARN_TELEMETRY = '0';
  process.env.HF_HUB_OFFLINE = process.env.HF_HUB_OFFLINE ?? '1';
  fs.mkdirSync(process.env.VIDILEARN_HOME, { recursive: true });

  const files = { corpus: path.join(DATA, 'corpus.jsonl'), queries: path.join(DATA, 'queries.jsonl'), qrels: path.join(DATA, 'qrels', `${SPLIT}.tsv`) };
  const load = (rel) => import(pathToFileURL(path.join(CODE, rel)).href);
  const { dbService, searchGroupingDefault } = await load('src/services/db.js');
  const { embeddingService } = await load('src/services/embedding.js');
  const { ingestionService } = await load('src/services/ingestion.js');
  const { searchCache } = await load('src/services/cache.js');
  const { rerankerService } = await load('src/services/reranker.js');

  const qrels = {};
  for (const line of fs.readFileSync(files.qrels, 'utf8').trim().split('\n').slice(1)) {
    const [qid, docid, rel] = line.split('\t');
    if (Number(rel) > 0) (qrels[qid] ??= {})[docid] = Number(rel);
  }

  // --- ingest ---
  let ingest = null;
  if (INGEST) {
    const docs = readJsonl(files.corpus);
    const quiet = console.log; console.log = () => {};
    const t0 = performance.now();
    let chunks = 0;
    for (let i = 0; i < docs.length; i++) {
      const d = docs[i];
      const text = [d.title || '', d.text || ''].filter(Boolean).join('\n').trim();
      const r = await ingestionService.storeDocument((d.title || String(d._id)).trim(), `beir:${d._id}`, 'beir', { corpus_id: String(d._id) }, text);
      chunks += r.chunksCount || 0;
      if ((i + 1) % 500 === 0) process.stderr.write(`[ingest] ${i + 1}/${docs.length} docs, ${((performance.now() - t0) / 1000).toFixed(0)} s\n`);
    }
    const sec = (performance.now() - t0) / 1000;
    console.log = quiet;
    dbService.db.pragma('wal_checkpoint(TRUNCATE)');
    ingest = { docs: docs.length, chunks, wall_sec: Number(sec.toFixed(1)), docs_per_sec: Number((docs.length / sec).toFixed(2)), chunks_per_sec: Number((chunks / sec).toFixed(2)), peak_rss_mb: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)) };
    process.stderr.write(`[ingest] done: ${JSON.stringify(ingest)}\n`);
  }
  const dbDocs = dbService.db.prepare('SELECT count(*) AS n FROM documents').get().n;
  const dbChunks = dbService.db.prepare('SELECT count(*) AS n FROM chunks').get().n;
  if (dbDocs === 0) throw new Error('database is empty: run with --ingest first');

  // --- evaluate ---
  const queries = readJsonl(files.queries).filter((q) => qrels[String(q._id)]);
  await embeddingService.embed('warm up', null, { chunk: false });
  if (RERANK === '1') await rerankerService.init();
  const statsBefore = { ...(rerankerService.stats || {}) };
  const run = {}; const embMs = []; const searchMs = []; const e2eMs = []; const timings = {}; const runChunks = {}; const rerankStatus = {}; const poolsSeen = new Set(); const groupsSeen = new Set();
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i];
    searchCache.clear();
    const t0 = performance.now();
    const emb = await embeddingService.embed(q.text, null, { chunk: false });
    const t1 = performance.now();
    // No --group: use the default of the user-facing searches (CLI search, MCP search_memory).
    const searchOpts = { groupByDocument: GROUP === null ? (searchGroupingDefault ? searchGroupingDefault() : false) : GROUP === '1' };
    let hits; let rr = null;
    if (typeof dbService.searchDetailed === 'function') {
      const out = await dbService.searchDetailed(q.text, emb[0].embedding, LIMIT, searchOpts);
      hits = out.results; rr = out.rerank; groupsSeen.add(out.groupByDocument);
    } else {
      hits = await dbService.search(q.text, emb[0].embedding, LIMIT); // code before searchDetailed
    }
    const t2 = performance.now();
    if (rr) poolsSeen.add(rr.pool);
    if (rr) { rerankStatus[rr.reranked ? 'reranked' : `not_reranked:${rr.reason}`] = (rerankStatus[rr.reranked ? 'reranked' : `not_reranked:${rr.reason}`] || 0) + 1; }
    runChunks[String(q._id)] = hits.map((h) => String(h.url).replace(/^beir:/, ''));
    embMs.push(t1 - t0); searchMs.push(t2 - t1); e2eMs.push(t2 - t0);
    timings[String(q._id)] = { embed_ms: Number((t1 - t0).toFixed(2)), search_ms: Number((t2 - t1).toFixed(2)), end_to_end_ms: Number((t2 - t0).toFixed(2)), hits: hits.length, rerank_ms: rr?.ms ?? null, reranked: rr ? rr.reranked : null };
    const seen = new Set(); const ranked = [];
    for (const h of hits) { const id = String(h.url).replace(/^beir:/, ''); if (!seen.has(id)) { seen.add(id); ranked.push(id); } }
    run[String(q._id)] = ranked;
    if ((i + 1) % 50 === 0) process.stderr.write(`[eval ${LABEL}] ${i + 1}/${queries.length}\n`);
  }
  const rs = rerankerService.stats || {};
  const reranker = {
    enabled: RERANK === '1',
    loaded: Boolean(rerankerService.model),
    reranked: (rs.reranked ?? 0) - (statsBefore.reranked ?? 0),
    shed: (rs.shed ?? 0) - (statsBefore.shed ?? 0),
    breaker_bypass: (rs.breakerBypass ?? 0) - (statsBefore.breakerBypass ?? 0),
    breaker_final_state: rerankerService.breaker?.state ?? null,
  };
  // A default-config run is valid only if every query was reranked.
  const valid = RERANK !== '1' || (reranker.loaded && reranker.reranked === queries.length && reranker.shed === 0 && reranker.breaker_bypass === 0 && !Object.keys(rerankStatus).some((k) => k.startsWith('not_reranked')));
  const metrics = score(run, qrels);

  const cpus = os.cpus();
  const groupUsed = [...groupsSeen];
  const out = {
    label: LABEL,
    valid,
    date: new Date().toISOString(),
    code: { path: CODE === path.resolve(import.meta.dirname, '..', '..') ? '<repo>' : '<other>', commit: git(CODE, 'rev-parse', 'HEAD'), dirty: Boolean(git(CODE, 'status', '--porcelain', '--untracked-files=no')) },
    config: { split: SPLIT, limit: LIMIT, group: { flag: GROUP, env: process.env.VIDILEARN_GROUP_BY_DOCUMENT ?? null, used: groupUsed }, rerank_pool: { env: process.env.VIDILEARN_RERANK_POOL ?? null, used: [...poolsSeen] }, VIDILEARN_RERANK: RERANK, rerank_model: process.env.VIDILEARN_RERANK_MODEL || 'default', rerank_dtype: process.env.VIDILEARN_RERANK_DTYPE || 'default', rerank_slow_ms: { env: process.env.VIDILEARN_RERANK_SLOW_MS ?? null, used: rerankerService.breaker?.slowThresholdMs ?? null } },
    machine: { cpu: cpus[0]?.model, logical_cores: cpus.length, ram_gb: Number((os.totalmem() / 2 ** 30).toFixed(1)), node: process.version, platform: `${os.platform()} ${os.release()}`, loadavg_at_end: os.loadavg().map((x) => Number(x.toFixed(2))) },
    dataset: { name: `BEIR SciFact (${SPLIT} split)`, docs: dbDocs, chunks: dbChunks, queries: queries.length, sha256: { corpus: sha256(files.corpus), queries: sha256(files.queries), qrels: sha256(files.qrels) } },
    ingest,
    metrics: { num_queries: metrics.num_queries, ndcg_at_10: metrics.ndcg_at_10, recall_at_10: metrics.recall_at_10, recall_at_100: metrics.recall_at_100, mrr_at_10: metrics.mrr_at_10 },
    latency_ms: { query_embed: stats(embMs), search: stats(searchMs), end_to_end: stats(e2eMs) },
    reranker,
    rerank_status: rerankStatus,
    per_query: metrics.per_query,
    per_query_timings_ms: timings,
    run,
    run_chunks: runChunks,
  };
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ label: out.label, limit: LIMIT, valid, metrics: out.metrics, latency_p50_ms: out.latency_ms.end_to_end.p50, reranker, ingest }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
