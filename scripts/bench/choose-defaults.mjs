#!/usr/bin/env node
// Chooses the rerank pool size, the grouping default and the slow-rerank threshold from the
// SciFact TRAIN runs written by scripts/bench/scifact.mjs (never from the test split).
//
// Input: one ungrouped run per pool at --limit 100 --group 0, named scifact_train_pool<P>_group0_limit100.json
// (pool 0 = reranker off). Up to limit 100 the candidate depth does not depend on the limit or on
// grouping (db.js CANDIDATE_DEPTH_FLOOR), and grouping only drops repeated documents from the same
// ranked list. So, exactly:
//   ungrouped at limit L = the first L chunks of the run, collapsed to documents;
//   grouped at limit L   = the first L distinct documents of the run (L = 5, 10; grouped@100 would
//                          need more than 100 chunks and is not derived).
// Latency is the measured search time of the limit-100 run; a smaller limit does the same work.
//
// Rules, written before the runs were scored:
// - Pool: the smallest pool whose nDCG@10 at limit 10 (grouping as chosen below) is within
//   0.005 of the best pool's.
// - Grouping: on by default if grouped nDCG@10 at limit 10 is higher than ungrouped at the
//   chosen pool. (A grouped page keeps the ungrouped order and drops repeated documents, so at
//   the same limit it shows at least as many distinct documents.)
// - Slow threshold: the chosen pool's p99 rerank time on train, rounded up to the next 500 ms.
//   A slow rerank is only logged and counted; it never turns reranking off.
//
// Usage: node scripts/bench/choose-defaults.mjs --dir docs/benchmarks/raw/train --qrels <scifact>/qrels/train.tsv --out <file.json>
import fs from 'node:fs';
import path from 'node:path';
import { score } from './scifact.mjs';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? def : process.argv[i + 1];
}
const DIR = arg('dir', 'docs/benchmarks/raw/train');
const QRELS = arg('qrels');
const OUT = arg('out');
if (!QRELS || !OUT) { console.error('usage: choose-defaults.mjs --dir <dir> --qrels <train.tsv> --out <file.json>'); process.exit(2); }

const qrels = {};
for (const line of fs.readFileSync(QRELS, 'utf8').trim().split('\n').slice(1)) {
  const [q, d, s] = line.split('\t');
  if (Number(s) > 0) (qrels[q] ??= {})[d] = Number(s);
}

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Number(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(1)) : null; };
const dedupe = (ids) => { const seen = new Set(); return ids.filter((d) => !seen.has(d) && seen.add(d)); };

const rows = [];
for (const f of fs.readdirSync(DIR).filter((n) => /^scifact_train_pool\d+_group0_limit100\.json$/.test(n)).sort((a, b) => Number(a.match(/pool(\d+)/)[1]) - Number(b.match(/pool(\d+)/)[1]))) {
  const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  const pool = f.match(/pool(\d+)/)[1];
  if (j.config?.group?.used?.some((g) => g !== false)) throw new Error(`${f} was not run ungrouped`);
  const timings = Object.values(j.per_query_timings_ms);
  const rerankMs = timings.map((t) => t.rerank_ms).filter((x) => typeof x === 'number');
  for (const [group, L] of [[false, 5], [false, 10], [false, 100], [true, 5], [true, 10]]) {
    const run = {};
    for (const [q, chunks] of Object.entries(j.run_chunks)) run[q] = group ? dedupe(chunks).slice(0, L) : dedupe(chunks.slice(0, L));
    const m = score(run, qrels);
    const docsPerPage = Object.values(run).reduce((s, r) => s + r.length, 0) / Object.keys(run).length;
    rows.push({
      file: f, pool: Number(pool), group, limit: L, valid: j.valid,
      ndcg_at_10: m.ndcg_at_10, recall_at_10: m.recall_at_10, recall_at_100: L === 100 ? m.recall_at_100 : null, mrr_at_10: m.mrr_at_10,
      distinct_docs_per_page: Number(docsPerPage.toFixed(2)),
      search_ms_p50: j.latency_ms.search.p50, search_ms_p95: j.latency_ms.search.p95,
      rerank_ms_p50: pct(rerankMs, 50), rerank_ms_p95: pct(rerankMs, 95), rerank_ms_p99: pct(rerankMs, 99),
      rerank_status: j.rerank_status,
    });
  }
}
if (!rows.length) { console.error(`no train runs in ${DIR}`); process.exit(1); }
const invalid = [...new Set(rows.filter((r) => !r.valid).map((r) => r.file))];

