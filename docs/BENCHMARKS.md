# Benchmarks

Every number on this page comes from a JSON file in [`docs/benchmarks/raw/`](benchmarks/raw/), written by a script in this repo. Nothing here is a target or an estimate. Anything not listed was **not measured**.

## How to reproduce

```bash
scripts/bench/get-scifact.sh /path/to/data              # BEIR SciFact, SHA-256 checked
node scripts/bench/scifact.mjs --data /path/to/data/scifact --work /path/to/work \
     --out result.json --ingest --rerank 1               # ingest, then score with the reranker
node scripts/bench/scifact.mjs --data /path/to/data/scifact --work /path/to/work \
     --out result_no_rerank.json --rerank 0              # same database, reranker off
node scripts/bench/compare.mjs baseline.json candidate.json   # paired difference with 95% CIs
```

Run it with nothing else using the CPU. A reranker run is marked `"valid": false` unless every query was reranked (0 shed, 0 circuit-breaker bypasses); otherwise some queries would silently use hybrid-only order.

Scoring follows BEIR / pytrec_eval (nDCG@10 with gain 2^rel − 1, Recall@k, MRR@10). The scorer was cross-checked against `ir_measures` and `pytrec_eval` on full SciFact runs and matched to 4 decimals; `tests/bench-score.test.js` checks it against hand-computed values.

## Machine

Intel Core i5-5300U (2 cores, 4 threads), 7.6 GB RAM, no GPU, Linux 7.3.8, Node.js 26.15.0. Measured 2026-12-24. A browser was open during the runs (about 15% CPU); load average at the end of each run was 1.7 to 2.3.

## Retrieval quality: BEIR SciFact (test split)

5,183 documents, 24,404 chunks, 300 queries. Embeddings `Xenova/all-MiniLM-L6-v2`; reranker `Xenova/ms-marco-MiniLM-L-6-v2` (fp32), top 20 candidates.

| Configuration | nDCG@10 | Recall@10 | Recall@100 | MRR@10 | Valid | Raw |
|:---|---:|---:|---:|---:|:---:|:---|
| Default (hybrid + reranker) | **0.7138** | 0.8494 | 0.9353 | 0.6798 | yes: 300 reranked, 0 shed, 0 bypassed | [scifact_head_default.json](benchmarks/raw/scifact_head_default.json) |
| `VIDILEARN_RERANK=0` (hybrid only) | 0.6880 | 0.8360 | 0.9353 | 0.6505 | yes | [scifact_head_no_rerank.json](benchmarks/raw/scifact_head_no_rerank.json) |

For reference, the published BM25 baseline for SciFact is nDCG@10 0.665 (BEIR paper); not re-measured here.

## Latency (same runs, per query, warm models, cache cleared before each query)

| Configuration | Query embedding p50 | Search p50 / p95 | End to end p50 / p95 |
|:---|---:|---:|---:|
| Default (reranker) | 10.7 ms | 927 / 1,342 ms | **938 / 1,359 ms** |
| `VIDILEARN_RERANK=0` | 10.5 ms | 66 / 82 ms | **76 / 98 ms** |

## Ingest

SciFact through `ingestionService.storeDocument` (the path `vidilearn ingest` uses): 5,183 documents, 24,404 chunks in 1,036 s, that is 5.0 documents/s or 23.6 chunks/s; peak RSS 640 MB. Source: `ingest` in [scifact_head_default.json](benchmarks/raw/scifact_head_default.json).

## 3.1.0 (Phase 1) against 3.0.1 code (`5ae8ef1`)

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
- `VIDILEARN_RERANK_DTYPE=q8` speed.
- Any GPU.

## Earlier figures

Earlier README figures (for example 440 ms p50 with the reranker and 38 ms without at 5k documents) came from scripts outside this repo, on a different day and corpus build, and are not reproduced here. On this machine on 2026-12-24 the same SciFact runs measured 938 ms and 76 ms.
