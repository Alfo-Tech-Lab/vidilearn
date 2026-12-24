# Benchmarks

Every number on this page comes from a JSON file in [`docs/benchmarks/raw/`](benchmarks/raw/), written by a script in this repo. Nothing here is a target or an estimate. Anything not listed was **not measured**.

## How to reproduce

```bash
scripts/bench/get-scifact.sh /path/to/data              # BEIR SciFact, SHA-256 checked
node scripts/bench/scifact.mjs --data /path/to/data/scifact --work /path/to/work \
     --out result.json --ingest --rerank 1               # ingest, then score with the reranker
node scripts/bench/scifact.mjs --data /path/to/data/scifact --work /path/to/work \
     --out result_no_rerank.json --rerank 0              # same database, reranker off
# add --limit 10 (or any value; default 100) to set how many results each query asks for
node scripts/bench/compare.mjs baseline.json candidate.json   # paired difference with 95% CIs
```

Run it with nothing else using the CPU. A reranker run is marked `"valid": false` unless every query was reranked (0 shed, 0 circuit-breaker bypasses); otherwise some queries would silently use hybrid-only order.

Scoring follows BEIR / pytrec_eval (nDCG@10 with gain 2^rel − 1, Recall@k, MRR@10). The scorer was cross-checked against `ir_measures` and `pytrec_eval` on full SciFact runs and matched to 4 decimals; `tests/bench-score.test.js` checks it against hand-computed values.

## Machine

Intel Core i5-5300U (2 cores, 4 threads), 7.6 GB RAM, no GPU, Linux 7.3.8, Node.js 26.15.0. Measured 2026-12-24, one run at a time. Chrome stayed open with no page of ours loaded; sampled every 15 s during the runs it used 5 to 7% CPU on average; load average at the end of each run was 2.1 to 2.3 (`machine.loadavg_at_end` in each file).

## Phase 2: settings chosen on train, measured once on test

**Train (809 queries, `qrels/train.tsv`).** One ungrouped run per rerank pool (off, 10, 20, 30, 40) at `limit=100`, `VIDILEARN_RERANK_SLOW_MS=60000` so no query skipped reranking, code at c5d6ebb ([raw](benchmarks/raw/train/)). Results at `limit` 5 and 10, grouped and ungrouped, are derived from those runs: since 9738908 the candidate depth is the same for every `limit` up to 100, so a smaller limit is an exact prefix and a grouped page is the first L distinct documents. `scripts/bench/choose-defaults.mjs` applied rules written before scoring ([choose_defaults.json](benchmarks/raw/train/choose_defaults.json)):

- pool: the smallest pool within 0.005 nDCG@10 (limit 10) of the best gave **30** (0.7266 against 0.7303 for pool 40; pool 20 was 0.7229);
- grouping: grouped 0.7266 > ungrouped 0.7193 at pool 30, so **on** (for CLI search and MCP; the library call stays ungrouped);
- slow threshold: train p99 rerank time at pool 30 was 2,314 ms, rounded up to **2,500 ms**.

| Pool | Group | nDCG@10 (limit 10) | Recall@10 | Search p50 / p95 |
|:---:|:---:|---:|---:|---:|
| off | yes | 0.6977 | 0.8287 | 63 / 91 ms |
| 10 | yes | 0.7149 | 0.8287 | 479 / 759 ms |
| 20 | yes | 0.7229 | 0.8387 | 932 / 1,333 ms |
| 30 | yes | 0.7266 | 0.8490 | 1,406 / 2,025 ms |
| 40 | yes | 0.7303 | 0.8544 | 1,916 / 2,685 ms |
| 30 | no | 0.7193 | 0.8271 | 1,406 / 2,025 ms |

**Test (300 queries), once per `limit`, default settings** (no settings in the environment, clean code at 6694ada):

| `limit` | nDCG@10 | Recall@10 | Recall@100 | MRR@10 | p50 / p95 / p99 | Reranked | Raw |
|:---:|---:|---:|---:|---:|---:|:---:|:---|
| 5 | 0.6883 | 0.7748 | n/a | 0.6708 | 1,384 / 1,981 / 2,311 ms | 300 / 300 | [json](benchmarks/raw/scifact_p2_6694ada_test_default_limit5.json) |
| 10 | 0.7081 | 0.8321 | n/a | 0.6774 | 1,416 / 2,032 / 2,358 ms | 300 / 300 | [json](benchmarks/raw/scifact_p2_6694ada_test_default_limit10.json) |
| 100 | 0.7081 | 0.8321 | 0.9493 | 0.6774 | 1,427 / 2,005 / 2,378 ms | 300 / 300 | [json](benchmarks/raw/scifact_p2_6694ada_test_default_limit100.json) |

