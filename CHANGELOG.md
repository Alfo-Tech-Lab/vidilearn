# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased] - Phase 2 (draft, on top of 3.1.0)

Search quality and an MCP server that agents can cite from. Everything still works with no API key.

### Search
- **The rerank pool no longer depends on `limit`.** The cross-encoder re-scores the top `VIDILEARN_RERANK_POOL` fused candidates (default 30, chosen on the SciFact train split) for every limit. Before, it re-scored `min(max(limit, 10), 20)`, so `limit=10` and `limit=100` returned different top 10s.
- **The candidate depth no longer depends on `limit` either** (up to 100). Each retriever contributes the same candidates to the fusion for every limit, so a smaller limit only truncates the list: the top 10 at `limit=10` are the top 10 at `limit=100`.
- **Results at a large limit lost their vector half** (3.0.x, 3.1.0 draft). At `limit` 683 and above, the requested sqlite-vec k (`limit × 6`) passed its 4,096 cap. The vector query then failed (logged to stderr), and only BM25 results came back. k is now capped at 4,096, and a test covers it.
- **Optional grouping by document.** With grouping, results are one per document (its best chunk), so 10 results are 10 documents. Without it, 10 chunks covered about 6.5 documents on SciFact. Default: on for `vidilearn search` and MCP `search_memory` (chosen on the SciFact train split), off in the `dbService.search()` library call and inside a single document. Set it with `VIDILEARN_GROUP_BY_DOCUMENT`, `groupByDocument` in the API and MCP, or `--no-group` in the CLI.
- **Filters and paging:** `sourceType`, `documentId` and `offset` in `dbService.searchDetailed`, MCP `search_memory` and the CLI (`--source-type`, `--document`, `--offset`).
- **Circuit breaker: a slow rerank that succeeds is no longer a failure.** Before, three reranks slower than 1.2 s in a row turned reranking off for 30 s. On a 2-core CPU at `limit=100` that skipped 194 of 300 SciFact queries, and callers were not told. Now only errors open the breaker. A slow rerank (over `VIDILEARN_RERANK_SLOW_MS`, default 2500 ms, the train p99 at pool 30 rounded up) is logged and counted.
- **Never degraded silently.** `dbService.searchDetailed()` returns `rerank: { reranked, reason, pool, ms }`. MCP `search_memory` and `search --json` return `reranked` and `rerankSkippedReason` (`disabled`, `busy`, `circuit_open`, `model_unavailable` or `error`). The CLI prints a note when results were not reranked. `dbService.search()` still returns an array, with the same status on `.rerank`. Fallback results (busy, breaker open, error) are no longer cached.
- Settings chosen on SciFact **train** queries only (`scripts/bench/choose-defaults.mjs`, raw runs in `docs/benchmarks/raw/train/`). Test split measured once at limits 5, 10 and 100: see `docs/BENCHMARKS.md`.

### Measured (BEIR SciFact test, 300 queries, i5-5300U, no GPU; `docs/BENCHMARKS.md`)
- `limit=10`, defaults: nDCG@10 0.708, Recall@10 0.832, p50 1,416 ms. Phase 1 code in the same session: 0.688, 0.786, 435 ms. Paired nDCG@10 +0.021 (95% CI +0.001 to +0.040).
- **Trade-off: `limit=10` is 3.3× slower** (30 candidates reranked instead of 10). The pool default is pending the maintainer's choice; `VIDILEARN_RERANK_POOL=10` gives 479 ms p50 on train.
- `limit=5`: 0.688 at 1,384 ms; `limit=100`: same top 10 as `limit=10`, Recall@100 0.949, 1,427 ms. All 900 test queries were reranked.

### MCP server
- **Citable results.** `search_memory` returns `chunkId`, `documentId`, `title`, `url`, `sourceType`, `chunkIndex`, `score` (and `rerankScore`), plus the text.
- **Filters and paging:** `search_memory` takes `sourceType`, `documentId`, `offset` and `groupByDocument`. `list_documents` and `retrieve_chunks` are paged (`limit`, `offset`, `total`, `nextOffset`).
- **No raw embedding bytes.** `retrieve_chunks` and `trace_chunk` returned whole chunk rows, embedding blob included.
- **Write tools, off by default.** `ingest_url` and `ingest_text` exist only with `VIDILEARN_MCP_WRITE=1`. Calling one while it is off returns `WRITE_TOOLS_DISABLED`. `ingest_url` uses the same private-network guard as `ingest`.
- **Tool annotations:** `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` on every tool.
- **Untrusted text is labelled.** Every chunk, transcript and summary is wrapped in `<<<UNTRUSTED_TEXT source="…">>> … <<<END_UNTRUSTED_TEXT>>>`, with a notice to treat it as data. Look-alike delimiters inside documents are defused. The README explains the prompt-injection risk.
- **Streamable HTTP transport:** `vidilearn mcp-server --http`.
  - Binds to 127.0.0.1 by default.
  - Bearer token required (`VIDILEARN_MCP_TOKEN`, or one generated per run).
  - Host and Origin checks.
  - Per-client rate limit (`VIDILEARN_MCP_RATE_LIMIT`).
  - 1 MB body cap.
  - Stateless.
  - Uses the MCP SDK already in the dependencies and `node:http`; no new dependency.
