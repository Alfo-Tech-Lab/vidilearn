import { loadTransformers } from './transformers.js';

const RERANK_MODEL = process.env.VIDILEARN_RERANK_MODEL || 'Xenova/ms-marco-MiniLM-L-6-v2';
// q8 (int8) is several times faster on CPU than fp32; see README benchmarks.
const RERANK_DTYPE = process.env.VIDILEARN_RERANK_DTYPE || 'fp32';
import chalk from 'chalk';

class RerankerService {
  constructor() {
    this.model = null;
    this.tokenizer = null;
    this._initPromise = null;
    // Load shedding: ONNX inference is serialized on CPU, so concurrent reranks queue up and
    // tail latency explodes (p99 of 16 s at concurrency 10 in testing). When this many reranks are
    // already running, a query keeps its RRF order instead of waiting.
    this.maxConcurrent = Number(process.env.VIDILEARN_RERANK_CONCURRENCY || 1);
    this.inFlight = 0;
    this.stats = { reranked: 0, shed: 0, breakerBypass: 0, slow: 0, errors: 0 };
    
    // Circuit Breaker State
    this.breaker = {
      state: 'CLOSED',       // CLOSED, OPEN, HALF-OPEN
      failureCount: 0,
      threshold: 3,          // consecutive errors to trip
      lastStateChange: Date.now(),
      cooldownMs: 30000,     // 30 seconds cooldown when OPEN
      // Only errors (model failed to run) count towards the breaker. A slow rerank that succeeds
      // is still a correct answer: it is counted in stats.slow and logged, never turned into a
      // silent fallback. Before 3.2 a slow call counted as a failure, so on a slow CPU three slow
      // reranks in a row switched reranking off for 30 s without telling the caller.
      // 2500 = p99 rerank time at pool 30 on SciFact train (2314 ms), rounded up to 500 ms.
      slowThresholdMs: Number(process.env.VIDILEARN_RERANK_SLOW_MS || 2500),
    };
    // The model is loaded lazily on first rerank (no eager warm-up at import: that cost
    // ~90 MB RAM and CPU time in every process, including `--help` and the MCP handshake).
  }

  get enabled() {
    return process.env.VIDILEARN_RERANK !== '0';
  }

  async _loadModel() {
    if (this.model) return this.model;
    try {
      // Use the tokenizer + model directly to get raw relevance logits. The text-classification
      // pipeline applies softmax over this single-label model, so every pair scored exactly 1.0
      // and "reranking" never changed the order.
      const { AutoTokenizer, AutoModelForSequenceClassification } = await loadTransformers();
      this.tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL);
      this.model = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, { dtype: RERANK_DTYPE });
      return this.model;
    } catch (err) {
      process.stderr.write(`Reranker unavailable (${err.message}); falling back to RRF order.\n`);
      return null;
    }
  }

  async init() {
    if (this.model) return;
    if (!this._initPromise) this._initPromise = this._loadModel();
    await this._initPromise;
  }

  _checkCircuitBreaker() {
    const now = Date.now();
    
    if (this.breaker.state === 'OPEN') {
      // Check if cooldown window has expired
      if (now - this.breaker.lastStateChange > this.breaker.cooldownMs) {
        this.breaker.state = 'HALF-OPEN';
        this.breaker.lastStateChange = now;
        console.warn(chalk.bold.yellow("🔧 Reranker Circuit Breaker: entering HALF-OPEN state (testing recovery)..."));
      } else {
        return false; // Circuit is OPEN — bypass reranker
      }
    }
    return true;
  }

  _recordSuccess() {
    this.breaker.failureCount = 0;
    if (this.breaker.state === 'HALF-OPEN') {
      this.breaker.state = 'CLOSED';
      this.breaker.lastStateChange = Date.now();
      console.error(chalk.bold.green("✅ Reranker Circuit Breaker: CLOSED (system recovered successfully)."));
    }
  }

  _recordFailure(reason) {
    this.breaker.failureCount++;
    console.warn(chalk.yellow(`⚠ Reranker execution failure #${this.breaker.failureCount}: ${reason}`));
    
    if (this.breaker.state !== 'OPEN' && this.breaker.failureCount >= this.breaker.threshold) {
      this.breaker.state = 'OPEN';
      this.breaker.lastStateChange = Date.now();
      console.error(chalk.bold.red(`🚨 Reranker Circuit Breaker: TRIPPED (OPEN). Bypassing reranking model for ${this.breaker.cooldownMs / 1000}s.`));
    }
  }

  /**
   * Rerank candidates with the cross-encoder.
   * Returns { results, reranked, reason, ms }: when reranked is false, results keep their RRF
   * order and reason says why ('disabled', 'circuit_open', 'busy', 'model_unavailable', 'error').
   */
  async rerankDetailed(query, candidates, topK = 5) {
    if (candidates.length === 0) return { results: [], reranked: false, reason: 'no_candidates', ms: 0 };

    const fallback = (reason) => ({
      results: [...candidates].sort((a, b) => b.score - a.score).slice(0, topK).map((item) => ({ ...item })),
      reranked: false,
      reason,
      ms: 0,
    });

    if (!this.enabled) return fallback('disabled');
    if (!this._checkCircuitBreaker()) {
      this.stats.breakerBypass++;
      return fallback('circuit_open');
    }
    if (this.inFlight >= this.maxConcurrent) {
      this.stats.shed++;
      return fallback('busy');
    }

    // Reserve the slot synchronously, before any await: otherwise every concurrent caller passes
    // the check above during the same tick and they all run inference at once.
    this.inFlight++;
    try {
      await this.init();
      if (!this.model) return fallback('model_unavailable');
      const startTime = performance.now();
      const logits = await this.score(query, candidates.map((c) => c.text || ''));
      const ms = performance.now() - startTime;
      this._recordSuccess();
      if (ms > this.breaker.slowThresholdMs) {
        this.stats.slow++;
        process.stderr.write(`Reranker slow: ${ms.toFixed(0)} ms for ${candidates.length} candidates (VIDILEARN_RERANK_SLOW_MS=${this.breaker.slowThresholdMs}).\n`);
      }
      this.stats.reranked++;
      const results = candidates
        .map((item, idx) => ({ ...item, rerankScore: logits[idx] }))
        .sort((a, b) => b.rerankScore - a.rerankScore)
        .slice(0, topK);
      return { results, reranked: true, reason: null, ms: Number(ms.toFixed(1)) };
    } catch (err) {
      this.stats.errors++;
      this._recordFailure(err.message);
      return fallback('error');
    } finally {
      this.inFlight--;
    }
  }

  /** Same as rerankDetailed, returning only the results (kept for existing callers). */
  async rerank(query, candidates, topK = 5) {
    return (await this.rerankDetailed(query, candidates, topK)).results;
  }

  /** Raw cross-encoder relevance logits (higher = more relevant), one per passage. */
  async score(query, passages) {
    await this.init();
    if (!this.model) throw new Error('Reranker model not loaded');
    const texts = passages.map(p => p.slice(0, 1024));
    const inputs = this.tokenizer(Array(texts.length).fill(query), {
      text_pair: texts,
      padding: true,
      truncation: true,
      max_length: 256
    });
    const { logits } = await this.model(inputs);
    return Array.from(logits.data);
  }
}

export const rerankerService = new RerankerService();