Phase 1 code (f65f070) rerun at `limit=10` in the same session as a latency baseline: nDCG@10 0.6876, p50 / p95 435 / 593 ms ([json](benchmarks/raw/scifact_p1_f65f070_test_default_limit10_rerun.json)); its earlier run gave 0.6876 and 418 ms. Paired difference at `limit=10`, Phase 2 minus Phase 1 ([json](benchmarks/raw/compare_p1_f65f070_vs_p2_6694ada_limit10.json)):

| Metric | Phase 1 | Phase 2 | Difference (95% CI) | p (randomization) |
|:---|---:|---:|:---|---:|
| nDCG@10 | 0.6876 | 0.7081 | +0.0205 [+0.0011, +0.0399] | 0.038 |
| Recall@10 | 0.7860 | 0.8321 | +0.0461 [+0.0138, +0.0784] | 0.006 |
| MRR@10 | 0.6660 | 0.6774 | +0.0114 [−0.0071, +0.0299] | 0.23 |

The cost: `limit=10` p50 went from 435 ms to 1,416 ms (3.3×). Pools other than 30 were not run on test. One test query (at `limit=10`) took longer than the 2,500 ms slow threshold; it was logged as slow and still reranked, and the breaker stayed closed. The p99 stayed under 2,500 ms in all three runs.

The Phase 1 section below is kept as it was measured.

## Why `limit` mattered (Phase 1)

`dbService.search(query, embedding, limit)` reranks `min(fused, max(limit, 10), 20)` candidates (`src/services/db.js`), and SciFact documents are split into several chunks, so a larger `limit` gives the reranker more candidates and lets Recall reach further. Quality must therefore be reported with its `limit`, and latency from the same run. Earlier README figures paired `limit=100` quality (nDCG@10 0.714) with `limit=10` latency (440 ms); this page corrects that.

## Retrieval quality and latency: BEIR SciFact (test split)

5,183 documents, 24,404 chunks, 300 queries. Embeddings `Xenova/all-MiniLM-L6-v2`; reranker `Xenova/ms-marco-MiniLM-L-6-v2` (fp32). Latency is per query, end to end (query embedding + search + reranking), warm models, cache cleared before each query; per-query timings are in `per_query_timings_ms`.

| Configuration | `limit` | nDCG@10 | Recall@10 | Recall@100 | MRR@10 | p50 / p95 | Reranked / shed / bypassed | Raw |
|:---|:---:|---:|---:|---:|---:|---:|:---|:---|
| Default (hybrid + reranker) | 10 | 0.6876 | 0.7860 | n/a ¹ | 0.6660 | 429 / 586 ms | 300 / 0 / 0 | [json](benchmarks/raw/scifact_head_default_limit10.json) |
| `VIDILEARN_RERANK=0` | 10 | 0.6732 | 0.7860 | n/a ¹ | 0.6468 | 36 / 51 ms | – | [json](benchmarks/raw/scifact_head_no_rerank_limit10.json) |
| Default, `VIDILEARN_RERANK_SLOW_MS=60000` ² | 100 | **0.7138** | 0.8494 | 0.9353 | 0.6798 | 976 / 1,398 ms | 300 / 0 / 0 | [json](benchmarks/raw/scifact_head_default_limit100.json) |
| `VIDILEARN_RERANK=0` | 100 | 0.6880 | 0.8360 | 0.9353 | 0.6505 | 74 / 97 ms | – | [json](benchmarks/raw/scifact_head_no_rerank_limit100.json) |

¹ With 10 results, Recall@100 equals Recall@10.

² **Breaker finding.** The reranker's circuit breaker counts a rerank slower than `VIDILEARN_RERANK_SLOW_MS` (default 1,200 ms) as a failure and turns reranking off for 30 s after three in a row. At `limit=100`, 27 of 300 queries took over 1.2 s on this CPU. With the default threshold the breaker opened and 194 of 300 queries skipped reranking: nDCG@10 0.6817, an invalid run ([json](benchmarks/raw/scifact_head_default_limit100_INVALID_breaker_open.json)). The valid `limit=100` row was therefore measured with the threshold raised; search code was not changed. At `limit=10` no query took over 1.2 s and the default threshold was used.

