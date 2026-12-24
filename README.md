<h1 align="center">vidilearn</h1>

<p align="center">
  <strong>Local-first knowledge ingestion and hybrid retrieval for AI agents.</strong><br>
  Ingest web pages, PDFs, DOCX, Markdown, RSS and YouTube into one SQLite file, then search it with BM25 + vector search + a cross-encoder reranker, from the CLI, from Node.js, or over MCP.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/vidilearn"><img alt="npm version" src="https://img.shields.io/npm/v/vidilearn.svg?style=flat-square&color=0f172a"></a>
  <a href="https://www.npmjs.com/package/vidilearn"><img alt="npm downloads" src="https://img.shields.io/npm/dm/vidilearn.svg?style=flat-square&color=0f172a"></a>
  <a href="https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-0f172a.svg?style=flat-square"></a>
  <a href="https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/package.json"><img alt="Node.js" src="https://img.shields.io/badge/node-%3E%3D22.22-0f172a.svg?style=flat-square"></a>
  <a href="https://modelcontextprotocol.io/"><img alt="MCP compatible" src="https://img.shields.io/badge/MCP-compatible-0f172a.svg?style=flat-square"></a>
</p>

<p align="center">
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#mcp-server">MCP server</a> ·
  <a href="#programmatic-api">API</a> ·
  <a href="#command-reference">CLI reference</a> ·
  <a href="https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/CHANGELOG.md">Changelog</a>
</p>

---

## Highlights

- **Measured retrieval quality.** nDCG@10 **0.714** and Recall@100 **0.935** on BEIR SciFact, above the published BM25 baseline (0.665), on a laptop CPU with no GPU.
- **Hybrid search in one SQLite file.** FTS5 BM25 and `sqlite-vec` vector search fused with Reciprocal Rank Fusion (k = 60), then re-scored by a local cross-encoder.
- **Fast when you need it.** 38 ms p50 per query over 5k documents with the reranker off; reranking adds about 400 ms on CPU for the last +0.026 nDCG@10.
- **Built for agents.** A stdio MCP server exposes search and document tools to Claude Desktop, Cursor and other MCP clients; stdout carries only JSON-RPC.
- **Fully local.** Embeddings (`all-MiniLM-L6-v2`) and reranking (`ms-marco-MiniLM-L-6-v2`) run in-process. No API keys, no telemetry, works offline after the first model download.
- **Safe by default.** Local ingestion stays inside allowed folders (real paths, symlinks resolved) and refuses hidden and credential files, because MCP clients can read back anything that was ingested.

### What's new in 3.0.0