const at10 = (pool, group) => rows.find((r) => r.pool === pool && r.group === group && r.limit === 10);
const pools = [...new Set(rows.filter((r) => r.pool > 0 && r.valid).map((r) => r.pool))].sort((a, b) => a - b);

// Pool first under each grouping, then grouping at that pool, then confirm the pool under the chosen grouping.
const choosePool = (group) => {
  const best = Math.max(...pools.map((p) => at10(p, group)?.ndcg_at_10 ?? -1));
  return pools.find((p) => (at10(p, group)?.ndcg_at_10 ?? -1) >= best - 0.005);
};
let group = true;
let pool = choosePool(group);
const groupedWins = at10(pool, true).ndcg_at_10 > at10(pool, false).ndcg_at_10;
if (!groupedWins) { group = false; pool = choosePool(false); }
const chosen = at10(pool, group);
const slowMs = Math.ceil(chosen.rerank_ms_p99 / 500) * 500;

const out = {
  generated: new Date().toISOString(),
  split: 'train',
  qrels: path.basename(QRELS),
  queries_scored: Object.keys(qrels).length,
  invalid_runs: invalid,
  rules: {
    pool: 'smallest pool with nDCG@10 (limit 10) within 0.005 of the best pool',
    grouping: 'on if grouped nDCG@10 (limit 10) > ungrouped at the chosen pool',
    slow_ms: 'p99 rerank time of the chosen pool on train, rounded up to the next 500 ms',
  },
  chosen: {
    rerank_pool: pool,
    group_by_document: group,
    rerank_slow_ms: slowMs,
    evidence: {
      grouped_vs_ungrouped_ndcg10_at_limit10: { grouped: at10(pool, true).ndcg_at_10, ungrouped: at10(pool, false).ndcg_at_10 },
      pool_ndcg10_at_limit10: Object.fromEntries(pools.map((p) => [p, at10(p, group).ndcg_at_10])),
      chosen_pool_rerank_ms: { p50: chosen.rerank_ms_p50, p95: chosen.rerank_ms_p95, p99: chosen.rerank_ms_p99 },
    },
  },
  rows,
};
fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));

const pad = (s, n) => String(s ?? '-').padEnd(n);
console.log(`${pad('pool', 6)}${pad('group', 7)}${pad('limit', 7)}${pad('nDCG@10', 9)}${pad('R@10', 8)}${pad('R@100', 8)}${pad('MRR@10', 8)}${pad('docs', 7)}${pad('p50 ms', 8)}${pad('p95 ms', 8)}valid`);
for (const r of rows) console.log(`${pad(r.pool || 'off', 6)}${pad(r.group ? 'yes' : 'no', 7)}${pad(r.limit, 7)}${pad(r.ndcg_at_10, 9)}${pad(r.recall_at_10, 8)}${pad(r.recall_at_100, 8)}${pad(r.mrr_at_10, 8)}${pad(r.distinct_docs_per_page, 7)}${pad(r.search_ms_p50, 8)}${pad(r.search_ms_p95, 8)}${r.valid}`);
console.log(`\nchosen: pool=${pool} group_by_document=${group} slow_ms=${slowMs}${invalid.length ? `  (invalid runs: ${invalid.join(', ')})` : ''}`);
