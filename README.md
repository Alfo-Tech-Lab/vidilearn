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

- **Measured retrieval quality.** On BEIR SciFact, nDCG@10 **0.688** at `limit=10` (429 ms p50) and **0.714** at `limit=100` (976 ms p50), on a 2014 laptop CPU with no GPU. Quality depends on `limit`; see [Benchmarks](#benchmarks).
- **Hybrid search in one SQLite file.** FTS5 BM25 and `sqlite-vec` vector search fused with Reciprocal Rank Fusion (k = 60), then re-scored by a local cross-encoder.
- **Fast when you need it.** 36 ms p50 per query over 5k documents at `limit=10` with the reranker off (nDCG@10 0.673); the reranker adds about 390 ms for +0.014 nDCG@10 at that limit.
- **Built for agents.** A stdio MCP server exposes search and document tools to Claude Desktop, Cursor and other MCP clients; stdout carries only JSON-RPC.
- **Fully local.** Embeddings (`all-MiniLM-L6-v2`) and reranking (`ms-marco-MiniLM-L-6-v2`) run in-process. No API keys, no telemetry, works offline after the first model download.
- **Safe by default.** Local ingestion stays inside allowed folders (real paths, symlinks resolved) and refuses hidden and credential files, because MCP clients can read back anything that was ingested.

### What's new in 3.1.0

A security, install and honesty release; search results are unchanged from 3.0.1. Requests to private networks are refused (including yt-dlp), installs work on npm 10 and npm 12, simulated output is gone, and the benchmark numbers below now come from a script in this repo, with the `limit` each was measured at. See the [changelog](https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/CHANGELOG.md). Node.js 22.22 or newer is required.

---

## Benchmarks

Measured on 2026-12-24 on a 2014-class laptop: Intel i5-5300U (2 cores / 4 threads), 7.6 GiB RAM, **no GPU**, Node.js 26.15, with [`scripts/bench/scifact.mjs`](scripts/bench/scifact.mjs). Every number below comes from a raw JSON file in [`docs/benchmarks/raw/`](docs/benchmarks/raw/), and each row's quality and latency come from the **same run** (300 queries, run one at a time; per-query timings are in the JSON). Method and reproduction: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

`limit` is the number of results requested. It also sets how many candidates the reranker re-scores (`max(limit, 10)`, at most 20) and how far down the list Recall can reach, so quality must always be read together with its `limit`. The CLI and MCP default to `limit=5`, which reranks the same 10 candidates as `limit=10` (not measured separately).

### BEIR SciFact (5,183 docs, 24,404 chunks, 300 test queries)

| Config | `limit` | nDCG@10 | Recall@10 | Recall@100 | MRR@10 | Latency p50 / p95 | Raw |
|:---|:---:|:---:|:---:|:---:|:---:|:---:|:---|
| default (hybrid + reranker) | 10 | 0.688 | 0.786 | n/a (10 results) | 0.666 | 429 / 586 ms | [json](docs/benchmarks/raw/scifact_head_default_limit10.json) |
| `VIDILEARN_RERANK=0` | 10 | 0.673 | 0.786 | n/a (10 results) | 0.647 | 36 / 51 ms | [json](docs/benchmarks/raw/scifact_head_no_rerank_limit10.json) |
| default (hybrid + reranker) | 100 | **0.714** | **0.849** | **0.935** | **0.680** | 976 / 1,398 ms ¹ | [json](docs/benchmarks/raw/scifact_head_default_limit100.json) |
| `VIDILEARN_RERANK=0` | 100 | 0.688 | 0.836 | 0.935 | 0.651 | 74 / 97 ms | [json](docs/benchmarks/raw/scifact_head_no_rerank_limit100.json) |

Latency is per query, end to end: query embedding plus search (and reranking), warm models, cache cleared before each query. Every reranker run reranked all 300 queries (0 shed, 0 bypassed). For reference, the published BM25 baseline for SciFact is nDCG@10 0.665 (BEIR paper; not re-measured here).

¹ At `limit=100` some reranks take longer than the circuit breaker's 1.2 s "slow" threshold on this CPU. With the default threshold, three slow reranks in a row opened the breaker and 194 of 300 queries skipped reranking ([invalid run](docs/benchmarks/raw/scifact_head_default_limit100_INVALID_breaker_open.json), nDCG@10 0.682). This row was measured with `VIDILEARN_RERANK_SLOW_MS=60000`. The `limit=10` rows use the default threshold.

### Ingestion

Ingesting SciFact through the same path as `vidilearn ingest`: 5,183 documents (24,404 chunks) in 1,036 s, 5.0 documents/s, peak RSS 640 MB ([json](docs/benchmarks/raw/scifact_head_default.json), `ingest`).

`npm audit` (all dependencies and `--omit=dev`): 0 vulnerabilities on 2026-12-24.

Not measured with a script in this repo, so not listed here: other datasets, throughput under concurrent load, startup time and memory, and MCP timings.

### Known limitations

- CJK text without spaces is not matched by keyword search (SQLite `unicode61` tokenizer); vector search still finds it.
- YouTube subtitles and playlists need the `yt-dlp` binary; plain `ingest` falls back to oEmbed metadata and captions.
- SQLite queries run on the Node.js event loop, so one process does not get faster with more concurrent queries.
- On a slow CPU, `limit` above 10 can make reranks slow enough to open the reranker's circuit breaker (see ¹); raise `VIDILEARN_RERANK_SLOW_MS` if you use large limits.

### What 3.0.0 fixed in 2.0.3

Keyword search matched almost nothing (words were AND-joined); a fixed score cutoff dropped relevant results; the reranker scored every result 1.0, so it never reordered anything; concurrent requests queued behind the reranker; web pages stored no text and YouTube ingest failed; RSS items were stored twice and GitHub ingest always failed; re-ingesting duplicated documents; the folder check could be bypassed with symlinks and credential files could be read back over MCP; the MCP server wrote logs to stdout; `require('vidilearn')` failed; failing commands exited 0. Details in the [changelog](https://github.com/Alfo-Tech-Lab/vidilearn/blob/main/CHANGELOG.md). The 2.0.3 comparison figures published with 3.0.0 came from scripts outside this repo and are not repeated here.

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
   files skipped, atomic re-ingest)          cross-encoder rerank of the top 10-20
                                             (max(limit, 10), at most 20; load
                                              shedding under concurrency)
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
| `VIDILEARN_RERANK_POOL` | `20` | Upper bound on candidates sent to the reranker per query; the pool is `max(limit, 10)`, at most this |
| `VIDILEARN_RERANK_DTYPE` | `fp32` | `q8` uses the int8 cross-encoder (quality and speed not measured with the repo script) |
| `VIDILEARN_RERANK_MODEL` | `Xenova/ms-marco-MiniLM-L-6-v2` | Any transformers.js cross-encoder |
| `VIDILEARN_RERANK_CONCURRENCY` | `1` | Reranks allowed at once; extra queries keep RRF order |
| `VIDILEARN_RERANK_SLOW_MS` | `1200` | A rerank slower than this counts as a failure; three in a row turn reranking off for 30 s |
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

All logs go to stderr; stdout carries only JSON-RPC.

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
- **YouTube URLs only for yt-dlp.** yt-dlp fetches with its own client, so it only ever receives an `https` URL on an exact YouTube host (`youtube.com`, `www`/`m`/`music.youtube.com`, `youtu.be`); look-alike hosts, credentials in the URL, other ports and anything starting with `-` are refused, and the URL is passed after `--`.
- **No requests to private networks.** Web pages, feeds, `watch --webhook` and the Playwright fallback refuse loopback, private, link-local (including the cloud metadata address 169.254.169.254), unique-local IPv6 and other reserved addresses. The address is checked at connection time, so DNS rebinding does not get around it, and every redirect is checked again. Browser sub-requests go through the same check. Downloads are capped at 10 MB and 5 redirects. Set `VIDILEARN_ALLOW_PRIVATE_URLS=1` to ingest an intranet page on purpose.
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