3.0.0 is a quality and reliability release built from an end-to-end audit of 2.0.3. Keyword search now works (2.0.3 matched nothing on 298 of 300 test queries), the reranker really reranks (2.0.3 scored every result 1.0), re-ingesting is incremental, and path handling is hardened. SciFact nDCG@10 went from **0.636 to 0.714** (p = 0.0002). See the [full before-and-after comparison](#before-and-after-203--300) and the [changelog](https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/CHANGELOG.md). Breaking: Node.js 22.22 or newer is required.

---

## Benchmarks

All numbers were measured on a 2014-class laptop: Intel i5-5300U (2 cores / 4 threads), 7.6 GiB RAM, **no GPU**, Node.js 26, vidilearn 3.0.0 installed from the npm tarball. Every figure comes from a reproducible script with raw JSON output. Latency percentiles use 300 distinct queries. "Default" means hybrid search plus the reranker; `VIDILEARN_RERANK=0` means hybrid search only.

### Retrieval quality (BEIR)

| Dataset | Config | nDCG@10 | Recall@10 | Recall@100 | MRR@10 |
|:---|:---|:---:|:---:|:---:|:---:|
| SciFact (5,183 docs, 300 queries) | default (hybrid + reranker) | **0.714** | **0.849** | **0.935** | **0.680** |
| SciFact | `VIDILEARN_RERANK=0` (hybrid only) | 0.688 | 0.836 | 0.935 | 0.651 |
| NFCorpus (3,593 docs, 323 queries) | default | **0.351** | 0.172 | 0.271 | 0.565 |
| NFCorpus | `VIDILEARN_RERANK=0` | 0.340 | 0.170 | 0.271 | 0.549 |

For reference, published BM25 scores are 0.665 (SciFact) and 0.325 (NFCorpus). Scored with `ir-measures` and cross-checked with `pytrec_eval`.

### Latency (query text → embedding → results, `limit=10`)

| Corpus | `VIDILEARN_RERANK=0` p50 / p95 | default (reranker) p50 / p95 |
|:---|:---:|:---:|
| 1k docs (4.7k chunks) | 16 ms / 23 ms | 409 ms / 626 ms |
| 5k docs (24k chunks) | 38 ms / 52 ms | 440 ms / 585 ms |
| 51.8k docs (244k chunks) | 322 ms / 456 ms | 625 ms / 868 ms |

The cross-encoder costs about 400 ms per query on this CPU; set `VIDILEARN_RERANK=0` when latency matters more than the last +0.026 nDCG@10. Throughput at 5k docs: with `VIDILEARN_RERANK=0`, about 36 queries/s at concurrency 1, 10 and 50 (0 errors); with the default reranker, 2.3 queries/s at concurrency 1. Under concurrent load the default config sheds reranking (one rerank at a time, other queries keep RRF order), so it holds about 35 queries/s at concurrency 10 and 50 with p99 of 294 ms and 1.47 s; in that mode most queries get hybrid-only quality.

### Ingestion, startup and memory

| Metric | Value |
|:---|:---|
| `vidilearn ingest <dir>`, 500 docs (2,333 chunks) | 74.5 s (6.7 docs/s, ~1,880 chunks/min) |
| Same command again, files unchanged | 1.3 s (nothing re-embedded) |
| Index size | ~25 MB per 1k docs (SciFact) |
| `vidilearn --help` | 0.66 s |
| `import('vidilearn')` | 0.33 s, 176 MB RSS |
| RSS with embedder / embedder + reranker | 357 MB / 460 MB |
| MCP handshake / `search_memory` p50 | 0.67 s / 404 ms |
| 1,000 queries at concurrency 50 (default config, 996 shed to RRF order) | 35.9 queries/s, 0 errors, 1 slow query, RSS steady at ~650 MB |
| `npm audit --omit=dev` | 0 vulnerabilities |

### Known limitations

- CJK text without spaces is not matched by keyword search (SQLite `unicode61` tokenizer); vector search still finds it.
- YouTube subtitles and playlists need the `yt-dlp` binary; plain `ingest` falls back to oEmbed metadata and captions.
- SQLite queries run on the Node.js event loop, so one process does not get faster with more concurrent queries.

### Before and after: 2.0.3 → 3.0.0

Both versions were installed from npm tarballs into clean folders and measured on the same laptop with the same scripts, datasets and queries. "Reranker" means the default config; "no reranker" means `VIDILEARN_RERANK=0`.

**What was broken in 2.0.3 and is fixed in 3.0.0**

| Area | 2.0.3 (before) | 3.0.0 (after) |
|:---|:---|:---|
| Keyword (BM25) search | Words were AND-joined, so **298 of 300** SciFact queries got **0 keyword hits** (BM25 leg nDCG@10 0.007) | Quoted, OR-joined, stopword-aware queries; operators like `AND`/`NOT` no longer break search |
| Score cutoff | A fixed `0.015` cutoff silently dropped relevant results (Recall@100 0.726) | Cutoff removed (Recall@100 0.935) |
| Cross-encoder reranker | Every score was exactly **1.0** (softmax over a single-label model), so it never reordered anything | Raw logits (range about −11 to +9); +0.026 nDCG@10, p = 0.04 |
| Reranker under load | Requests queued behind each other; p99 up to 11 s at 10 concurrent users | One rerank at a time, others fall back to RRF order; p99 294 ms |
| Ingestion formats | 5 of 7 worked (web pages stored no text, YouTube failed) | 7 of 7 (text, Markdown, PDF, DOCX, web, RSS, YouTube) |
| RSS / GitHub ingest | RSS items stored twice; GitHub repo ingest always failed | Fixed |
| Re-ingesting a file | Duplicate document and full re-embed; a shared passage was dropped from the second document | Unchanged files skipped; changed files replaced atomically; shared passages kept in both |
| Path security | String-prefix root check, symlinks followed, `.ssh` / `.env` / private keys could be ingested and read back over MCP | Real-path containment, hidden and credential files refused, no file-existence oracle; 13 of 13 attack cases blocked |
| MCP server | Reported version `1.2.0`; 6 log lines on stdout broke JSON-RPC | Reports `3.0.0`; 0 non-protocol stdout lines |
| CommonJS `require('vidilearn')` | Failed (`ERR_REQUIRE_ASYNC_MODULE`) | Works |
| CLI exit codes | 5 failing commands exited with code 0 | All errors exit with code 1 |
| Tests | Jest suite did not start on Node 26 | 33 `node --test` regression tests, all passing |
| `npm audit --omit=dev` | 12 vulnerabilities (9 high, 3 moderate) | 0 |

**Retrieval quality, BEIR SciFact (5,183 docs, 300 queries)**

| Version | nDCG@10 | Recall@10 | Recall@100 | MRR@10 |
|:---|:---:|:---:|:---:|:---:|
| 2.0.3 | 0.636 | 0.721 | 0.726 | 0.613 |
| 3.0.0, no reranker | 0.688 | 0.836 | 0.935 | 0.651 |
| 3.0.0, reranker (default) | **0.714** | **0.849** | **0.935** | **0.680** |

Paired significance against 2.0.3 (10,000 bootstrap resamples, plus a paired t-test): reranker **+0.078** nDCG@10, 95% CI [+0.039, +0.118], p = 0.0002; no reranker **+0.052**, 95% CI [+0.017, +0.086], p = 0.003.

**Search latency, end to end (`limit=10`, p50 / p95, n = 300 queries)**

| Corpus | 2.0.3 | 3.0.0, no reranker | 3.0.0, reranker |
|:---|:---:|:---:|:---:|
| 1k docs | 114 / 215 ms | **16 / 23 ms** | 409 / 626 ms |
| 5k docs | 121 / 218 ms | **38 / 52 ms** | 440 / 585 ms |
| 51.8k docs | 385 / 541 ms | **322 / 456 ms** | 625 / 868 ms |

2.0.3 looked faster than 3.0.0 with the reranker only because its reranker did no useful work: the scores were all 1.0. In 3.0.0 the reranker really reorders results, which costs about 400 ms per query on this CPU.

**Throughput at 5k docs (queries/s, p99)**

| Concurrency | 2.0.3 | 3.0.0, no reranker | 3.0.0, reranker |
|:---|:---:|:---:|:---:|
| 1 | 8.4 q/s, p99 222 ms | **36.1 q/s, p99 43 ms** | 2.3 q/s, p99 684 ms |
| 10 | 29.8 q/s, p99 **6,426 ms** | 36.1 q/s, p99 318 ms | 34.6 q/s, p99 **294 ms** |
| 50 | 49.9 q/s, p99 1,015 ms* | 36.3 q/s, p99 1,452 ms | 34.7 q/s, p99 1,470 ms |

\* At concurrency 50, 2.0.3's circuit breaker was stuck open, so it skipped reranking and returned results without it. Its queries/s is not comparable for quality.

**Ingestion, startup and memory**

| Metric | 2.0.3 | 3.0.0 | Change |
|:---|:---:|:---:|:---:|
| `vidilearn ingest <dir>`, 500 docs | 164.6 s | **74.5 s** | 2.2× faster |
| Same folder again, unchanged | full re-ingest, duplicates | **1.3 s** | nothing re-embedded |
| `vidilearn --help` | 1.98 s | **0.66 s** | 3.0× faster |
| `import('vidilearn')` | 1.64 s, 426 MB RSS | **0.33 s, 176 MB RSS** | 5× faster, 2.4× smaller |
| RSS with embedder + reranker | 736 MB | **460 MB** | −276 MB |
| First search in a new process | 2.30 s | **1.43 s** | 1.6× faster |


---

## How it works

```
  Sources                    Index (one SQLite file)            Query
  ───────                    ───────────────────────            ─────
  Web pages, RSS             ┌──────────────────────┐   query ─► embed (MiniLM-L6)
  PDF, DOCX, Markdown  ──►   │ chunks + metadata    │                │
  Local folders, Git repos   │ FTS5 BM25 index      │ ◄── BM25 ──────┤
  YouTube transcripts        │ sqlite-vec (384-d)   │ ◄── vector ────┘
        │                    └──────────────────────┘          │
        ▼                                                      ▼
  chunk → embed in batches                         Reciprocal Rank Fusion (k = 60)
  (content-hash dedup, unchanged                               │
   files skipped, atomic re-ingest)                cross-encoder rerank of top 20
                                                   (load shedding under concurrency)
                                                               │
                                                     CLI · Node.js API · MCP
```

## Supported sources

| Source | Extractor | Notes |
|:---|:---|:---|
| Web pages and articles | `@mozilla/readability`, `jsdom`, `turndown` | Clean article text as Markdown; optional Playwright fallback for blocked or script-rendered pages |
| PDF | `pdf-parse` | Text layer only (no OCR) |
| Word (`.docx`) | `mammoth` | Converted to Markdown |
| Markdown and text | built in | Files and whole folders |
| RSS / Atom feeds | `rss-parser` | Each item ingested as a document |
| Git repositories | `git clone` | Cloned to a temporary folder, then ingested |
| YouTube | `youtube-transcript`, `yt-dlp-exec` | Captions and metadata; `yt-dlp` needed for subtitles and playlists |

---

## Installation

Requires **Node.js 22.22+, 24.15+ or 26+**.

vidilearn needs one dependency install script: **better-sqlite3** builds or downloads its native SQLite module. npm 12 blocks dependency install scripts unless you approve them, and a package cannot approve them for you, so pass the approval when you install:

```bash
# Global CLI
npm install -g --allow-scripts=better-sqlite3 vidilearn

# Inside a project
npm install vidilearn
npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3

# One-off run with npx (also the form to use in MCP client configs)
npx -y --allow-scripts=better-sqlite3 vidilearn --help
```

The other blocked scripts are not needed:
- `onnxruntime-node` only downloads optional CUDA libraries on Linux x64; the CPU runtime ships in the package.
- `protobufjs` only prints a version warning.
- `yt-dlp-exec` downloads an unpinned yt-dlp binary; see below.

If the native module is missing, vidilearn prints this fix instead of a stack trace, and `vidilearn doctor` lists every missing dependency.

**yt-dlp (optional).** YouTube subtitles, playlists, channels and search use [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation). Install it with `pipx install yt-dlp` or your package manager, or set `VIDILEARN_YTDLP_PATH`. vidilearn finds it on `PATH`. Plain `ingest` of a YouTube URL works without it: it uses captions and oEmbed metadata.

The two models (about 175 MB) download on first use into `~/.cache/vidilearn/models`; after that vidilearn works offline.

### Configuration

| Variable | Default | Purpose |
|:---|:---|:---|
| `VIDILEARN_HOME` | `~/.vidilearn` | Folder for the database, config and plugins |
| `VIDILEARN_DB_PATH` | `$VIDILEARN_HOME/vidilearn.db` | Database file |
| `VIDILEARN_MODEL_CACHE` | `~/.cache/vidilearn/models` | Model cache |
| `VIDILEARN_RERANK` | `1` | `0` turns off the cross-encoder (much lower latency on CPU) |
| `VIDILEARN_RERANK_POOL` | `20` | Candidates sent to the reranker per query |
| `VIDILEARN_RERANK_DTYPE` | `fp32` | `q8` uses the int8 reranker: nDCG@10 0.713 vs 0.714 on SciFact, faster on CPU |
| `VIDILEARN_RERANK_MODEL` | `Xenova/ms-marco-MiniLM-L-6-v2` | Any transformers.js cross-encoder |
| `VIDILEARN_RERANK_CONCURRENCY` | `1` | Reranks allowed at once; extra queries keep RRF order |
| `VIDILEARN_EMBED_BATCH` | `16` | Embedding batch size during ingestion |
| `VIDILEARN_OFFLINE` | unset | `1` never contacts the model hub |
| `VIDILEARN_ALLOWED_ROOTS` | current folder + home | Folders local ingestion may read (separated by `:`) |
| `VIDILEARN_ALLOW_HIDDEN` | unset | `1` allows hidden files and folders (`.ssh`, `.env`, … are refused by default) |
| `VIDILEARN_TELEMETRY` | unset | `0` stops recording embedding timings in the local database |
| `VIDILEARN_ALLOW_PRIVATE_URLS` | unset | `1` allows fetching loopback, private and link-local addresses (refused by default, see Security) |
| `VIDILEARN_MAX_FETCH_BYTES` | `10485760` | Largest web page or feed vidilearn will download (bytes) |
| `VIDILEARN_YTDLP_PATH` | found on `PATH` | yt-dlp executable for YouTube subtitles, playlists, channels and search |
| `VIDILEARN_BROWSER_PATH` | unset | Chromium executable for the optional Playwright fallback |
| `VIDILEARN_DEBUG` | unset | `1` writes debug events to stderr |

---

## Quick start

```bash
# 1. Ingest a folder, a file, a web page, an RSS feed, a Git repo or a YouTube video
vidilearn ingest ./docs
vidilearn ingest https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API
vidilearn ingest https://github.com/octocat/Hello-World

# 2. Search (always hybrid; --hybrid also prints the BM25, vector and fused scores)
vidilearn search "how does reciprocal rank fusion work" --limit 5
vidilearn search "how does reciprocal rank fusion work" --hybrid

# 3. Ask a question with a local Ollama model (optional)
vidilearn ask "What are the trade-offs of cross-encoder reranking?" --ollama
```

Running the same `ingest` again only processes files that changed.

---

## MCP server

vidilearn ships a Model Context Protocol server over stdio, so coding agents can search your local knowledge base while they work.

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "vidilearn": {
      "command": "npx",
      "args": ["-y", "--allow-scripts=better-sqlite3", "vidilearn", "mcp-server"]
    }
  }
}
```

**Cursor and other MCP clients:**

```json
{
  "name": "vidilearn",
  "command": "vidilearn",
  "args": ["mcp-server"]
}
```

| Tool | What it does |
|:---|:---|
| `search_memory` | Hybrid search (BM25 + vector + reranker) over indexed chunks |
| `retrieve_chunks` | Fetch the chunks of a document |
| `list_documents` | List indexed documents |
| `trace_chunk` | Show a chunk's source document and metadata |
| `summarize_document` | Summarize an indexed document |
| `get_transcript` | Fetch a YouTube transcript |
| `validate_retrieval` | Check retrieval results for a query |
| `audit_vectors` | Check stored vectors for integrity |

All logs go to stderr; stdout carries only JSON-RPC. Measured handshake: 0.67 s; `search_memory` p50: 404 ms (default config).

---

## Programmatic API

```javascript
import { ingestionService, embeddingService, dbService } from 'vidilearn';
// CommonJS also works: const { ingestionService } = require('vidilearn');

