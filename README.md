<div align="center">

<h1 style="font-family: -apple-system, BlinkMacSystemFont, 'Inter', 'SF Pro Display', 'Segoe UI', Roboto, sans-serif; font-weight: 800; letter-spacing: -0.04em; font-size: 2.85em; margin-bottom: 0.1em; color: #0f172a;">
  Vidilearn
</h1>

<p style="font-family: 'JetBrains Mono', 'SFMono-Regular', Menlo, Monaco, Consolas, monospace; font-size: 0.9em; letter-spacing: 0.1em; text-transform: uppercase; color: #0284c7; font-weight: 600; margin-top: 0;">
  AI-Native Knowledge Ingestion &amp; Semantic Hybrid Retrieval Engine
</p>

[![npm version](https://img.shields.io/npm/v/vidilearn.svg?style=flat-square&color=0f172a)](https://www.npmjs.com/package/vidilearn)
[![npm downloads](https://img.shields.io/npm/dm/vidilearn.svg?style=flat-square&color=0f172a)](https://www.npmjs.com/package/vidilearn)
[![License: MIT](https://img.shields.io/badge/license-MIT-0f172a.svg?style=flat-square)](LICENSE)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22.22-0f172a.svg?style=flat-square)](package.json)
[![MCP Protocol](https://img.shields.io/badge/mcp-compatible-0f172a.svg?style=flat-square)](https://modelcontextprotocol.io/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-0f172a.svg?style=flat-square)](CONTRIBUTING.md)

<p align="center" style="font-family: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', sans-serif; font-size: 1.05em; line-height: 1.6; max-width: 780px; color: #334155;">
  Vidilearn is a production-grade, local-first knowledge retrieval engine designed for autonomous AI agents, coding environments, and developers. It ingests multi-modal documentation, web pages, and video transcripts into a unified SQLite database, with hybrid BM25 + vector search, optional cross-encoder reranking and zero external API dependencies.
</p>

<p align="center" style="font-family: 'JetBrains Mono', monospace; font-size: 0.85em; letter-spacing: 0.04em;">
  <a href="#key-capabilities">Capabilities</a> &bull;
  <a href="#architecture">Architecture</a> &bull;
  <a href="#quick-start">Quick Start</a> &bull;
  <a href="#model-context-protocol-mcp">MCP Server</a> &bull;
  <a href="#performance--scale">Benchmarks</a> &bull;
  <a href="#command-reference">CLI Reference</a>
</p>

</div>

---

## Key Capabilities

- **Native Vector Search**: Powered by `sqlite-vec` and `better-sqlite3` (exact KNN inside SQLite). Measured numbers are in [Performance](#performance--scale).
- **Hybrid Retrieval (RRF)**: Fuses Full-Text Search (`FTS5` BM25) with Approximate Nearest Neighbors (`ANN` vector search) using dynamic Reciprocal Rank Fusion.
- **Neural Reranker**: A local cross-encoder (`ms-marco-MiniLM-L-6-v2`) re-scores the top 20 fused candidates, with load shedding and a circuit breaker so it never stalls concurrent queries.
- **Native MCP Server**: Built on `@modelcontextprotocol/sdk` to serve live retrieval tools directly to AI coding agents (Claude Desktop, Cursor, Antigravity, OpenAI Codex).
- **Universal Ingestion**: Ingests YouTube transcripts, dynamic web pages, PDF documents, DOCX files, Markdown trees, and RSS feeds.
- **Offline & Privacy-First**: Zero cloud API keys required. All embeddings (`all-MiniLM-L6-v2`), parsing, and storage execute strictly within the local runtime environment.

---

## Architecture

```mermaid
flowchart TD
    subgraph Ingestion ["1. Universal Ingestion"]
        YT["YouTube Captions / yt-dlp"]
        DOC["PDFs / DOCX / Markdown"]
        WEB["Web URLs / RSS Feeds"]
    end

    subgraph Processing ["2. Chunking & Embeddings"]
        CH["Sliding Window Chunker"]
        EMB["HuggingFace Transformers: all-MiniLM-L6-v2"]
    end

    subgraph Storage ["3. Embedded Storage: SQLite"]
        FTS[("FTS5 Full-Text Index")]
        VEC[("sqlite-vec C++ Native Index")]
    end

    subgraph Retrieval ["4. Hybrid Retrieval Engine"]
        BM25["BM25 Keyword Scoring"]
        ANN["Cosine Similarity ANN"]
        RRF["Reciprocal Rank Fusion (RRF)"]
        RERANK["Cross-Encoder Reranker: ms-marco-MiniLM"]
    end

    subgraph Consumers ["5. AI Agents & Consumers"]
        MCP["Model Context Protocol (MCP)"]
        CLI["CLI Interface"]
        SYN["Local AI Synthesis: Ollama / Anki / Notes"]
    end

    Ingestion --> CH --> EMB
    EMB --> VEC
    CH --> FTS
    FTS --> BM25 --> RRF
    VEC --> ANN --> RRF
    RRF --> RERANK
    RERANK --> MCP
    RERANK --> CLI
    RERANK --> SYN
```

---

## Ingestion Support Matrix

| Source Type | Extractor Engine | Key Capabilities |
|:---|:---|:---|
| **YouTube Videos** | `youtube-transcript` / `yt-dlp-exec` | Timestamped captions, audio track fallback, chapter metadata |
| **Web Pages & Articles** | `@mozilla/readability` / `jsdom` / `turndown` | Clean readability extraction, ad removal, clean Markdown conversion |
| **PDF Documents** | `pdf-parse` | Multi-page text streaming, whitespace normalization, header stripping |
| **Word Documents** | `mammoth` | Structured `.docx` XML transformation to clean semantic Markdown |
| **RSS / Atom Feeds** | `rss-parser` | Feed item crawling, publication date tracking, bulk content ingestion |
| **Local Directories** | Recursive file scanner | Batch ingestion of code repositories, documentation directories, notes |

---

## Installation

Requires **Node.js 22.22+, 24.15+ or 26+**. Install globally via **npm**:

```bash
npm install -g vidilearn
```

Or execute directly without global installation using **npx**:

```bash
npx vidilearn --help
```

npm 11+ may block dependency install scripts. If `vidilearn` reports a missing native binding, approve and rebuild them:

```bash
npm install-scripts approve better-sqlite3 onnxruntime-node protobufjs
npm rebuild better-sqlite3 onnxruntime-node protobufjs
```

The two models (~175 MB) download on first use into `~/.cache/vidilearn/models` and then work offline.

### Configuration (environment variables)

| Variable | Default | Purpose |
|:---|:---|:---|
| `VIDILEARN_HOME` | `~/.vidilearn` | Folder for the database, config and plugins |
| `VIDILEARN_DB_PATH` | `$VIDILEARN_HOME/vidilearn.db` | Database file |
| `VIDILEARN_MODEL_CACHE` | `~/.cache/vidilearn/models` | Model cache |
| `VIDILEARN_RERANK` | `1` | `0` disables cross-encoder reranking (much lower latency on CPU) |
| `VIDILEARN_RERANK_POOL` | `20` | Candidates sent to the reranker per query |
| `VIDILEARN_RERANK_CONCURRENCY` | `1` | Concurrent reranks before extra queries keep RRF order |
| `VIDILEARN_EMBED_BATCH` | `16` | Embedding batch size during ingestion |
| `VIDILEARN_OFFLINE` | unset | `1` never contacts the model hub |
| `VIDILEARN_ALLOWED_ROOTS` | cwd + home | Folders local ingestion may read (separated by `:`) |
| `VIDILEARN_ALLOW_HIDDEN` | unset | `1` allows hidden files/folders (refused by default: `.ssh`, `.env`, …) |
| `VIDILEARN_DEBUG` | unset | `1` writes debug events to stderr |

---

## Quick Start

### 1. Ingest Knowledge
Ingest a technical YouTube lecture, article, or local documentation:

```bash
# Ingest YouTube video transcripts
vidilearn ingest https://www.youtube.com/watch?v=sal78ACtGTc

# Ingest an article or documentation page
vidilearn ingest https://developer.mozilla.org/en-US/docs/Web/API

# Ingest local Markdown or PDF folder
vidilearn ingest ./docs/architecture.pdf
```

### 2. Query with Hybrid Search
Search across all ingested materials with semantic hybrid retrieval:

```bash
vidilearn search "agentic workflows and tool-calling patterns" --hybrid
```

### 3. Generate Study Notes & Flashcards
Synthesize Cornell notes, flashcards (Anki TSV), and Obsidian markdown:

```bash
vidilearn study https://www.youtube.com/watch?v=sal78ACtGTc
```

### 4. Extract Hook Timestamps & Clips
Detect high-density segments and pivotal topic transitions:

```bash
vidilearn clips https://www.youtube.com/watch?v=sal78ACtGTc
```

---

## Model Context Protocol (MCP)

Vidilearn includes a native **Model Context Protocol (MCP)** server over `stdio`, allowing coding assistants to query your local knowledge base during generation.

### Claude Desktop Configuration
Add Vidilearn to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "vidilearn": {
      "command": "npx",
      "args": ["-y", "vidilearn", "mcp-server"]
    }
  }
}
```

### Cursor / Antigravity / AI Agent Configuration
Add to your agent settings or MCP manifest:

```json
{
  "name": "vidilearn",
  "command": "vidilearn",
  "args": ["mcp-server"]
}
```

#### Exposed MCP Tools:
- `search_memory`: Hybrid search (BM25 + vector + reranker) over indexed chunks.
- `retrieve_chunks`: Fetch chunks of a document.
- `list_documents`: List indexed documents.
- `trace_chunk`: Show a chunk's source document and metadata.
- `summarize_document`: Summarize an indexed document.
- `get_transcript`: Fetch a YouTube transcript.
- `validate_retrieval`: Check retrieval results for a query.
- `audit_vectors`: Check stored vectors for integrity.

All server logs go to stderr; stdout carries only JSON-RPC.

---

## Performance & Scale

Measured on a 2014-class laptop CPU (Intel i5-5300U, 2 cores / 4 threads, 7.6 GiB RAM, **no GPU**), Node 26, `vidilearn` 3.0.0. Every number comes from a reproducible script with raw JSON output; latency percentiles use n = 300 distinct queries.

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

### Retrieval quality (BEIR, shipped `dbService.search`)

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
- YouTube subtitles/playlists need the `yt-dlp` binary; plain `ingest` falls back to oEmbed metadata + captions.
- SQLite queries run on the Node event loop, so throughput does not grow with concurrency on a single process.

---

## Command Reference

| Command | Arguments / Flags | Description |
|:---|:---|:---|
| `vidilearn ingest` | `<target>` | Ingest YouTube URL, web article, PDF, DOCX, or directory |
| `vidilearn search` | `<query> [--hybrid] [--limit <n>]` | Hybrid FTS5 + `sqlite-vec` query with RRF ranking |
| `vidilearn study` | `<target> [--format <tsv\|md>]` | Export Cornell notes, flashcards, and quizzes |
| `vidilearn clips` | `<url>` | Identify top pacing and hook clip timestamps with deep links |
| `vidilearn summarize`| `<target> [--type <blog\|thread>]` | Summarize content using local Ollama models |
| `vidilearn graph` | `[--output <file>]` | Generate knowledge graph Mermaid diagram of entities |
| `vidilearn doctor` | None | Run database integrity checks, corruptions, and schema audits |
| `vidilearn audit` | None | Verify chunk hashes and duplicate detection metrics |
| `vidilearn evaluate`| None | Test retrieval precision, recall, and cross-domain separation |
| `vidilearn trace` | `<chunk-id>` | Trace chunk source text, document origin, and metadata |
| `vidilearn metrics` | None | Display physical DB file size, chunk counts, and memory usage |
| `vidilearn mcp-server`| None | Start stdio Model Context Protocol (MCP) server |

---

## Programmatic API

Vidilearn can be imported directly into Node.js / TypeScript applications:

```javascript
import { ingestionService, embeddingService, dbService } from 'vidilearn';
// CommonJS works too: const { ingestionService } = require('vidilearn');

// 1. Ingest a file, folder, web page, RSS feed or YouTube URL
await ingestionService.ingest('./docs');

// 2. Hybrid retrieval: pass the query text and its embedding
const question = 'How does reciprocal rank fusion work?';
const [{ embedding }] = await embeddingService.embed(question);
const results = await dbService.search(question, embedding, 5);

console.log(results.map(r => ({ title: r.title, score: r.score, rerankScore: r.rerankScore })));
```

---

## Security & Privacy

- **Zero Remote Telemetry**: Vidilearn sends zero tracking, analytics, or behavioral telemetry.
- **Local Storage**: All vector embeddings and indexes remain in a local SQLite file on your disk.
- **Path Safety**: Local ingestion only reads inside the current and home directories (real paths, symlinks resolved) and refuses hidden folders and credential files, since ingested text can be read back by MCP clients.
- **No API Keys Needed**: Does not require OpenAI, Anthropic, or external embedding API keys to operate.
- **Memory-Safe Concurrency**: Features built-in LRU caching and single-flight request coalescing to prevent thundering herd locks on Node.js worker threads.

---

## Contributing

Contributions are warmly welcomed. Please read our [CONTRIBUTING.md](CONTRIBUTING.md) guide and code of conduct before opening pull requests.

```bash
# Clone the repository
git clone https://github.com/Alfo-Tech-Lab/vidilearn.git

# Install dependencies
npm install

# Run tests (node --test; downloads the models on first run)
npm test
```

---

## License

Distributed under the **MIT License**. See [LICENSE](LICENSE) for more information.
