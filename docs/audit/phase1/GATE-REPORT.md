# Phase 1 gate report

Branch `upgrade/phase-1` on top of `5ae8ef1` (see the commit table in section 2; corrections from the review are listed at the end). Nothing pushed, tagged or published. Machine: i5-5300U, 7.6 GB RAM, no GPU, Linux, Node 26.15.0 / npm 12.2.3 (plus Node 22.24.0 / npm 10.9.9 from a scratch folder).

## 1. Command count (corrected)

`vidilearn --help` lists **32 commands plus `help`**. "36" was the number of runs (ingest ×3 and search ×3), not commands. Status after Phase 1, each command counted once:

| Status | Count | Commands (# from docs/AUDIT.md) |
|:---|---:|:---|
| works, unchanged | 14 | 1 ingest, 3 search, 7 template, 10 study, 20 metrics, 21 doctor, 23 validate, 25 trace, 26 inspect, 27 extract, 28 transcript, 29 article, 30 metadata, 32 mcp-server |
| fixed, now works | 6 | 5 research, 31 subtitles (yt-dlp), 12 tui (real DB path), 18 benchmark (RSS vs heap), 22 audit (real integrity check), 24 evaluate (honest metrics, any folder) |
| works (limited) | 5 | 2 ask, 4 graph, 8 clips, 9 summarize, 13 fuse (was simulated; now quoted extracts labelled "no LLM") |
| deprecated (still work, warn on stderr) | 6 | 6 watch, 11 dataset, 14 live, 15 test-suite, 16 stress, 19 rag-test |
| removed | 1 | 17 live-test |
| **total** | **32** | |

Phase 1 CLI sweep (35 runs, `docs/audit/phase1/cli-results.tsv`): 32 exit 0, 2 exit 1 (rag-test fails honestly; live-test removed), 1 exit 124 (stress hits the 60 s cap by design; `--hours 0.003` finishes in 11.6 s, exit 0). Details: `BROKEN-COMMANDS.md`.

## 2. Per task: commit, failing test before, passing test after

| Task | Commit | Before | After |
|:---|:---|:---|:---|
| Phase 0 baseline audit | 2676b98 | – (docs; npm test 33/33) | – |
| Audit count correction | a4e56db | – (docs) | – |
| 1.1 SSRF | 2608fe3 | tests/ssrf.test.js 1/19 pass | 19/19 |
| 2 npm 12 install | 209b283 | tests/install.test.js 0/9 | 9/9; CI steps simulated locally 3/3 |
| 3 simulated/misleading output | ffe471d | tests/honesty.test.js 0/7 | 7/7 |
| Search crash on bad chunk | 1c29507 | tests/search-robustness.test.js fail | pass |
| 4 user agent + TLS | c8716ea | tests/useragent.test.js 0/5 | 5/5 |
| 5 MCP validation | 38b1615 | tests/mcp-validation.test.js 2/22 (the 2 are valid-input guards) | 22/22 |
| 6 research store, EPUB/audio temp, test/index.js | 6dc797a | research-store: 4 docs instead of 2; tempfiles 1/5 | 2 docs; 5/5; cache 4/4 |
| 7 tui path, evaluate | 73f5f55 | tests/smallfixes.test.js 0/4 | 4/4 |
| 8 --output / --force | 139d74f | tests/output.test.js 0/10 | 10/10 |
| Evidence logs were git-ignored | f370f8d | `*.log` in .gitignore silently dropped 33 evidence logs | committed |
| Deprecations (approved) | cf5c35c | tests/deprecation.test.js 1/4 (the 1 guards other commands) | 4/4 |
| npm 10 install + python3 (found by the Node 22 proof) | 7d95d56 | 3 new tests in install.test.js: 0/3; npm 10 global install exit 127; Node 22 suite 122/124 | 12/12; global install exit 0; Node 22 suite 127/127 |
| Benchmark tooling + results | 10c0c8d | – | tests/bench-score.test.js 2/2 |
| Install proof, audit, changelog | 9d23162 | – | – |

Full suite: 33 at Phase 0 (52 after the 19 SSRF tests), then **129/129** on Node 26 / npm 12 (`10-full-suite-node26-npm12.log`) and **127/127** on Node 22 / npm 10.9.9 (`11-full-suite-node22-npm10.log`; it is 127 because the install proof uses `git archive HEAD`, and bench-score was committed after that run). Logs: `docs/audit/phase1/`.

## 3. SSRF

Tested (tests/ssrf.test.js, 19 tests, local servers, no outside network):
- loopback URL refused, server never contacted; loopback written as decimal, hex, octal, `[::1]`, `[::ffff:127.0.0.1]`, `localhost`
- redirect from an allowed host to a private address; redirect to a non-http scheme (`file://`); redirect loop stops at the limit (5)
- response over the size cap (10 MB)
- DNS answer checked at connect time (name resolving to a private IP); DNS rebinding (later private answer for the same name)
- `VIDILEARN_ALLOW_PRIVATE_URLS=1` opt-out
- reserved ranges blocked, public addresses allowed (range table); metadata IP 169.254.169.254 refused before any connection
- RSS feed on loopback; Playwright navigation to loopback; Playwright sub-requests to private addresses aborted

Routes **not** covered by the guard:
- **yt-dlp** (`subtitles`, `metadata`, `transcript`, playlists, `research`): runs as a subprocess and fetches the URL itself. A user-supplied private URL would reach yt-dlp's generic extractor. Not tested.
- **`watch --webhook <url>`**: plain axios POST to a user-given URL (deprecated command).
- **Ollama calls** (`--ollama`, `--ollama-url`): axios to a user-configured URL, local by design.
- Fixed hosts, lower risk: YouTube oEmbed (youtube.com), the youtube-transcript library, GitHub `git clone` (URL must match `https://github.com/owner/repo`), model downloads from huggingface.co.

## 4. "Search crash on one bad chunk"

Root cause: `dbService.search` called `JSON.parse(chunk.metadata)` on every retrieved row without a guard, so one row with invalid metadata JSON threw a SyntaxError for any query that retrieved it (fuse, rag-test and benchmark broke too). Fix: `parseChunkMetadata()` returns `{}` and `audit` reports the row.

Can 3.0.1 users hit it? Only with a database changed outside vidilearn or a damaged file: every write path in 2.0.3, 3.0.1 and this branch stores `JSON.stringify(metadata)` (checked: `insertChunk` is the only `INSERT INTO chunks`; `dataSync` only rebuilds FTS/vector tables). So it stays under "Fixed" with that explanation. The item placed at the top of the changelog is the npm 10 install failure instead (any npm 10 user, 3.0.1 included).

## 5. Install proof (clean cache and folders per case, real ingest + search in each)

Script: `scripts/audit/install-proof.sh`. Search must return the `rrf.md` fixture.

| Case | Node 22.24.0 / npm 10.9.9 | Node 26.15.0 / npm 12.2.3 |
|:---|:---|:---|
| `npm ci` in a clean copy, ingest, search | 0 / 0 / pass | 0 / 0 / pass |
| full suite in that copy | 127/127 | 129/129 (repo) |
| packed tarball, local install | exit 0, ingest 0, search pass | exit 0 after README step (`npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3`), ingest 0, search pass |
| packed tarball, global (scratch prefix, `--allow-scripts=better-sqlite3`) | exit 0, ingest 0, search pass | exit 0, ingest 0, search pass |

Node 22 tarball: SHA-256 `041b90ba…a463` verified (OK) before extracting; scratch folder only, no PATH or shell changes. `node -v` v22.24.0, `npm -v` 10.9.9.
**Before the fix**, npm 10 global install exited 127 (yt-dlp-exec postinstall: `bin-version-check: command not found`), for this branch and for the published vidilearn@3.0.1 (`10-npm10-before.log`). Logs: `11-install-proof-npm10-after.log`, `11-install-proof-npm12-after.log`.

## 6. Benchmark (BEIR SciFact, 5,183 docs, 24,404 chunks, 300 queries)

| Code | Config | nDCG@10 | Recall@100 | p50 / p95 ms | Reranked / shed / bypassed | Raw |
|:---|:---|---:|---:|---:|:---|:---|
| 3.1.0 (HEAD) | default | 0.7138 | 0.9353 | 938 / 1,359 | 300 / 0 / 0, valid | `docs/benchmarks/raw/scifact_head_default.json` |
| 3.1.0 (HEAD) | RERANK=0 | 0.6880 | 0.9353 | 76 / 98 | – | `scifact_head_no_rerank.json` |
| 5ae8ef1 | default | 0.7138 | 0.9353 | 910 / 1,341 | 300 / 0 / 0, valid | `scifact_5ae8ef1_default.json` |
| 5ae8ef1 | RERANK=0 | 0.6880 | 0.9353 | 72 / 94 | – | `scifact_5ae8ef1_no_rerank.json` |

Paired difference HEAD − 5ae8ef1 (`compare_5ae8ef1_vs_head_*.json`): nDCG@10 and Recall@100 both **0.0000, 95% CI [0, 0]** (t and bootstrap) in both configs; 300/300 queries equal; the ranked top-100 lists are identical for all 300 queries.
Shared database is valid: chunking/embedding/storage functions are byte-identical between versions, and ingesting 50 docs with each version stored the same 236 chunks with identical text, hashes and vector bytes (`ingest_sample_base.json`, `ingest_sample_head.json`).
Ingest (HEAD): 5,183 docs in 1,036 s (5.0 docs/s, 23.6 chunks/s), peak RSS 640 MB.
Full suite: `docs/audit/phase1/10-full-suite-node26-npm12.log`, `11-full-suite-node22-npm10.log`. npm audit: 0 vulnerabilities, all and `--omit=dev` (`11-npm-audit-*.txt`). Write-up: `docs/BENCHMARKS.md`.

## 7. Worse, or not measured

- **Latency vs the README:** measured today p50 938 ms (reranker) and 76 ms (off); the README says 440 ms and 38 ms. Those came from scripts outside the repo on another day. The README was not changed yet (see next point).
- **README numbers not reproducible from repo scripts** (rule 2): NFCorpus scores, latency tables at 1k/51.8k docs, throughput/concurrency, RSS, MCP timings, the 2.0.3 comparison, q8. They come from `~/vidilearn-bench`, not this repo. I propose replacing or labelling them in the next phase; I did not rewrite the README without your OK.
- HEAD vs 5ae8ef1 latency: +3% (default) / +7% (off) p50, but the runs straddle a machine reboot and per-query timings were not kept, so not established as real.
- A browser was open during all runs (about 15% CPU; load average 1.7 to 2.3).
- Not measured: `ask --ollama` / `fuse --ollama` (no Ollama), q8 reranker with the repo script, NFCorpus on 3.1.0, concurrency for 3.1.0, Node 24 locally, macOS/Windows, GPU, the GitHub CI workflow (not pushed, so never run on GitHub).
- SSRF gaps listed in section 3 (yt-dlp is the main one).
- One home-folder leftover is still in place: `~/research_1798104132045_sqlite_fts5/`.

## Corrections after review (2026-12-24)

- **Test count.** Phase 0 had 33 tests, not 52; 52 was 33 plus the 19 SSRF tests.
- **Commit count.** The report said 16 commits and its table listed 15. The missing row was `2676b98` (Phase 0 baseline audit), now added. The report itself was commit 17 (`b1eeadd`).
- **Benchmark settings.** Quality was reported at `limit=100` and README latency at `limit=10`. Re-measured with `--limit`, each pair from the same run: see `docs/BENCHMARKS.md`. The default breaker threshold invalidates the `limit=100` reranker run on this CPU (194 of 300 queries skipped reranking).
- **yt-dlp SSRF.** Closed in `228fb02` (exact https YouTube hosts only, URL after `--`, `--option=value`, webhook guarded); `tests/ytdlp-guard.test.js` 0/9 before, 33/33 after.
- **Home-folder leftover.** `~/research_1798104132045_sqlite_fts5/` was created by my Phase 0 CLI sweep (`run-cli.sh` line 43, `research "sqlite fts5"`, 14:52:12, inside that run; the name holds `Date.now()` of the same second). It held two empty folders. Moved, not deleted, to the session scratchpad (`p0/stray/`).
