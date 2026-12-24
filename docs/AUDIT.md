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

## 2. CLI commands (32, plus `help`)

**Correction:** the first version of this audit said "36 commands", which was wrong. `vidilearn --help` lists **32 commands plus `help`**. The 36 was the number of *runs* in `cli-results.tsv`: `ingest` ran 3 times (folder, web page, YouTube), `search` ran 3 times (plain, `--hybrid`, `--json`), and `help` was not run by the script, which gives 36 = 32 − 2 + 6. The earlier totals ("22 + 6 + 2 + 1 + 1") were also wrong: they mixed runs and commands, and counted a mode (`ask --ollama`) as a command. The table below lists each command once.

Status key:
- **works:** ran and produced a real result.
- **works (limited):** real, but with a caveat in the notes.
- **broken:** fails in a normal setup.
- **simulated:** prints numbers or text that were not measured or derived.
- **timed out:** did not finish within the script's limit.

| # | Command | Exit | Status | Evidence / notes |
|---:|:---|:---:|:---|:---|
| 1 | `ingest <target>` | 0 | works | 3 runs: folder (3 Markdown docs, 1.7 s), `example.com`, YouTube `jNQXAC9IVRw` |
| 2 | `ask <question>` | 0 | works (limited) | prints retrieved context. The `--ollama` answer mode was **not measured** (no Ollama server) |
| 3 | `search <query>` | 0 | works | 3 runs: plain, `--hybrid`, `--json`, all with the correct top result |
| 4 | `graph` | 0 | works (limited) | Mermaid graph of document titles only |
| 5 | `research <query>` | 1 | **broken** after `npm ci` | `spawn …/yt-dlp-exec/bin/yt-dlp ENOENT`; still creates an empty `research_<ts>_<query>/` folder in the working folder before failing |
| 6 | `watch <channelUrl>` | 1 | **broken** after `npm ci` | same yt-dlp ENOENT |
| 7 | `template <type>` | 0 | works | writes `vidilearn_template_<type>/` into the working folder |
| 8 | `clips <url>` | 0 | works (limited) | real caption segments; "intensity" and "confidence" are heuristics |
| 9 | `summarize <target>` | 0 | works (limited) | extractive first sentences when no LLM is used |
| 10 | `study <target>` | 0 | works | writes `study_<ts>_<name>/` into the working folder |
| 11 | `dataset <channelUrl>` | 1 | **broken** after `npm ci` | same yt-dlp ENOENT |
| 12 | `tui` (alias `dashboard`) | 0 | works (limited) | prints "~/.vidilearn/vidilearn.db" even when `VIDILEARN_HOME` points elsewhere (`src/services/tui.js:19`) |
| 13 | `fuse <topic>` | 0 | **simulated** | without an LLM it writes a fixed "consensus" and "contradictions" text. In this run the "consensus" included the unrelated "Me at the zoo" video (`src/services/fusion.js:60-67`) |
| 14 | `live <url>` | 0 | works (limited) | replays real captions; if none exist it falls back to a hard-coded synthetic transcript labelled `simulated` (`src/services/live.js:36-40`) |
| 15 | `test-suite <datasetDir>` | 0 | **broken** (edge case) | an empty case file runs "test [undefined]" and crashes reading `hasTranscript`; not tried with real cases |
| 16 | `stress` | 124 | timed out | default run is 1 hour; killed by the 60 s limit (see Phase 1 notes) |
| 17 | `live-test <url>` | 0 | **simulated** | "Dropped chunks" and "Reconnect count" come from `Math.random()` (`src/services/testing.js:138-145`) |
| 18 | `benchmark` | 1 | works (limited) | real timings. Exit 1 because search (123.4 ms) missed its own < 100 ms target. "RAM Footprint 39 MB" is heap only, not process memory |
| 19 | `rag-test` | 0 | works (limited), misleading | 3 queries; "Precision Rate" is really a pass rate with a 50% pass mark; exits 0 even when it prints FAILED; outside the repo root it silently does nothing |
| 20 | `metrics` | 0 | works | real counts and DB size |
| 21 | `doctor` | 0 | works | real checks |
| 22 | `audit` | 0 | works (limited) | "Metadata Corruption: 0 issues" |
| 23 | `validate [type]` | 0 | works | 384-dim size check |
| 24 | `evaluate` | 0 / 1 | works (limited) | exit 1 "Ground truth dataset not found" unless run from the repo root; from the root it prints Precision@5 0.00 and "False Positive Rate 0.00", which is meaningless with 0 results |
| 25 | `trace <chunkId>` | 0 | works | real source and metadata |
| 26 | `inspect` | 0 | works | real chunk lengths |
| 27 | `extract <url>` | 0 | works | writes `output/<date>/…` into the working folder; Googlebot user agent |
| 28 | `transcript <url>` | 0 | works | real captions; writes `output/<date>/…` |
| 29 | `article <url>` | 0 | works | as `extract` |
| 30 | `metadata <url>` | 0 | works | as `extract` |
| 31 | `subtitles <url>` | 1 | **broken** after `npm ci` | same yt-dlp ENOENT |
| 32 | `mcp-server` | – | works | tested with the MCP probe (section 3), not by `run-cli.sh` |
| – | `help` | – | works | `vidilearn --help` exit 0 (section 1) |

**Totals over the 32 commands** (each row counted once; recounted by row number):

| Status | Count | Commands (#) |
|:---|---:|:---|
| works | 14 | 1, 3, 7, 10, 20, 21, 23, 25, 26, 27, 28, 29, 30, 32 |
| works (limited) | 10 | 2, 4, 8, 9, 12, 14, 18, 19, 22, 24 |
| broken | 5 | 5, 6, 11, 31 (yt-dlp binary missing); 15 (edge case) |
| simulated | 2 | 13, 17 |
| timed out | 1 | 16 |
| **total** | **32** | `help` not counted |

`mcp-server` (#32) was tested by the MCP probe, not by `run-cli.sh`. `ask --ollama` is a mode of #2 and was not measured.

### Files written into the home folder by the first audit run

The first run of `run-cli.sh` had a folder bug, so commands that write into the working folder wrote into the home folder. These 5 items were all created by that run, between 14:51:32 and 14:52:12 on 2026-12-24 (the `npm ci` log was written at 14:48:46 and the run ended at 14:53:14). The millisecond timestamps in the names fall inside the same window.

| Item | Created | By command | Where it is now |
|:---|:---|:---|:---|
| `~/vidilearn_template_rag/` | 14:51:32 | `template rag` | moved to the session scratchpad |
| `~/study_1798104094232_rerank_md/` | 14:51:34 | `study` | moved to the session scratchpad |
| `~/fusion_ranking.md` | 14:51:35 | `fuse ranking` | moved to the session scratchpad |
| `~/output/2026-12-24/` (4 files) | 14:51:42–47 | `extract`, `article`, `metadata`, `transcript` | moved to the session scratchpad; the rest of `~/output/` (files from 2026-11-22) was not touched |
| `~/research_1798104132045_sqlite_fts5/` (2 empty folders) | 14:52:12 | `research` | **still in place** (missed in the first check, found by timestamp; nothing deleted) |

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
