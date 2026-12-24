# vidilearn audit: Phase 0 baseline

- **Commit audited:** `5ae8ef1` (`main`), on branch `upgrade/phase-0-baseline`.
- **Date:** 2026-12-24.
- **Machine:** Intel i5-5300U (2 cores / 4 threads), 7.6 GiB RAM, no GPU, Linux 7.3.
- **Toolchain:** Node.js 26.15.0, npm 12.2.3.
- **Isolation:** every command ran against an isolated `VIDILEARN_HOME` holding 5 test documents: 3 small Markdown files, `https://example.com/` and the YouTube video `jNQXAC9IVRw`. The model cache was `VIDILEARN_MODEL_CACHE` (already downloaded). No Ollama server was running.

## 1. Install, tests, audit

| Step | Command | Result |
|:---|:---|:---|
| Clean install | `npm ci` | exit 0 in 12.7 s, but npm 12 **blocked 4 install scripts**: `better-sqlite3`, `onnxruntime-node`, `protobufjs`, `yt-dlp-exec` |
| Tests right after `npm ci` | `npm test` | **exit 1: 1 test, 0 pass, 1 fail.** `Error: Could not locate the bindings file` (better-sqlite3 native module not built) |
| README fix, step 1 only | `npm rebuild better-sqlite3 onnxruntime-node protobufjs` | exit 0, but the binding is **still missing** (npm 12 does not run the scripts without approval) |
| README fix, both steps | `npm install-scripts approve …` then `npm rebuild …` | binding built. Side effect: `approve` **adds an `allowScripts` block to `package.json`** (reverted for this audit) |
| Tests | `npm test` | **exit 0: 33 tests, 33 pass, 0 fail**, 6 suites, 6.5 s (models from the local cache) |
| Audit | `npm audit` and `npm audit --omit=dev` | **0 vulnerabilities** for both |

Finding: on npm 12, a plain `npm ci` produces an install where nothing that touches the database works. `yt-dlp-exec`'s binary is also never downloaded, which breaks the commands marked below. The README covers only the first part, and its one-step `npm rebuild` advice is not enough.

## 2. CLI commands (36)

Status key:
- **works:** ran and produced a real result.
- **works (limited):** real, but with a caveat in the notes.
- **broken:** fails in a normal setup.
- **simulated:** prints numbers or text that were not measured or derived.

| Command | Exit | Status | Evidence / notes |
|:---|:---:|:---|:---|
| `ingest <dir>` | 0 | works | 3 Markdown docs, 1 chunk each, 1.7 s |
| `ingest <web URL>` | 0 | works | `example.com` stored as article |
| `ingest <YouTube URL>` | 0 | works | captions stored ("Me at the zoo") |
| `search` (`--hybrid`, `--json`) | 0 | works | correct top result for all 3 forms |
| `ask` (no `--ollama`) | 0 | works | prints retrieved context; no answer, no citations check |
| `ask --ollama` | – | not measured | no Ollama server on this machine |
| `graph` | 0 | works (limited) | Mermaid graph of document titles |
| `template rag` | 0 | works | writes into `process.cwd()` |
| `clips <url>` | 0 | works (limited) | real caption segments; "intensity"/"confidence" are heuristics, not measured quality |
| `summarize <file>` | 0 | works (limited) | extractive first sentences when no LLM |
| `study <file>` | 0 | works | writes `study_<ts>_<name>/` into `process.cwd()` |
| `fuse <topic>` | 0 | **simulated** | without an LLM it writes "All matching documents focus heavily on topics matching …" and a fixed "contradictions" paragraph. In this run the "consensus" included the unrelated "Me at the zoo" video (`src/services/fusion.js:60-67`) |
| `metrics` | 0 | works | real counts and DB size |
| `doctor` | 0 | works | real checks |
| `audit` | 0 | works (limited) | "Metadata Corruption: 0 issues" (see MCP `audit_vectors`) |
| `validate` | 0 | works | 384-dim size check |
| `inspect` | 0 | works | real chunk lengths |
| `trace <chunkId>` | 0 | works | real source and metadata |
| `extract`, `article`, `metadata` `<url>` | 0 | works | writes `output/<date>/…` into `process.cwd()`; sends a **Googlebot user agent** (`src/extractors/article.js:12`) |
| `transcript <url>` | 0 | works | real captions |
| `subtitles <url>` | 1 | **broken** after `npm ci` | `spawn …/yt-dlp-exec/bin/yt-dlp ENOENT` (blocked install script) |
| `research <query>` | 1 | **broken** after `npm ci` | same yt-dlp ENOENT |
| `watch <channel>` | 1 | **broken** after `npm ci` | same yt-dlp ENOENT |
| `dataset <channel>` | 1 | **broken** after `npm ci` | same yt-dlp ENOENT |
| `live <url>` | 0 | works (limited) | replays real captions; if none exist it **falls back to a hard-coded synthetic transcript** (`src/services/live.js:36-40`) and labels it `simulated` |
| `live-test <url>` | 0 | **simulated** | "Dropped chunks" and "Reconnect count" come from `Math.random()` (`src/services/testing.js:138-145`); nothing is streamed |
| `evaluate` | 0 | works (limited) | only from the repo root (`process.cwd()/datasets/ground_truth`), otherwise exit 1 "Ground truth dataset not found". With the 3 bundled YouTube queries not ingested it prints Precision@5 0.00 and "False Positive Rate 0.00", which is meaningless with 0 results |
| `rag-test` | 0 | works (limited), misleading | 3 queries, "Precision Rate" is really pass rate, pass mark 50%; **exits 0 even when it prints FAILED** (0/3 here). Outside the repo root it silently does nothing |
| `benchmark --ci` | 1 | works (limited) | real timings. Exit 1 because search 123.4 ms missed its own < 100 ms target. "RAM Footprint 39 MB" is **heap only**, not process memory (RSS is ~360–460 MB) |
| `stress` | 124 | works (long-running) | default 1-hour heap-growth loop on fixed text; killed by the 60 s timeout |
| `tui` | 0 | works (limited) | prints "Loaded local memory path: ~/.vidilearn/vidilearn.db" even when `VIDILEARN_HOME` points elsewhere (`src/services/tui.js:19`) |
| `test-suite <dir>` | 0 | broken on edge case | an empty case file runs "test [undefined]" and crashes reading `hasTranscript` |

