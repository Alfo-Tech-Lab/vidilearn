import { loadPipeline, debugLog } from './transformers.js';
import axios from 'axios';
import { configService } from './config.js';

/**
 * Embedding Service
 * Supports local transformers.js (all-MiniLM-L6-v2) and Ollama embeddings.
 */
export const embeddingService = {
  extractor: null,
  ollamaUrl: configService.get('ollama.host') || 'http://127.0.0.1:11434',
  ollamaModel: configService.get('ollama.model') || 'nomic-embed-text',

  _initPromise: null,

  get modelName() {
    return configService.get('embedding.model') || 'Xenova/all-MiniLM-L6-v2';
  },

  // Throws if the model cannot be loaded, instead of leaving `extractor` null and failing later
  // with "this.extractor is not a function".
  async init() {
    if (this.extractor) return;
    if (!this._initPromise) {
      this._initPromise = loadPipeline('feature-extraction', this.modelName)
        .then((ex) => { this.extractor = ex; })
        .catch((err) => {
          this._initPromise = null;
          throw new Error(`Embedding model "${this.modelName}" could not be loaded: ${err.message}`);
        });
    }
    await this._initPromise;
  },

  _recordTelemetry(duration) {
    if (process.env.VIDILEARN_TELEMETRY === '0') return;
    import('./db.js')
      .then(({ dbService }) => dbService.insertTelemetry('embedding', duration, Math.round(process.memoryUsage().heapUsed / 1024 / 1024)))
      .catch(() => {});
  },

  /**
   * Embed already-chunked texts in batches. Returns one 384-d normalized vector per input, in order.
   * Batching amortizes ONNX call overhead and is several times faster than one call per chunk.
   */
  async embedBatch(texts, { batchSize = Number(process.env.VIDILEARN_EMBED_BATCH || 16), provider = null } = {}) {
    if (!texts.length) return [];
    const activeProvider = provider || configService.get('embedding.provider') || 'transformers';
    if (activeProvider === 'ollama') {
      const out = [];
      for (const t of texts) out.push((await this.embed(t, 'ollama', { chunk: false }))[0].embedding);
      return out;
    }
    await this.init();
    const vectors = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const start = Date.now();
      const output = await this.extractor(batch, { pooling: 'mean', normalize: true });
      const [n, dim] = output.dims;
      for (let r = 0; r < n; r++) {
        vectors.push(Array.from(output.data.subarray(r * dim, (r + 1) * dim)));
      }
      const duration = Date.now() - start;
      debugLog({ event: 'batch_embedded', size: batch.length, duration_ms: duration, model: this.modelName });
      this._recordTelemetry(duration);
    }
    return vectors;
  },

  async embed(text, provider = null, { chunk = true } = {}) {
    const activeProvider = provider || configService.get('embedding.provider') || 'transformers';
    const startTime = Date.now();
    
    if (activeProvider === 'ollama') {
      try {
        const response = await axios.post(`${this.ollamaUrl}/api/embeddings`, {
          model: this.ollamaModel,
          prompt: text
        });
        if (response.data && response.data.embedding) {
          const duration = Date.now() - startTime;
          const tokens = Math.ceil(text.length / 4);
          
          debugLog({ event: 'chunk_embedded', duration_ms: duration, tokens, model: this.ollamaModel });
          this._recordTelemetry(duration);

          return [{
            text,
            embedding: response.data.embedding
          }];
        }
      } catch (err) {
        process.stderr.write(`Ollama embedding failed for model ${this.ollamaModel}, falling back to local. Error: ${err.message}\n`);
      }
    }

    // Default to local transformers.js
    await this.init();
    // Callers that already chunked (ingestion) pass { chunk: false } so text is not split twice.
    const chunks = chunk ? this.chunkText(text) : (text ? [text] : []);
    const embeddings = [];

    for (const chunk of chunks) {
      const chunkStart = Date.now();
      const output = await this.extractor(chunk, { pooling: 'mean', normalize: true });
      const duration = Date.now() - chunkStart;
      const tokens = Math.ceil(chunk.length / 4);

      debugLog({ event: 'chunk_embedded', duration_ms: duration, tokens, model: this.modelName });
      this._recordTelemetry(duration);

      embeddings.push({
        text: chunk,
        embedding: Array.from(output.data)
      });
    }

    return embeddings;
  },

  chunkText(text, maxChars = null, mode = 'sentence') {
    if (!text) return [];
    
    const sizeLimit = maxChars || configService.get('chunking.size') || 500;
    const overlapLimit = configService.get('chunking.overlap') || 100;
    const activeMode = mode || configService.get('chunking.mode') || 'sentence';

    switch (activeMode.toLowerCase()) {
      case 'fixed': {
        const chunks = [];
        for (let i = 0; i < text.length; i += (sizeLimit - overlapLimit)) {
          chunks.push(text.slice(i, i + sizeLimit).trim());
        }
        return chunks.filter(Boolean);
      }
      case 'paragraph': {
        return text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
      }
      case 'sentence':
      case 'semantic': {
        const normalized = text.replace(/\s+/g, ' ');
        const sentences = normalized.match(/[^.!?]+[.!?]+/g) || [normalized];
        const chunks = [];
        let currentChunk = "";

        for (const sentence of sentences) {
          if ((currentChunk + sentence).length > sizeLimit && currentChunk.length > 0) {
            chunks.push(currentChunk.trim());
            currentChunk = currentChunk.slice(-overlapLimit);
          }
          currentChunk += sentence;
        }

        if (currentChunk.trim().length > 0) {
          chunks.push(currentChunk.trim());
        }
        return chunks;
      }
      case 'transcript-aware': {
        // Splitting by brackets containing timestamps e.g. [12:30]
        return text.split(/\[\d{1,2}:\d{2}\]/).map(t => t.trim()).filter(Boolean);
      }
      default:
        return [text];
    }
  }
};
