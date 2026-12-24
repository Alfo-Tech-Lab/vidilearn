# Phase 1: broken commands

Re-run of `scripts/audit/run-cli.sh` on the Phase 1 code (2026-12-24). Raw output:
`docs/audit/phase1/cli/*.txt`, exit codes and times: `docs/audit/phase1/cli-results.tsv`.
Numbering follows `docs/AUDIT.md`.

## Core commands (fixed in Phase 1)

| Command | Phase 0 | Now | What changed |
|:---|:---|:---|:---|
| `ingest` | works | works | RSS through the SSRF guard; EPUB/audio temp files; clear error when the native module is missing |
| `search` | works | works | one corrupt chunk no longer breaks every search |
| `ask` | works (limited) | works (limited) | unchanged: prints retrieved passages with sources. `--ollama` **not measured** (no Ollama server) |
| MCP (`mcp-server`) | works, crashes on bad args | works | argument validation, limit 1 to 50 (`tests/mcp-validation.test.js`) |
| `doctor` | works | works | also checks better-sqlite3, onnxruntime-node and yt-dlp, with the fix for each |
| `benchmark` | exit 1, heap labelled "RAM" | exit 0 in this run | reports process RSS (peak too) and JS heap separately. Exit code depends on search latency vs its 100 ms target: 123.4 ms in Phase 0, 74.1 ms now; on this CPU that check is noisy |
| `evaluate` | exit 1 outside repo root; mislabelled metrics | exit 0 from any folder | Hit@1/5/10 and MRR@10, `--ground-truth` |

## Other commands that were broken, simulated or timed out

Effort: S = under a day, M = a few days, L = more.

| # | Command | Now | Cause | Effort | Recommendation |
|---:|:---|:---|:---|:---:|:---|
| 5 | `research` | **works** (3/3 videos in this run) | was: yt-dlp binary missing after npm 12 install. Fixed by resolving yt-dlp from `VIDILEARN_YTDLP_PATH`/PATH (task 2) and storing through `storeDocument` (1.8) | done | keep |
| 31 | `subtitles` | **works** | same yt-dlp cause, same fix | done | keep |
| 6 | `watch <channelUrl>` | exit 0 but ingests nothing | for a channel URL, yt-dlp's flat playlist lists the channel's **tabs** (Videos, Shorts) instead of videos; each "video" then fails and the command still prints "No new uploads to ingest" | S: resolve the channel to its uploads (`/videos`), count failures, exit 1 when every item fails | **deprecate** (default); fix only if you want channel watching |
| 11 | `dataset <channelUrl>` | exit 0, **0 records** | same tabs-instead-of-videos cause; prints "Dataset exported successfully! Saved 0 video records" | S: same fix as `watch` | **deprecate** (default) |
| 14 | `live <url>` | replays captions | not live: it replays a finished video's captions with simulated timing; with no captions it prints a hard-coded synthetic paragraph (`src/services/live.js:36-45`, `synthetic_fallback`) | L for real live captions; S to remove the synthetic fallback | **deprecate**; at minimum remove the synthetic fallback |
| 15 | `test-suite <dir>` | runs, exits 0 on failures | each `.json` file must be one case object; an array file becomes a case with no URL. Failures do not set the exit code | S | **deprecate** (`npm test` and the Phase 3 evals cover this) |
| 16 | `stress` | not hung (see below) | timed loop, default `--hours 1`. Each second it only chunks a fixed string: no embedding, no database, heap only, so it does not stress anything real | M to make it real | **deprecate** |
| 17 | `live-test` | **removed** (task 3, approved) | printed `Math.random()` "dropped chunks" | done | removed |
| 19 | `rag-test` | deprecated, honest | 3 fixed queries, now a labelled pass rate and exit 1 on failure | done | remove in Phase 3 |

No command was removed except `live-test`.

## The command that hit 60 s: `stress` is slow by design, not hung

```
$ VIDILEARN_HOME=<tmp> timeout 60 node bin/vidilearn.js stress --hours 0.003
[Iteration 5] Active Heap: 22.27 MB
[Iteration 10] Active Heap: 22.85 MB

Stress test complete. Memory Growth: 1.21 MB
exit=0 wall=11.6s
```

`--hours 0.003` is 10.8 s; it finished in 11.6 s with exit 0. The 60 s sweep kills it only because the default is one hour (`setInterval` once per second until `Date.now() > end`, `src/services/testing.js` `runStressTest`).