For reference, the published BM25 baseline for SciFact is nDCG@10 0.665 (BEIR paper); not re-measured here.

## Ingest

SciFact through `ingestionService.storeDocument` (the path `vidilearn ingest` uses): 5,183 documents, 24,404 chunks in 1,036 s, that is 5.0 documents/s or 23.6 chunks/s; peak RSS 640 MB. Source: `ingest` in [scifact_head_default.json](benchmarks/raw/scifact_head_default.json).

## 3.1.0 (Phase 1) against 3.0.1 code (`5ae8ef1`), `limit=100`

"3.1.0" here is commit 139d74f; the `limit` runs above used b1eeadd plus the uncommitted `--limit` option in the benchmark script, and no search, storage, embedding or reranker file changed between them (`git diff 139d74f b1eeadd` on those files is empty; the later yt-dlp commit does not touch them either). These four runs were made earlier the same day, before `--limit` existed (the script then always used `limit=100`), with the default breaker threshold; none of them hit the breaker (all 300 reranked, 0 bypassed).

Both versions were scored on copies of the same database. That is fair because the code that decides what is stored did not change: `chunkText`, `embedBatch`, `embedChunks`, `storeDocument`, `saveChunksToDb`, `writeDocument`, `insertChunk`, `insertDocument`, `hashText` and `normalizeVector` are byte-identical in both versions, and ingesting the first 50 SciFact documents with each version stored the same 236 chunks with identical text, hashes and vectors ([ingest_sample_base.json](benchmarks/raw/ingest_sample_base.json), [ingest_sample_head.json](benchmarks/raw/ingest_sample_head.json)).

| Configuration | Metric | 5ae8ef1 | 3.1.0 | Paired difference (95% CI) |
|:---|:---|---:|---:|:---|
| Default | nDCG@10 | 0.7138 | 0.7138 | 0 [0, 0]; 300 of 300 queries equal |
| Default | Recall@100 | 0.9353 | 0.9353 | 0 [0, 0] |
| `RERANK=0` | nDCG@10 | 0.6880 | 0.6880 | 0 [0, 0]; 300 of 300 queries equal |
| `RERANK=0` | Recall@100 | 0.9353 | 0.9353 | 0 [0, 0] |

The ranked top-100 lists are identical for all 300 queries in both configurations. Raw: [compare_5ae8ef1_vs_head_default.json](benchmarks/raw/compare_5ae8ef1_vs_head_default.json), [compare_5ae8ef1_vs_head_no_rerank.json](benchmarks/raw/compare_5ae8ef1_vs_head_no_rerank.json); 5ae8ef1 runs: [default](benchmarks/raw/scifact_5ae8ef1_default.json), [no rerank](benchmarks/raw/scifact_5ae8ef1_no_rerank.json) (their `commit` field is empty because that code was a `git archive` of 5ae8ef1, not a checkout).

Latency, end to end p50 / p95: default 910 / 1,341 ms (5ae8ef1) and 938 / 1,359 ms (3.1.0); `RERANK=0` 72 / 94 ms and 76 / 98 ms. The 3.1.0 runs were made before a machine reboot and the 5ae8ef1 runs after it, and per-query latencies were not kept, so whether this 3 to 7% difference is real is **not established**.

## Not measured

- Ollama answer mode (`ask --ollama`, `fuse --ollama`): no Ollama server on this machine.
- Corpora other than SciFact, and throughput under concurrent load, for 3.1.0.
- `VIDILEARN_RERANK_DTYPE=q8` quality and speed.
- `limit=5` (the CLI and MCP default); it reranks the same 10 candidates as `limit=10`.
- Startup time, memory and MCP timings.
- Any GPU.

## Earlier figures

The README published with 3.0.0 paired `limit=100` quality with `limit=10` latency and listed figures from scripts outside this repo (NFCorpus, 1k and 51.8k-document corpora, concurrency, startup, memory, MCP timings, the 2.0.3 comparison). Those are removed from the README; only numbers on this page, each with its raw JSON, are published.