// Ingest a file, folder, web page, RSS feed, Git repo or YouTube URL
await ingestionService.ingest('./docs');

// Hybrid retrieval: pass the query text and its embedding
const question = 'How does reciprocal rank fusion work?';
const [{ embedding }] = await embeddingService.embed(question);
const results = await dbService.search(question, embedding, 5);

console.log(results.map(r => ({ title: r.title, score: r.score, rerankScore: r.rerankScore })));
```

---

## Command reference

Run `vidilearn <command> --help` for every option. Global flags: `--json`, `--debug`, `--ci`.

**Core**

| Command | Description |
|:---|:---|
| `ingest <target>` | Ingest a file, folder, RSS feed, Git repo or URL |
| `search <query>` | Hybrid search (`--limit <n>`, `--hybrid` to show scores, `--json`) |
| `ask <question>` | Retrieve context and optionally answer with a local Ollama model |
| `mcp-server` | Start the MCP server (stdio) |

**Content tools**

| Command | Description |
|:---|:---|
| `extract <url>`, `article <url>`, `metadata <url>` | Extract content and metadata from a URL |
| `transcript <url>`, `subtitles <url>` | YouTube transcript and subtitle metadata |
| `summarize <target>` | Summaries (bullet, thread, blog, notes, podcast recap) |
| `study <target>` | Flashcards, Cornell notes and quizzes; Anki and Obsidian export |
| `clips <url>` | Find highlight moments in a video transcript |
| `research <query>`, `fuse <topic>` | Compile Markdown reports from search results and memory |
| `graph` | Knowledge graph of stored entities (Mermaid) |
| `watch <channelUrl>`, `dataset <channelUrl>` | Follow a channel; build a JSON dataset from its transcripts |
| `template <type>` | Scaffold a project (`rag`, `podcast`, `youtube-course`, `newsletter`) |

Commands that write files (`extract`, `article`, `metadata`, `transcript`, `subtitles`, `fuse`, `dataset`, `graph`, `research`, `study`) write to the current folder by default, accept `-o, --output`, print the full path, and never overwrite an existing file or write into a non-empty folder unless you pass `--force`.

**Maintenance and diagnostics**

| Command | Description |
|:---|:---|
| `metrics` | Database size, document and chunk counts, memory |
| `doctor`, `audit`, `validate`, `inspect` | Health, duplicate, embedding and chunk checks |
| `trace <chunkId>` | Show where a chunk came from |
| `evaluate`, `benchmark` | Retrieval quality and embedding speed checks (`rag-test` is deprecated) |

---

## Security and privacy

- **Local only.** Documents, embeddings and indexes stay in a SQLite file on your disk. No API keys and no remote telemetry.
- **Path safety.** Local ingestion reads only inside the allowed folders (`VIDILEARN_ALLOWED_ROOTS`, default: current folder and home), resolves symlinks before checking, refuses hidden folders and credential files (`id_*`, `*.pem`, `*.key`, `credentials.json`, `service-account*.json`, …), and answers the same way for missing and forbidden paths.
- **No requests to private networks.** Web pages, feeds and the Playwright fallback refuse loopback, private, link-local (including the cloud metadata address 169.254.169.254), unique-local IPv6 and other reserved addresses. The address is checked at connection time, so DNS rebinding does not get around it, and every redirect is checked again. Browser sub-requests go through the same check. Downloads are capped at 10 MB and 5 redirects. Set `VIDILEARN_ALLOW_PRIVATE_URLS=1` to ingest an intranet page on purpose.
- **Honest requests.** Web, feed, oEmbed and yt-dlp requests identify themselves as `vidilearn/<version> (+https://github.com/Alfo-Tech-Lab/vidilearn)`, and TLS certificates are always verified.
- **Bounded load.** The reranker runs one query at a time by default; other queries return fused results instead of queueing, so latency stays bounded under concurrency.

Please report vulnerabilities as described in [SECURITY.md](https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/SECURITY.md).

---

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/CONTRIBUTING.md) before opening a pull request.

```bash
git clone https://github.com/Alfo-Tech-Lab/vidilearn.git
cd vidilearn
npm install
npm test   # node --test; downloads the models on first run
```

## License

[MIT](https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/LICENSE)
