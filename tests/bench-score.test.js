// The benchmark scorer (scripts/bench/scifact.mjs) against hand-computed BEIR values. It was also
// cross-checked against ir_measures / pytrec_eval on full SciFact runs (identical to 4 decimals).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { score } from '../scripts/bench/scifact.mjs';

test('nDCG@10, Recall@10/100 and MRR@10 match hand-computed values', () => {
  const qrels = { q1: { a: 1, b: 1 }, q2: { c: 2 } };
  const run = { q1: ['x', 'a', 'y', 'b'], q2: ['c'] };
  const m = score(run, qrels);
  // q1: DCG = 1/log2(3) + 1/log2(5); IDCG = 1 + 1/log2(3)
  const q1 = (1 / Math.log2(3) + 1 / Math.log2(5)) / (1 + 1 / Math.log2(3));
  assert.equal(m.num_queries, 2);
  assert.equal(m.ndcg_at_10, Number(((q1 + 1) / 2).toFixed(4)));
  assert.equal(m.recall_at_10, 1);
  assert.equal(m.mrr_at_10, Number(((1 / 2 + 1) / 2).toFixed(4)));
});

test('a query with no results scores 0 and still counts', () => {
  const m = score({}, { q1: { a: 1 } });
  assert.deepEqual([m.num_queries, m.ndcg_at_10, m.recall_at_100, m.mrr_at_10], [1, 0, 0, 0]);
});
