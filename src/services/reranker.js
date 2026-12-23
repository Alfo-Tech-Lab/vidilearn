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
    this.stats = { reranked: 0, shed: 0, breakerBypass: 0 };
    
    // Circuit Breaker State
    this.breaker = {
      state: 'CLOSED',       // CLOSED, OPEN, HALF-OPEN
      failureCount: 0,
      threshold: 3,          // consecutive failures to trip
      lastStateChange: Date.now(),
      cooldownMs: 30000,     // 30 seconds cooldown when OPEN
      // A call is "slow" if it exceeds this budget. The budget scales with the number of pairs so
      // a normal 20-pair batch on a laptop CPU does not count as a failure.
      slowThresholdMs: Number(process.env.VIDILEARN_RERANK_SLOW_MS || 1200),
      perPairMs: 60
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

  async rerank(query, candidates, topK = 5) {
    if (candidates.length === 0) return [];

    const isHealthy = this._checkCircuitBreaker();
    const fallbackResults = () => candidates
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map(item => ({ ...item }));

    if (!this.enabled) {
      return fallbackResults();
    }
    if (!isHealthy) {
      this.stats.breakerBypass++;
      return fallbackResults();
    }
    if (this.inFlight >= this.maxConcurrent) {
      this.stats.shed++;
      return fallbackResults();
    }

    // Reserve the slot synchronously, before any await: otherwise every concurrent caller passes
    // the check above during the same tick and they all run inference at once.
    this.inFlight++;
    let startTime = 0;
    try {
      await this.init();
      if (!this.model) {
        return fallbackResults();
      }
      startTime = performance.now();
      const logits = await this.score(query, candidates.map(c => c.text || ''));
      const duration = performance.now() - startTime;

      const budget = Math.max(this.breaker.slowThresholdMs, this.breaker.perPairMs * candidates.length);
      if (duration > budget) {
        this._recordFailure(`Slow response (${duration.toFixed(0)}ms)`);
      } else {
        this._recordSuccess();
      }

      this.stats.reranked++;
      const scored = candidates.map((item, idx) => ({ ...item, rerankScore: logits[idx] }));

      return scored
        .sort((a, b) => b.rerankScore - a.rerankScore)
        .slice(0, topK);

    } catch (err) {
      this._recordFailure(err.message);
      return fallbackResults();
    } finally {
      this.inFlight--;
    }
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