## 3. MCP tools (8), real SDK client over stdio

Probe: `@modelcontextprotocol/sdk` client, `vidilearn mcp-server`, same isolated home.

| Tool | Status | Evidence / notes |
|:---|:---|:---|
| `search_memory` | works (limited) | correct top hit, 732 ms (first call, models loading). Returns `documentId`, `score` and `chunk` text but **no title or URL**, so an agent cannot cite a source |
| `get_transcript` | works | real captions, 564 ms |
| `summarize_document` | works (limited) | extractive key points |
| `list_documents` | works (limited) | returns every document at once (no pagination) |
| `retrieve_chunks` | works (limited) | no pagination |
| `trace_chunk` | works | real chunk and source |
| `validate_retrieval` | works | dimension check |
| `audit_vectors` | **simulated field** | `metadataCorruptionCount` is the literal `0` (`src/services/mcp.js:270`) |

Argument handling:
- `search_memory {query: 123, limit: "x"}` returns `FATAL_ERROR: text.replace is not a function`, an internal crash rather than a validation error.
- `search_memory {limit: 100000}` is accepted; there is no upper bound.
- No tool declares MCP annotations (read-only or write); `annotations` is `null` for all 8.

## 4. Brief items checked against the code at `5ae8ef1`

| Brief item | Still applies? | Where |
|:---|:---|:---|
| 1.1 SSRF in article fetch | not yet tested (Phase 1 writes the failing test first) | `src/extractors/article.js` |
| 1.2 Fake live-stream telemetry | **yes** | `src/services/testing.js:138-145` |
| 1.3 Hard-coded `metadataCorruptionCount` | **yes** | `src/services/mcp.js:270` |
| 1.4 Made-up fusion consensus | **yes** | `src/services/fusion.js:60-67` |
| 1.5 Misleading `rag-test` | **yes** | `src/services/testing.js:234-288` |
| 1.6 Googlebot user agent | **yes, in 2 places** | `src/extractors/article.js:12` and also `src/extractors/youtube.js:68` (not in the brief) |
| 1.7 `noCheckCertificates` | **yes, in 3 places** | `src/services/research.js:27`, plus `src/services/watcher.js:16` and `src/extractors/youtube.js:66` |
| 1.8 `research.js` bypasses `storeDocument` | to confirm in Phase 1 | `src/services/research.js` |
| 1.9 Temp files in `process.cwd()` | to confirm in Phase 1 | EPUB and audio parsing in `src/services/ingestion.js` |
| 1.10 `test/index.js` and `docs/BENCHMARKS.md` | `test/index.js` exists and `npm test` does not run it; `BENCHMARKS.md` exists | to confirm in Phase 1 |

## 5. Extra findings (not in the brief)

1. **npm 12 install.** After `npm ci` the database cannot load and `yt-dlp-exec` has no binary. The README's `npm rebuild` step alone does not fix it, and `install-scripts approve` edits `package.json`.
2. **Output into the working folder.** `study`, `fuse`, `template`, `extract`, `article` and `transcript` write into `process.cwd()`. Run from the home folder, they litter it.
3. **Exit codes.** `rag-test` exits 0 when it reports FAILED.
4. **Misleading RAM figure.** `benchmark` reports heap, not RSS.
5. **cwd-relative ground truth.** `evaluate` and `rag-test` only find their ground-truth file when run from the repo root.

Raw evidence: [`docs/audit/phase0/`](audit/phase0/) holds per-command output (`cli/`), exit codes and timings (`cli-results.tsv`), the MCP probe JSON, and the `npm ci` / `npm test` / `npm audit` logs.

Reproduce: `scripts/audit/run-cli.sh <empty dir>`, then `node scripts/audit/mcp-probe.mjs <same dir>`. Paths in the saved logs are shortened to `<workdir>` and `<repo>`.

Note: the first run of `run-cli.sh` had a folder bug (it switched into its work folder before creating it), so `study`, `fuse`, `template` and `extract` wrote into the home folder. The script in this commit creates the folder first. The saved outputs come from that first run; the results are the same.
