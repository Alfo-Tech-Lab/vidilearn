import Database from 'better-sqlite3';
import { isNativeBindingError, nativeBindingError } from './deps.js';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import * as sqliteVec from 'sqlite-vec';
import { configService } from './config.js';
import { rerankerService } from './reranker.js';
import { searchCache } from './cache.js';
import { performanceMonitor } from './monitoring.js';

// VIDILEARN_DB_PATH (file) or VIDILEARN_HOME (directory) override the default ~/.vidilearn/vidilearn.db
const DB_DIR = process.env.VIDILEARN_HOME || path.join(os.homedir(), '.vidilearn');
export const DB_PATH = process.env.VIDILEARN_DB_PATH || path.join(DB_DIR, 'vidilearn.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// Number of fused candidates the cross-encoder re-scores. Independent of `limit` since 3.2
// (before, the pool was min(max(limit, 10), 20), so asking for fewer results also reranked fewer
// candidates and lowered quality). Chosen on the SciFact train split; see docs/BENCHMARKS.md.
// Train result (809 queries): pool 30 is the smallest within 0.005 nDCG@10 of pool 40.
const DEFAULT_RERANK_POOL = 30;
function rerankPoolSize() {
  const n = Number(process.env.VIDILEARN_RERANK_POOL || DEFAULT_RERANK_POOL);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_RERANK_POOL;
}
// Group results by document (best chunk per document) unless VIDILEARN_GROUP_BY_DOCUMENT=0.
// Vector size of the index, from the embedding config (embedding.dimensions, default 384 for
// all-MiniLM-L6-v2). An existing index keeps the size it was created with.
function embeddingDimensions() {
  const n = Number(configService.get('embedding.dimensions'));
  return Number.isInteger(n) && n > 0 ? n : 384;
}
// Candidate depth floor. 100 gives 400 FTS and 600 vector candidates, the depths 3.1.0 used at
// limit=100 (its best-scoring setting), now for every limit up to 100. Even grouped, 100 documents
// need about 155 fused chunks on SciFact (10 chunks cover about 6.5 documents).
const CANDIDATE_DEPTH_FLOOR = 100;
// sqlite-vec refuses a KNN query with k above 4096.
const SQLITE_VEC_MAX_K = 4096;
/**
 * Grouping default for the user-facing searches (`vidilearn search`, MCP `search_memory`),
 * chosen on SciFact train queries (scripts/bench/choose-defaults.mjs). VIDILEARN_GROUP_BY_DOCUMENT
 * overrides it. Searching inside one document (documentId) is never grouped by default.
 * The library calls dbService.search()/searchDetailed() stay ungrouped unless asked, as before.
 */
export function searchGroupingDefault({ documentId = null } = {}) {
  if (documentId !== null && documentId !== undefined) return false;
  const env = process.env.VIDILEARN_GROUP_BY_DOCUMENT;
  if (env === '0' || env === '1') return env === '1';
  return GROUP_BY_DOCUMENT_DEFAULT;
}
// Chosen on SciFact train: grouped nDCG@10 at limit 10 was 0.7266 vs 0.7193 ungrouped (pool 30).
const GROUP_BY_DOCUMENT_DEFAULT = true;
const MAX_FTS_TERMS = 32;

/**
 * Turn free text into a safe FTS5 MATCH expression.
 * - Unicode-aware tokens (keeps CJK, accents, digits), not ASCII-only.
 * - Each term is double-quoted, so FTS5 operators (AND/OR/NOT/NEAR, *, :, parentheses) in user
 *   input are treated as literal words instead of raising syntax errors.
 * - Terms are OR-joined: BM25 ranks documents matching more/rarer terms higher. An implicit AND
 *   returns nothing for most natural-language questions.
 */
// Very common English words match most rows; with OR semantics they make FTS5 score nearly the
// whole table (slow on large corpora) while adding almost nothing to BM25 ranking.
const FTS_STOPWORDS = new Set(('a an and are as at be but by can do does for from has have how i if in into is it its ' +
  'of on or so such than that the their then there these they this to was were what when where which who why will ' +
  'with you your we our not no').split(' '));

export function buildFtsQuery(query) {
  if (!query) return '';
  const all = query.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) || [];
  const content = all.filter(t => !FTS_STOPWORDS.has(t.toLowerCase()));
  // Keep stopwords only when the query has nothing else (e.g. "to be or not to be").
  const tokens = content.length > 0 ? content : all;
  const seen = new Set();
  const terms = [];
  for (const t of tokens) {
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(`"${t.replace(/"/g, '""')}"`);
    if (terms.length >= MAX_FTS_TERMS) break;
  }
  return terms.join(' OR ');
}

