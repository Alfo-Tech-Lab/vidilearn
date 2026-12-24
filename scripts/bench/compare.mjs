#!/usr/bin/env node
// Paired comparison of two scifact.mjs result files on the same queries.
//   node scripts/bench/compare.mjs <baseline.json> <candidate.json> [--out <file.json>]
// For each metric: mean of (candidate - baseline) per query, a 95% t-interval, a 95% paired
// bootstrap interval (10,000 resamples, fixed seed, so the output is reproducible) and a two-sided
// paired sign-flip randomization p-value (10,000 permutations).
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Small deterministic PRNG (mulberry32).
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Two-sided 97.5% quantile of Student's t (df >= 30 is close to normal; table for small df).
function t975(df) {
  const table = { 1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 10: 2.228, 20: 2.086, 30: 2.042, 60: 2.0, 120: 1.98 };
  const keys = Object.keys(table).map(Number).sort((a, b) => a - b);
  for (const k of keys) if (df <= k) return table[k];
  return 1.96;
}

export function paired(diffs, { seed = 42, iterations = 10000 } = {}) {
  const n = diffs.length;
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1));
  const half = t975(n - 1) * sd / Math.sqrt(n);
  const r = rng(seed);
  const boots = [];
  for (let i = 0; i < iterations; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += diffs[Math.floor(r() * n)];
    boots.push(s / n);
  }
  boots.sort((a, b) => a - b);
  let extreme = 0;
  for (let i = 0; i < iterations; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += r() < 0.5 ? -diffs[j] : diffs[j];
    if (Math.abs(s / n) >= Math.abs(mean) - 1e-12) extreme++;
  }
  const f = (x) => Number(x.toFixed(4));
  return {
    n, mean_diff: f(mean),
    ci95_t: [f(mean - half), f(mean + half)],
    ci95_bootstrap: [f(boots[Math.floor(0.025 * iterations)]), f(boots[Math.ceil(0.975 * iterations) - 1])],
    p_randomization: Number(((extreme + 1) / (iterations + 1)).toFixed(4)),
    queries_better: diffs.filter((d) => d > 1e-12).length,
    queries_worse: diffs.filter((d) => d < -1e-12).length,
    queries_equal: diffs.filter((d) => Math.abs(d) <= 1e-12).length,
  };
}

function main() {
  const [a, b] = process.argv.slice(2).filter((x, i, all) => !x.startsWith('--') && all[i - 1] !== '--out');
  const outIdx = process.argv.indexOf('--out');
  if (!a || !b) { console.error('usage: compare.mjs <baseline.json> <candidate.json> [--out <file.json>]'); process.exit(2); }
  const A = JSON.parse(fs.readFileSync(a, 'utf8'));
  const B = JSON.parse(fs.readFileSync(b, 'utf8'));
  const qids = Object.keys(A.per_query).filter((q) => q in B.per_query);
  if (qids.length !== Object.keys(A.per_query).length || qids.length !== Object.keys(B.per_query).length) throw new Error('the two runs do not cover the same queries');
  const out = { baseline: { file: path.basename(a), label: A.label, commit: A.code?.commit, valid: A.valid }, candidate: { file: path.basename(b), label: B.label, commit: B.code?.commit, valid: B.valid }, metrics: {} };
  for (const m of ['ndcg10', 'recall10', 'recall100', 'mrr10']) {
    out.metrics[m] = { baseline: Number((qids.reduce((s, q) => s + A.per_query[q][m], 0) / qids.length).toFixed(4)), candidate: Number((qids.reduce((s, q) => s + B.per_query[q][m], 0) / qids.length).toFixed(4)), ...paired(qids.map((q) => B.per_query[q][m] - A.per_query[q][m])) };
  }
  if (outIdx > 0) fs.writeFileSync(process.argv[outIdx + 1], JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