- **The vector size comes from the configuration.** It was hard-coded to 384: the index is created with `embedding.dimensions`, and `validate_retrieval` checks vectors against the index's declared dimension.
- Integration tests use the MCP SDK's own client over stdio and HTTP: list tools, search, cite, page and trace, write tools on and off, and the HTTP refusals.

## [3.1.0] - unreleased (draft)

Security, install and honesty release from the Phase 1 audit. Everything that worked without an API key still does. Search results are unchanged: on BEIR SciFact at `limit=100` all 300 queries return the same ranked lists as 3.0.1 (`docs/BENCHMARKS.md`).

### Correction: benchmark figures
- **The 3.0.x README paired quality and latency from different settings.** nDCG@10 0.714 was measured with `limit=100`; the 440 ms latency next to it was measured with `limit=10`. `limit` also sets how many candidates the reranker re-scores, so quality depends on it. Measured again with `scripts/bench/scifact.mjs`, each pair from the same run (i5-5300U, no GPU):
  - `limit=10`: nDCG@10 **0.688** with the reranker, p50 429 ms; 0.673 without, p50 36 ms.
  - `limit=100`: nDCG@10 **0.714** with the reranker, p50 976 ms; 0.688 without, p50 74 ms.
- At `limit=100` on this CPU some reranks exceed the circuit breaker's 1.2 s threshold, and with the default setting the breaker turned reranking off for 194 of 300 queries (nDCG@10 0.682). The 0.714 figure needs `VIDILEARN_RERANK_SLOW_MS` raised. Search behaviour is unchanged in 3.1.0; Phase 2 will make the rerank pool independent of `limit`.
- Figures that no script in this repo reproduces (NFCorpus, 1k and 51.8k-document latency, concurrency, startup, memory, MCP timings, the 2.0.3 comparison, q8 quality) are removed from the README.

### Important: install on npm 10 (Node 22's bundled npm)
- **`npm install -g vidilearn` failed on npm 10** (3.0.1 included): yt-dlp-exec's postinstall runs `npx bin-version-check-cli`, which is not found, and npm aborted the whole install (exit 127, nothing installed). yt-dlp-exec is now an optional dependency, so its download can fail without failing the install. Reproduced with Node 22.24.0 / npm 10.9.9, clean cache, scratch prefix.
- npm 10 runs that download, which is a Python script; without `python3` every YouTube subtitle call failed with `env: 'python3': No such file or directory`. The downloaded yt-dlp is now used only when its interpreter exists, otherwise vidilearn reports yt-dlp as missing with the fix.

### Security
- **yt-dlp only receives https YouTube URLs.** yt-dlp downloads with its own client, outside the private-network guard, and any URL containing "youtube.com" reached it, for example `https://youtube.com.evil.com/`, `http://127.0.0.1/youtube.com/` or `https://10.0.0.5/youtube.com/`. A value starting with `-` (for example `--exec=...`) was read by yt-dlp as an option. Now only `https` URLs on exact YouTube hosts are accepted (no credentials, default port), the normalised URL is passed after `--`, and option values are passed as `--option=value`. This covers `metadata`, `subtitles`, `transcript`, playlists, `watch`, `dataset`, `research` and MCP `get_transcript`.
- **`watch --webhook`** posts through the same private-address guard, without following redirects.
- **No requests to private networks (SSRF).** Article extraction, RSS feeds and the Playwright fallback refuse loopback, private, link-local (including 169.254.169.254), unique-local IPv6 and other reserved addresses. The check runs at connection time, so DNS rebinding does not get around it; every redirect is re-checked; browser sub-requests go through the same guard; downloads are capped at 10 MB and 5 redirects. `VIDILEARN_ALLOW_PRIVATE_URLS=1` allows intranet pages on purpose.
- **TLS certificates are always verified.** Removed `--no-check-certificates` from all five yt-dlp calls.
- **Honest user agent.** Requests identify themselves as `vidilearn/<version> (+https://github.com/Alfo-Tech-Lab/vidilearn)` instead of Googlebot.
- **Safe EPUB extraction.** Entry paths and total size are checked before extraction (`VIDILEARN_MAX_EPUB_BYTES`, default 200 MB). EPUB and audio temp files go to a private folder in the OS temp folder and are always removed; previously they were written to the current folder.