// Chunk metadata is stored as JSON text. A row with invalid JSON (see `audit`) must not make
// every search throw, so it is returned as an empty object.
function parseChunkMetadata(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

class DBService {
  constructor() {
    try {
      this.db = new Database(DB_PATH);
    } catch (err) {
      // npm 12 blocks better-sqlite3's build script unless it is approved: say so, with the fix.
      if (isNativeBindingError(err)) throw nativeBindingError(err);
      throw err;
    }
    
    // SQLite performance tuning
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('mmap_size = 268435456'); // 256MB Memory-mapped I/O
    this.db.pragma('temp_store = MEMORY');    // Store temp tables in RAM
    this.db.pragma('cache_size = -64000');    // 64MB Page cache
    this.db.pragma('page_size = 4096');       // 4KB block size alignment
    
    // Map of queryKey -> Promise for Request Coalescing (Single Flight)
    this.inProgressSearches = new Map();

    // Load sqlite-vec loadable extension
    this.db.loadExtension(sqliteVec.getLoadablePath());
    
    this.init();
  }

  init() {
    // Enable foreign keys
    this.db.pragma('foreign_keys = ON');

    try {
      this.db.exec("ALTER TABLE chunks ADD COLUMN chunk_uuid TEXT UNIQUE");
    } catch(e) {}
    try {
      this.db.exec("ALTER TABLE chunks ADD COLUMN hash TEXT UNIQUE");
    } catch(e) {}

    // Create tables
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        url TEXT,
        source_type TEXT NOT NULL,
        metadata TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chunk_uuid TEXT UNIQUE,
        document_id INTEGER,
        text TEXT NOT NULL,
        embedding BLOB NOT NULL,
        chunk_index INTEGER NOT NULL,
        hash TEXT UNIQUE,
        metadata TEXT,
        FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
      );

      -- FTS5 table for hybrid keyword search
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text,
        content='chunks',
        content_rowid='id'
      );

      -- sqlite-vec virtual table for ANN vector indexing
      CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
        embedding float[${embeddingDimensions()}]
      );

      CREATE TABLE IF NOT EXISTS extraction_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_url TEXT,
        started_at DATETIME,
        completed_at DATETIME,
        status TEXT,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS embeddings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chunk_id INTEGER,
        model TEXT,
        dimensions INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation TEXT,
        latency_ms INTEGER,
        ram_usage_mb INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS retrieval_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        query TEXT,
        chunk_id TEXT,
        similarity REAL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS chunk_hashes (
        chunk_id TEXT UNIQUE,
        hash TEXT UNIQUE
      );

      -- Lookups used on every ingest (url upsert, whole-document duplicate check)
      CREATE INDEX IF NOT EXISTS idx_documents_url ON documents(url);
      CREATE INDEX IF NOT EXISTS idx_documents_content_hash ON documents(json_extract(metadata, '$.contentHash'));
      CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON chunks(document_id);
    `);

    // Create triggers to keep FTS and sqlite-vec in sync
    try {
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
          INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
        END;

        CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
          INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.id, old.text);
        END;

        CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
          INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.id, old.text);
          INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
        END;

        -- Trigger to delete from vec_chunks automatically when chunk is deleted
        CREATE TRIGGER IF NOT EXISTS chunks_bd BEFORE DELETE ON chunks BEGIN
          DELETE FROM vec_chunks WHERE rowid = old.id;
        END;
      `);
    } catch (e) {
      // Triggers might already exist
    }

    // Backfill any missing embeddings into vec_chunks virtual table
    try {
      const missing = this.db.prepare(`
        SELECT id, embedding FROM chunks
        WHERE id NOT IN (SELECT rowid FROM vec_chunks)
      `).all();

      if (missing.length > 0) {
        console.error(`Backfilling ${missing.length} existing chunk embeddings into sqlite-vec virtual table...`);
        const insertVec = this.db.prepare('INSERT INTO vec_chunks(rowid, embedding) VALUES(?, ?)');
        const backfillTransaction = this.db.transaction((rows) => {
          for (const row of rows) {
            insertVec.run(BigInt(row.id), row.embedding);
          }
        });
        backfillTransaction(missing);
        console.error('sqlite-vec backfill complete!');
      }
    } catch (err) {
      console.warn("Could not check or backfill sqlite-vec table:", err.message);
    }
  }

  // Normalize vectors once at storage / query time to make Euclidean Distance == Cosine Similarity
  normalizeVector(vec) {
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    if (norm === 0) return new Float32Array(vec.length);
    norm = Math.sqrt(norm);
    
    const normalized = new Float32Array(vec.length);
    for (let i = 0; i < vec.length; i++) normalized[i] = vec[i] / norm;
    return normalized;
  }

  getDocumentByUrl(url) {
    if (!url) return null;
    const row = this.db.prepare('SELECT * FROM documents WHERE url = ? ORDER BY id LIMIT 1').get(url);
    return row ? { ...row, metadata: JSON.parse(row.metadata || '{}') } : null;
  }

  /** Another document (different url/path) whose full text has this sha256, or null. */
  findDocumentByContentHash(contentHash, excludeUrl = null) {
    if (!contentHash) return null;
    return this.db.prepare(`
      SELECT id, title, url FROM documents
      WHERE json_extract(metadata, '$.contentHash') = ? AND (? IS NULL OR url IS NOT ?)
      ORDER BY id LIMIT 1
    `).get(contentHash, excludeUrl, excludeUrl) || null;
  }

  /** Stored chunk embeddings of one document keyed by chunk text (to reuse on re-ingest). */
  getChunkEmbeddingsForDocument(documentId) {
    const map = new Map();
    for (const row of this.db.prepare('SELECT text, embedding FROM chunks WHERE document_id = ?').all(documentId)) {
      const buf = row.embedding;
      map.set(row.text, new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
    }
    return map;
  }

  /**
   * Atomically create or replace a document and all of its chunks. Embeddings are computed by
   * the caller BEFORE this runs, so a failure while embedding never touches the stored version.
   * chunks: [{ text, embedding }] in order. Returns { id, chunksCount }.
   */
  writeDocument({ existingId = null, title, url, sourceType, metadata = {}, chunks = [] }) {
    const tx = this.db.transaction(() => {
      let docId = existingId;
      if (docId) {
        this.db.prepare('DELETE FROM chunks WHERE document_id = ?').run(docId);
        this.db.prepare('UPDATE documents SET title = ?, source_type = ?, metadata = ? WHERE id = ?')
          .run(title, sourceType, JSON.stringify(metadata), docId);
      } else {
        docId = this.insertDocument(title, url, sourceType, metadata);
      }
      let stored = 0;
      chunks.forEach((c, i) => {
        if (this.insertChunk(docId, c.text, c.embedding, i, c.metadata || {}, { returnInserted: true })) stored++;
      });
      return { id: docId, chunksCount: stored };
    });
    const result = tx();
    this._cacheDirty = true;
    return result;
  }

  /** Insert-or-refresh by url (kept for API compatibility; prefer writeDocument). */
  upsertDocument(title, url, sourceType, metadata = {}) {
    const existing = this.getDocumentByUrl(url);
    if (!existing) return this.insertDocument(title, url, sourceType, metadata);
    return this.writeDocument({ existingId: existing.id, title, url, sourceType, metadata }).id;
  }

  deleteDocument(id) {
    const changes = this.db.prepare('DELETE FROM documents WHERE id = ?').run(id).changes;
    this._cacheDirty = true;
    return changes;
  }

  countChunksForDocument(id) {
    return this.db.prepare('SELECT count(*) AS n FROM chunks WHERE document_id = ?').get(id).n;
  }

  hashText(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
  }

  // Chunk identity is per document: the same passage in two documents is stored for both, so
  // each document stays complete and search results attribute it to every source.
  chunkHash(documentId, text) {
    return crypto.createHash('sha256').update(`${documentId}\u0000${text}`).digest('hex');
  }

  /** Run fn inside one SQLite transaction (much faster bulk inserts). */
  transaction(fn) {
    return this.db.transaction(fn)();
  }

  insertDocument(title, url, sourceType, metadata = {}) {
    const stmt = this.db.prepare(`
      INSERT INTO documents (title, url, source_type, metadata)
      VALUES (?, ?, ?, ?)
    `);
    const info = stmt.run(title, url, sourceType, JSON.stringify(metadata));
    return info.lastInsertRowid;
  }

  insertChunk(documentId, text, embedding, chunkIndex, metadata = {}, { returnInserted = false } = {}) {
    const hash = this.chunkHash(documentId, text);

    // Same passage twice in one document is stored once (silent: stdout is the MCP channel)
    const existing = this.db.prepare("SELECT id FROM chunks WHERE hash = ?").get(hash);
    if (existing) {
      return returnInserted ? null : existing.id;
    }
    this._cacheDirty = true;

    const uuid = crypto.randomUUID();
    const stmt = this.db.prepare(`
      INSERT INTO chunks (chunk_uuid, document_id, text, embedding, chunk_index, hash, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    
    // Normalize vector to ensure Euclidean distance is aligned to Cosine Similarity
    const normalized = this.normalizeVector(embedding);
    const buffer = Buffer.from(normalized.buffer);
    const info = stmt.run(uuid, documentId, text, buffer, chunkIndex, hash, JSON.stringify(metadata));
    const newChunkId = info.lastInsertRowid;

    try {
      this.db.prepare("INSERT INTO chunk_hashes (chunk_id, hash) VALUES (?, ?)").run(uuid, hash);
    } catch (e) {}

    // Index vector in sqlite-vec using BigInt for rowid compatibility
    try {
      this.db.prepare("INSERT INTO vec_chunks(rowid, embedding) VALUES(?, ?)").run(BigInt(newChunkId), buffer);
    } catch (err) {
      console.warn("Failed to index vector in sqlite-vec:", err.message);
    }

    return returnInserted ? { id: newChunkId } : newChunkId;
  }

  deleteDocumentByUrl(url) {
    const stmt = this.db.prepare('DELETE FROM documents WHERE url = ?');
    const changes = stmt.run(url).changes;
    this._cacheDirty = true;
    return changes;
  }

  getAllDocuments() {
    const stmt = this.db.prepare('SELECT * FROM documents ORDER BY created_at DESC');
    return stmt.all().map(doc => ({
      ...doc,
      metadata: JSON.parse(doc.metadata || '{}')
    }));
  }

  // Fallback Cosine Similarity
  cosineSimilarity(vecA, vecB) {
    let dotProduct = 0.0;
    let normA = 0.0;
    let normB = 0.0;
    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /** Hybrid search; returns the result array (see searchDetailed for rerank status and options). */
  async search(query, queryEmbedding = null, limit = 10, options = {}) {
    const { results, rerank } = await this.searchDetailed(query, queryEmbedding, limit, options);
    // Also available on the array, for callers that only use search().
    Object.defineProperty(results, 'rerank', { value: rerank, enumerable: false, configurable: true });
    return results;
  }

  /**
   * Hybrid search: FTS5 + sqlite-vec, fused with RRF, head re-scored by the cross-encoder.
   * options:
   *   groupByDocument  one result per document (its best chunk); default false (see searchGroupingDefault)
   *   sourceType       only documents of this source type
   *   documentId       only chunks of this document
   *   offset           skip this many results (pagination)
   * Returns { results, rerank: { reranked, reason, pool, ms }, groupByDocument }. reranked is false (with a reason)
   * whenever the cross-encoder did not run, so callers can tell results kept RRF order.
   */
  async searchDetailed(query, queryEmbedding = null, limit = 10, options = {}) {
    const startTime = performance.now();
    const sourceType = options.sourceType ?? null;
    const documentId = options.documentId ?? null;
    const groupByDocument = options.groupByDocument ?? false;
    const offset = Math.max(0, Number(options.offset) || 0);
    const pool = rerankPoolSize();
    const want = limit + offset;
    const filtered = sourceType !== null || documentId !== null;
    const cacheOptions = { hasEmbedding: !!queryEmbedding, limit, groupByDocument, sourceType, documentId, offset, pool };

    // Writes only mark the cache dirty (cheap); it is cleared once before the next search.
    if (this._cacheDirty) {
      searchCache.clear();
      this._cacheDirty = false;
    }

    // 1. Check Query Cache (Instant <1ms response)
    const cached = searchCache.get(query, cacheOptions);
    if (cached) {
      const duration = performance.now() - startTime;
      performanceMonitor.recordSearch(query, duration, cached.results.results.length, 'cache');
      return cached.results;
    }

    // 2. Request Coalescing (Single Flight) to prevent Cache Stampedes under concurrent spikes
    const coalescingKey = `search:${query}:${JSON.stringify(cacheOptions)}`;
    if (this.inProgressSearches.has(coalescingKey)) {
      const out = await this.inProgressSearches.get(coalescingKey);
      const duration = performance.now() - startTime;
      performanceMonitor.recordSearch(query, duration, out.results.length, 'coalesced');
      return out;
    }

    // Create the search execution promise
    const searchPromise = (async () => {
      // Candidate depth: FTS contributes depth*4 chunks and the vector index depth*6 to the fusion.
      // It is the same for every limit up to 100 (and with or without grouping), so a smaller limit
      // only truncates the ranked list: the top 10 at limit 10 are the top 10 at limit 100.
      const depth = Math.max(CANDIDATE_DEPTH_FLOOR, want);
      const ftsK = depth * 4;
      const denseK = Math.min(SQLITE_VEC_MAX_K, depth * 6);
      const filterSql = `${sourceType !== null ? ' AND d.source_type = @sourceType' : ''}${documentId !== null ? ' AND c.document_id = @documentId' : ''}`;
      const filterParams = { ...(sourceType !== null ? { sourceType } : {}), ...(documentId !== null ? { documentId } : {}) };
      let ftsResults = [];
      if (query && query.trim().length > 0) {
        try {
          const cleanQuery = buildFtsQuery(query);
          if (cleanQuery.length > 0) {
            const stmt = this.db.prepare(`
              SELECT c.id, c.document_id, c.text, c.chunk_index, c.metadata, d.title, d.url, d.source_type, fts.rank
              FROM chunks_fts fts
              JOIN chunks c ON c.id = fts.rowid
              JOIN documents d ON d.id = c.document_id
              WHERE chunks_fts MATCH @q${filterSql}
              ORDER BY rank LIMIT @k
            `);
            ftsResults = stmt.all({ q: cleanQuery, k: ftsK, ...filterParams });
          }
        } catch (err) {
          console.error("FTS search error:", err.message);
        }
      }

      // Get dense candidates using sqlite-vec ANN search
      let denseResults = [];
      if (queryEmbedding) {
        try {
          const normalized = this.normalizeVector(queryEmbedding);
          const queryBuf = Buffer.from(normalized.buffer);
          if (filtered) {
            // Exact distances over the filtered chunks: an ANN top-k followed by a filter could
            // return nothing for a small document or source type.
            denseResults = this.db.prepare(`
              SELECT c.id, c.document_id, c.text, c.chunk_index, c.metadata, d.title, d.url, d.source_type,
                     vec_distance_l2(v.embedding, @v) AS distance
              FROM vec_chunks v
              JOIN chunks c ON c.id = v.rowid
              JOIN documents d ON d.id = c.document_id
              WHERE 1 = 1${filterSql}
              ORDER BY distance LIMIT @k
            `).all({ v: queryBuf, k: denseK, ...filterParams });
          } else {
            denseResults = this.db.prepare(`
              SELECT c.id, c.document_id, c.text, c.chunk_index, c.metadata, d.title, d.url, d.source_type, v.distance
              FROM vec_chunks v
              JOIN chunks c ON c.id = v.rowid
              JOIN documents d ON d.id = c.document_id
              WHERE v.embedding MATCH ? AND k = ?
            `).all(queryBuf, denseK);
          }
        } catch (err) {
          console.error("sqlite-vec search error:", err.message);
        }
      }

      const scored = new Map();
      const RRF_CONSTANT = 60;

      // Map FTS ranks
      const ftsRanks = new Map();
      ftsResults.forEach((r, idx) => {
        ftsRanks.set(r.id, { rank: idx + 1, data: r });
      });

      // Map Semantic ranks from sqlite-vec distance
      denseResults.sort((a, b) => a.distance - b.distance);
      const semanticRanks = new Map();
      denseResults.forEach((r, idx) => {
        semanticRanks.set(r.id, { 
          rank: idx + 1, 
          similarity: Math.max(-1.0, Math.min(1.0, 1.0 - (r.distance * r.distance) / 2.0)),
          data: r
        });
      });

      // Merge using Reciprocal Rank Fusion (RRF)
      const allIds = new Set([...ftsRanks.keys(), ...semanticRanks.keys()]);
      
      let queryType = "general";
      if (query && query.match(/^[A-Z0-9_-]+$/)) queryType = "code-heavy";
      else if (query && (query.includes('"') || query.includes("'"))) queryType = "exact-heavy";

      const ftsWeight = queryType === "code-heavy" || queryType === "exact-heavy" ? 1.5 : 1.0;
      const semanticWeight = queryType === "exact-heavy" ? 0.5 : 1.0;

      allIds.forEach(id => {
        const ftsItem = ftsRanks.get(id);
        const semItem = semanticRanks.get(id);

        const r_fts = ftsItem ? ftsItem.rank : Infinity;
        const r_vec = semItem ? semItem.rank : Infinity;

        const ftsScore = r_fts === Infinity ? 0 : (1 / (RRF_CONSTANT + r_fts)) * ftsWeight;
        const vecScore = r_vec === Infinity ? 0 : (1 / (RRF_CONSTANT + r_vec)) * semanticWeight;

        const rrfScore = ftsScore + vecScore;
        const rawData = ftsItem ? ftsItem.data : (semItem ? semItem.data : null);
        if (!rawData) return;

        scored.set(id, {
          id,
          document_id: rawData.document_id,
          text: rawData.text,
          chunk_index: rawData.chunk_index,
          metadata: parseChunkMetadata(rawData.metadata),
          title: rawData.title,
          url: rawData.url,
          source_type: rawData.source_type,
          ftsScore,
          semanticScore: semItem ? semItem.similarity : 0,
          score: rrfScore
        });
      });

      // Cross-encoder reranking of the head of the RRF list (a fixed number of chunks, whatever the
      // limit). The tail keeps RRF order, so limit=100 still returns up to 100 results.
      const fused = Array.from(scored.values()).sort((a, b) => b.score - a.score);
      const head = fused.slice(0, pool);
      const tail = fused.slice(pool);

      // Vector-only calls (no query text) have nothing for a cross-encoder to compare against.
      const rr = query && query.trim()
        ? await rerankerService.rerankDetailed(query, head, head.length)
        : { results: head, reranked: false, reason: 'no_query_text', ms: 0 };

      // No score threshold: RRF scores are rank-based (1/(60+r)), so a fixed cutoff silently drops
      // results by position. Results keep their RRF score in `score`; `rerankScore` is added when
      // the cross-encoder ran.
      let ordered = [...rr.results, ...tail];
      if (groupByDocument) {
        const seen = new Set();
        ordered = ordered.filter((r) => (seen.has(r.document_id) ? false : (seen.add(r.document_id), true)));
      }
      const out = {
        results: ordered.slice(offset, offset + limit),
        rerank: { reranked: rr.reranked, reason: rr.reason, pool: head.length, ms: rr.ms },
        groupByDocument,
      };

      // Cache, except a transient fallback: the next identical query should get reranked results.
      if (!['busy', 'circuit_open', 'error', 'model_unavailable'].includes(rr.reason)) searchCache.set(query, cacheOptions, out);
      return out;
    })();

    // Register query in progress
    this.inProgressSearches.set(coalescingKey, searchPromise);

    try {
      const out = await searchPromise;
      const duration = performance.now() - startTime;
      performanceMonitor.recordSearch(query, duration, out.results.length, 'live');
      return out;
    } finally {
      // Remove promise from progress map once executed
      this.inProgressSearches.delete(coalescingKey);
    }
  }

  insertExtractionRun(sourceUrl, startedAt, completedAt, status, errorMessage) {
    const stmt = this.db.prepare(`
      INSERT INTO extraction_runs (source_url, started_at, completed_at, status, error_message)
      VALUES (?, ?, ?, ?, ?)
    `);
    const info = stmt.run(sourceUrl, startedAt, completedAt, status, errorMessage);
    return info.lastInsertRowid;
  }

  insertEmbedding(chunkId, model, dimensions) {
    const stmt = this.db.prepare(`
      INSERT INTO embeddings (chunk_id, model, dimensions)
      VALUES (?, ?, ?)
    `);
    const info = stmt.run(chunkId, model, dimensions);
    return info.lastInsertRowid;
  }

  insertTelemetry(operation, latencyMs, ramUsageMb) {
    const stmt = this.db.prepare(`
      INSERT INTO telemetry (operation, latency_ms, ram_usage_mb)
      VALUES (?, ?, ?)
    `);
    const info = stmt.run(operation, latencyMs, ramUsageMb);
    return info.lastInsertRowid;
  }

  /**
   * Metadata integrity, all computed from the database:
   * - invalidDocumentMetadata / invalidChunkMetadata: metadata that is not valid JSON;
   * - orphanChunks: chunks whose document no longer exists (possible in databases written with
   *   foreign keys off).
   */
  getMetadataIntegrity() {
    const invalidDocumentMetadata = this.db.prepare("SELECT count(*) AS n FROM documents WHERE metadata IS NOT NULL AND json_valid(metadata) = 0").get().n;
    const invalidChunkMetadata = this.db.prepare("SELECT count(*) AS n FROM chunks WHERE metadata IS NOT NULL AND json_valid(metadata) = 0").get().n;
    const orphanChunks = this.db.prepare("SELECT count(*) AS n FROM chunks c LEFT JOIN documents d ON d.id = c.document_id WHERE d.id IS NULL").get().n;
    return {
      invalidDocumentMetadata,
      invalidChunkMetadata,
      orphanChunks,
      metadataCorruptionCount: invalidDocumentMetadata + invalidChunkMetadata + orphanChunks,
    };
  }

  getDbHealthStatus() {
    const docsCount = this.db.prepare("SELECT count(*) as count FROM documents").get().count;
    const chunksCount = this.db.prepare("SELECT count(*) as count FROM chunks").get().count;
    const corruptedChunks = this.db.prepare("SELECT count(*) as count FROM chunks WHERE text = '' OR text IS NULL").get().count;
    const missingVectors = this.db.prepare("SELECT count(*) as count FROM chunks WHERE length(embedding) = 0").get().count;

    const duplicateDocs = this.db.prepare(`
      SELECT count(*) as count FROM (
        SELECT url, count(*) as c FROM documents GROUP BY url HAVING c > 1
      )
    `).get().count;

    return {
      docsCount,
      chunksCount,
      corruptedChunks,
      missingVectors,
      duplicateDocs
    };
  }
}

// Opened on first use rather than at import, so `vidilearn --help`, `doctor` and modules that never
// touch the database still work when the native module is missing (and the error can be shown
// once, cleanly, by the command that needs it).
let dbInstance = null;
function getDb() {
  if (!dbInstance) dbInstance = new DBService();
  return dbInstance;
}
export const dbService = new Proxy({}, {
  get(_t, prop) {
    const inst = getDb();
    const value = inst[prop];
    return typeof value === 'function' ? value.bind(inst) : value;
  },
  set(_t, prop, value) { getDb()[prop] = value; return true; },
  has(_t, prop) { return prop in getDb(); },
});
export { searchCache, performanceMonitor };
