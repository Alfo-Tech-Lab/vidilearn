# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- `VIDILEARN_RERANK_DTYPE` (`fp32` default, `q8` for the int8 cross-encoder: SciFact nDCG@10 0.7131 vs 0.7138, same Recall@100) and `VIDILEARN_RERANK_MODEL`.

## [3.0.1] - 2026-12-23

### Documentation
- Rewrote the README: highlights, measured benchmarks, full 2.0.3 → 3.0.0 before-and-after comparison, accurate CLI and MCP reference, and links that work on both GitHub and npm.
- Clearer package description.

No code changes.

## [3.0.0] - 2026-12-22

Production fixes found by an end-to-end test of 2.0.3 on BEIR SciFact.

### Fixed
- **Keyword search (BM25) returned nothing for most questions.** Queries were sent to FTS5 as implicit AND; terms are now quoted and OR-joined (298/300 SciFact queries had 0 BM25 hits before).
- **Search results were silently cut off.** A fixed `score >= 0.015` cutoff on rank-based RRF scores dropped every result past rank 6, and negative reranker scores. `search(q, emb, limit)` now returns up to `limit` results.
- **The cross-encoder reranker never reranked** (in every 2.x release). The text-classification pipeline applied softmax over the single-label ms-marco model, so every pair scored exactly 1.0 and the order never changed. The reranker now reads raw logits from the model.
- **Concurrent searches queued behind the reranker** (p99 of 16 s at concurrency 10). Reranking now sheds load: when a rerank is already running, a query keeps its RRF order (`VIDILEARN_RERANK_CONCURRENCY`, default 1).
- **Re-ingesting a file deleted its old chunks before the new ones were embedded**, so a failure lost the document. Embeddings are now computed first and the swap is one transaction; unchanged files are a no-op (no re-embedding); unchanged chunks of a changed file reuse their vectors.
- **A passage shared by two documents was stored only for the first one.** Chunk identity is now per document. Whole-document duplicates are detected by a content hash.
- Load shedding had a race (the slot was taken after an `await`, so a burst of concurrent queries all reranked at once). The slot is now reserved synchronously.
- Vector-only searches (empty query text) no longer call the reranker.
- Indexes on documents(url), the document content hash and chunks(document_id) keep ingest lookups fast on large libraries.
- `VIDILEARN_HOME` is honoured by config, plugins and `metrics`; `VIDILEARN_DEBUG=0` disables debug output.
- **Reranker circuit breaker tripped on normal CPUs.** Only the top 20 RRF candidates are reranked (`VIDILEARN_RERANK_POOL`), the slow-call budget scales with batch size, and `VIDILEARN_RERANK=0` disables reranking.
- **Web page ingestion stored 0 chunks** (`clean_text` vs `articleContent` mismatch).
- **RSS items were ingested twice** (`result.chunks` was always undefined).
- **YouTube ingestion failed when the yt-dlp binary was missing**; metadata now falls back to oEmbed, and a missing transcript is an error instead of indexing the text "Transcript unavailable…".
- **MCP stdio stream was corrupted** by `chunk_embedded` and duplicate-chunk logs on stdout. All console output goes to stderr in `mcp-server`; MCP `serverInfo.version` now matches the package.
- **Search cache was never invalidated** after ingestion, so new documents could be missing from results.
- Re-ingesting a file created duplicate document rows; documents are now upserted by path/URL, and identical content from another path is reported as a duplicate.
- Empty files created empty documents; they are now reported as errors. Directory ingest reports per-file errors.
- FTS5 syntax in user queries (`AND`, `"`, `:`, `*`, parentheses) raised errors and returned nothing; non-ASCII (CJK, accents) was stripped.
- 14 CLI commands exited with code 0 on failure.
- `require('vidilearn')` failed with `ERR_REQUIRE_ASYNC_MODULE` (top-level await in the plugin loader).
- Unknown `template` types left an empty directory behind.
- Network errors (DNS, refused, timeout) were hidden behind a Playwright launch error.

### Changed
- **Node.js 22.22+ / 24.15+ / 26+ required** (jsdom 31).
- Common English stopwords are dropped from FTS queries (kept when a query has only stopwords), which speeds up BM25 on large corpora.
- Embedding during ingestion is batched (`VIDILEARN_EMBED_BATCH`, default 16), already-stored chunks are not re-embedded, and inserts run in one transaction per document. Removed the 200 ms sleep per file in directory ingestion.
- Importing the package no longer loads PDF/DOCX/RSS/HTML parsers (247 ms and 84 MB instead of 1.6 s and 291 MB on the test machine); they load on first use.
- Models load lazily: `--help`, list commands and MCP handshake no longer load ONNX models; the reranker is no longer warmed up at import.
- Models are cached in `~/.cache/vidilearn/models` (`VIDILEARN_MODEL_CACHE`) instead of inside `node_modules`.
- Database location can be set with `VIDILEARN_HOME` or `VIDILEARN_DB_PATH`.
- Debug events go to stderr only when `VIDILEARN_DEBUG=1`; `VIDILEARN_TELEMETRY=0` disables telemetry rows.

### Security
- **Path checks could be bypassed.** Local paths were checked with a string prefix (`/home/user-evil` passed as inside `/home/user`) and symlinks were not resolved. Paths are now resolved with `realpath` and compared with `path.relative`. Hidden files/folders (`.ssh`, `.env`, `.git`, …) and common credential files (`id_*`, `*.pem`, `*.key`, `credentials.json`, …) are refused, because anything ingested can be read back by MCP clients. Allowed roots default to the current and home directories (`VIDILEARN_ALLOWED_ROOTS` overrides); `VIDILEARN_ALLOW_HIDDEN=1` opts out of the hidden-file rule. Paths outside the roots are refused before touching the filesystem (no file-existence oracle), and more credential names are refused (`*.jks`, `*.ppk`, `service-account*.json`, `token.json`, `kubeconfig`, …).
- **GitHub repo ingestion always failed** (the temporary clone in `/tmp` was outside the allowed roots); the clone folder is now an explicit allowed root for that ingest only.
- `npm audit --omit=dev`: 12 findings to **0**. Upgraded `@huggingface/transformers` 3 to 4, `jsdom` 23 to 31, removed `cheerio`, refreshed transitive dependencies.

### Tests
- Replaced the Jest suite (did not start on current Node) with 33 `node --test` regression tests covering every fix above.

## [1.1.0] - 2026-06-19

### Added
- **MCP Server Mode**: Added `vidilearn mcp-server` to start an MCP-compliant server on stdio.
- **Batch Processing**: Added `vidilearn extract-playlist` for YouTube playlist extraction with concurrency control.
- **Streaming Support**: Added `--stream` flag to `extract` and `transcript` commands for real-time transcript output.
- **Local Embeddings**: Added `--embed` flag to generate local vector embeddings using `@xenova/transformers`.
- **Web Extraction**: Implemented robust web article extraction with automatic Playwright fallback for dynamic sites.
- **Multi-language**: Added `--lang` and `--list-langs` flags for selecting and discovering subtitle tracks.
- **Live Stream Support**: Added detection and handling for YouTube live streams and premieres.
- **Repo Hygiene**: Added MIT License, Funding configuration, CI workflows, and comprehensive contributing guide.

### Changed
- Improved JSON output schema for better compatibility with AI agents.
- Optimized Playwright installation (now an optional dependency).
- Refined CLI ergonomics and added `--pretty` flag for easier debugging.

### Fixed
- Fixed various extraction edge cases and improved error messaging.