### Install (npm 12)
- npm 12 blocks dependency install scripts, and a package cannot approve them for its users. Only better-sqlite3's build script is needed. The README now gives the exact command for project, global, npx and MCP installs (`--allow-scripts=better-sqlite3`). The repo's `allowScripts` approves only better-sqlite3.
- A missing native module now prints one error with the fix instead of a stack trace; `--help` and `doctor` still work. `doctor` checks better-sqlite3, onnxruntime-node and yt-dlp.
- yt-dlp is found through `VIDILEARN_YTDLP_PATH`, the yt-dlp-exec download, or `PATH` (`research`, `subtitles`, `watch` and `dataset` failed after an npm 12 install).
- CI: Node 22, 24 and 26, plus an npm 12 job and a job that installs the packed tarball the way a user would.

### Fixed
- **Made-up output removed.** `live-test` (random "dropped chunks") is gone. `audit` and MCP `audit_vectors` compute metadata corruption (invalid JSON, orphan chunks) instead of printing 0. `fuse` without an LLM writes quoted extracts with sources, labelled as such, instead of a fixed "consensus" text.
- **`evaluate`** works from any folder, takes `--ground-truth`, and reports Hit@1/5/10 and MRR@10 (it printed "Precision@5", "False Positive Rate" and "Cross-Domain Leakage" for other quantities).
- **`benchmark`** reports process RSS (and peak) separately from JS heap; "RAM" was heap only.
- **MCP tools validate their arguments** and return `INVALID_ARGUMENTS` with a specific message; `search_memory` `limit` must be 1 to 50. Unknown arguments are refused.
- **One chunk with invalid metadata JSON broke every search** (a JSON SyntaxError for any query that retrieved it). vidilearn itself always writes valid JSON (every version since 2.0.3 stores `JSON.stringify(metadata)`), so this needs a database changed by another tool or a damaged file; such a chunk is now returned with empty metadata and `audit` reports it.
- **`research`** stores through the same path as `ingest`, so running it twice no longer duplicates every video.
- **File output:** every command that writes files accepts `--output`, prints the full path, and refuses to overwrite an existing file or write into a non-empty folder without `--force`. `template --dir /absolute/path` was joined onto the current folder.
- `tui` printed `~/.vidilearn/vidilearn.db` even when `VIDILEARN_HOME` pointed elsewhere.

### Deprecated
- `watch`, `dataset`, `live`, `test-suite` and `stress`. They keep working, print one warning on stderr and are marked `[deprecated]` in help; removal waits for 4.0. `watch` and `dataset` list a channel's tabs instead of its videos, so they usually ingest or export nothing; `live` replays a finished video's captions; `test-suite` runs one case per file and exits 0 on failure; `stress` only chunks a fixed string.
- `rag-test` (3 fixed queries; now a labelled pass rate that exits 1 on failure). To be replaced by the Phase 3 evaluation.

### Removed
- `live-test`.
- `test/index.js` (never run by `npm test`; its real cache checks moved to `tests/cache.test.js`).

### Added
- `VIDILEARN_RERANK_DTYPE` (`fp32` default, `q8` for the int8 cross-encoder; q8 quality and speed not measured with the repo script) and `VIDILEARN_RERANK_MODEL`.
- `VIDILEARN_YTDLP_PATH`, `VIDILEARN_BROWSER_PATH`, `VIDILEARN_ALLOW_PRIVATE_URLS`, `VIDILEARN_MAX_FETCH_BYTES`, `VIDILEARN_MAX_EPUB_BYTES`.
- `scripts/bench/scifact.mjs`: the SciFact benchmark now lives in the repo (`--limit`, per-query timings, a run is marked invalid unless every query was reranked), with `compare.mjs` (paired differences with 95% CIs) and `ingest-sample.mjs`; every number in `docs/BENCHMARKS.md` comes from their raw JSON in `docs/benchmarks/raw/`.
- `scripts/audit/install-proof.sh`: clean `npm ci`, local and global tarball installs, each followed by a real ingest and search.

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
