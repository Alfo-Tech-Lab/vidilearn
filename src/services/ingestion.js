import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

// Parsers are loaded on first use: pdf-parse pulls in a native canvas module and, with mammoth
// and rss-parser, added ~0.5 s and ~100 MB to every import of the package.
let rssParser = null;
function getRssParser() {
  if (!rssParser) {
    const Parser = require('rss-parser');
    rssParser = new Parser();
  }
  return rssParser;
}
// pdf-parse v2 API: class-based with load()+getText(), v1 was a direct function
async function parsePDF(buffer) {
  const pdfModule = require('pdf-parse');
  const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const parser = new pdfModule.PDFParse({ data: uint8, verbosity: 0 });
  await parser.load(uint8);
  const result = await parser.getText();
  // result.pages is an array of { text: string }
  return { text: result.pages.map(p => p.text).join('\n') };
}
import { articleExtractor } from '../extractors/article.js';
import { embeddingService } from './embedding.js';
import { dbService } from './db.js';
import { pluginLoader } from './plugins.js';
import os from 'os';


export const ingestionService = {
  // Safe helper to pause execution (rate limiting)
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  },

  // Path Sanitization to prevent traversing outside workspace/home
  /**
   * Resolve a local path and refuse anything outside the allowed roots.
   * - Real paths (symlinks resolved) are compared with path.relative, not string prefixes, so
   *   "/home/user-evil" does not pass as inside "/home/user" and a symlink cannot escape.
   * - Hidden files/folders (.ssh, .aws, .env, .git, ...) and common secret files are refused,
   *   since anything ingested becomes readable by MCP clients. Opt out: VIDILEARN_ALLOW_HIDDEN=1.
   * Allowed roots: the current directory and the home directory, or VIDILEARN_ALLOWED_ROOTS
   * (path.delimiter-separated) when set.
   */
  sanitizePath(targetPath, { extraRoots = [] } = {}) {
    const deny = (why) => { throw new Error(`SECURITY_ERROR: Access denied. ${why}`); };
    const roots = [
      ...(process.env.VIDILEARN_ALLOWED_ROOTS
        ? process.env.VIDILEARN_ALLOWED_ROOTS.split(path.delimiter).filter(Boolean)
        : [process.cwd(), os.homedir()]),
      ...extraRoots
    ].map(r => { try { return fs.realpathSync(path.resolve(r)); } catch { return path.resolve(r); } });

    const isInside = (root, p) => {
      const rel = path.relative(root, p);
      return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    };
    const outside = 'Path is outside authorized workspace boundaries.';

    // Lexical check first, so paths outside the roots get the same answer whether or not they
    // exist (no file-existence oracle).
    const lexical = path.resolve(targetPath);
    if (!roots.some(r => isInside(r, lexical) || isInside(path.resolve(r), lexical))) deny(outside);

    let real;
    try {
      real = fs.realpathSync(lexical);
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error(`File or directory not found: ${targetPath}`);
      throw err;
    }
    // Real path check: a symlink inside a root must not lead outside it.
    const root = roots.find(r => isInside(r, real));
    if (!root) deny(outside);

    if (process.env.VIDILEARN_ALLOW_HIDDEN !== '1') {
      const segments = path.relative(root, real).split(path.sep).filter(Boolean);
      if (segments.some(seg => seg.startsWith('.'))) deny('Hidden files and folders (e.g. .ssh, .env, .git) are not ingested.');
      const base = path.basename(real).toLowerCase();
      if (/^(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|kdbx|jks|keystore|ppk|asc|gpg)|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|tokens?\.json|service[-_]?account.*\.json|client_secret.*\.json|kubeconfig|htpasswd|shadow)$/.test(base)) {
        deny(`"${path.basename(real)}" looks like a credential file.`);
      }
    }
    return real;
  },

  // Main ingest entry point
  async ingest(target, options = {}) {
    // Route to custom plugin driver if supported
    await pluginLoader.ensureLoaded();
    const pluginDriver = pluginLoader.getDriverForTarget(target);
    if (pluginDriver) {
      console.error(`[Plugin Ingest] Routing ingestion of ${target} to plugin: ${pluginDriver.name}`);
      const data = await pluginDriver.extract(target, options);
      const text = data.articleContent || data.clean_text || data.transcript || data.text || '';
      return [await this.storeDocument(data.title || target, target, data.sourceType || 'plugin', data.metadata || {}, text, options)];
    }

    // AUDIT-01 / CWE-918: Reject non-http/https schemes to prevent SSRF, file://, ftp:// exploits
    const isUrl = target.startsWith('http://') || target.startsWith('https://');
    if (target.startsWith('file://') || target.startsWith('ftp://') || target.startsWith('data:')) {
      throw new Error('SECURITY_ERROR: Unsupported or dangerous URL scheme. Only http:// and https:// are permitted.');
    }
    let results = [];

    if (isUrl) {
      // AUDIT-01: validate it's a proper github URL before git clone
      if (target.includes('github.com')) {
        const githubUrlPattern = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\/?|\.git)$/;
        if (!githubUrlPattern.test(target)) {
          throw new Error('SECURITY_ERROR: Invalid GitHub repository URL format.');
        }
        results = await this.ingestGithubRepo(target, options);
      } else if (
        target.includes('/rss') || target.includes('/feed') ||
        target.endsWith('.xml') || target.endsWith('.rss') ||
        target.includes('feeds.') || target.includes('hnrss.org') ||
        options.rss === true
      ) {
        results = await this.ingestRss(target, options);
      } else {
        // Smart fallback: try RSS parse first, if it has items treat as RSS feed
        let isRss = false;
        try {
          const testFeed = await this._fetchFeed(target);
          if (testFeed && testFeed.items && testFeed.items.length > 0) {
            isRss = true;
            results = await this.ingestRss(target, options);
          }
        } catch (_) {}
        if (!isRss) {
          results = [await this.ingestUrl(target, options)];
        }
      }
    } else {
      // Local path with path traversal sanitization
      const cleanPath = this.sanitizePath(target);
      const stats = fs.statSync(cleanPath);
      if (stats.isDirectory()) {
        results = await this.ingestDirectory(cleanPath, options);
      } else {
        results = [await this.ingestFile(cleanPath, options)];
      }
    }

    return results;
  },

  async ingestUrl(url, options = {}) {
    const { detectionService } = await import('./detection.js');
    const { youtubeExtractor } = await import('../extractors/youtube.js');
    const { articleExtractor } = await import('../extractors/article.js');

    const type = detectionService.detect(url);
    const extractor = type === 'youtube' ? youtubeExtractor : articleExtractor;
    const data = await extractor.extract(url, { lang: options.lang || 'en' });

    const title = data.title || 'Untitled Web Page';
    // article extractor returns clean_text (articleContent is an alias); YouTube returns transcript
    const text = data.articleContent || data.clean_text || data.transcript || '';
    if (!text.trim()) {
      throw new Error(type === 'youtube'
        ? `No transcript available for ${url}`
        : `No readable text extracted from ${url}`);
    }

    return this.storeDocument(title, url, type, {
      author: data.author || data.byline || null,
      publishedDate: data.publishedDate || data.published_date || null,
      extractedAt: new Date().toISOString()
    }, text, options);
  },

  async ingestFile(filePath, options = {}) {
    const cleanPath = this.sanitizePath(filePath, { extraRoots: options._extraRoots || [] });
    const ext = path.extname(cleanPath).toLowerCase();
    const title = path.basename(cleanPath, ext);
    let text = '';
    let sourceType = '';
    const fileStat = fs.statSync(cleanPath);
    // AUDIT-03 / CWE-400: Cap file size to 50MB to prevent memory-exhaustion DoS attacks
    const MAX_FILE_BYTES = 50 * 1024 * 1024;
    if (fileStat.size > MAX_FILE_BYTES) {
      throw new Error(`SECURITY_ERROR: File size ${(fileStat.size / 1024 / 1024).toFixed(1)}MB exceeds 50MB safety limit.`);
    }
    let meta = { path: cleanPath, size: fileStat.size };

    if (ext === '.pdf') {
      sourceType = 'pdf';
      const dataBuffer = fs.readFileSync(cleanPath);
      const pdfData = await parsePDF(dataBuffer);
      text = pdfData.text;
    } else if (ext === '.docx') {
      sourceType = 'docx';
      const { default: mammoth } = await import('mammoth');
      const result = await mammoth.extractRawText({ path: cleanPath });
      text = result.value;
    } else if (ext === '.epub') {
      sourceType = 'epub';
      text = await this.parseEpubSimple(cleanPath);
    } else if (ext === '.md' || ext === '.txt') {
      sourceType = ext.slice(1);
      text = fs.readFileSync(cleanPath, 'utf8');
    } else if (['.mp3', '.wav', '.m4a', '.ogg'].includes(ext)) {
      sourceType = 'audio';
      text = await this.transcribeAudioLocal(cleanPath);
    } else {
      sourceType = 'text';
      text = fs.readFileSync(cleanPath, 'utf8');
    }

    if (!text || !text.trim()) {
      throw new Error(`No extractable text in ${cleanPath}`);
    }

    const result = await this.storeDocument(title, cleanPath, sourceType, meta, text, options);
    return { ...result, path: cleanPath };
  },

  async ingestDirectory(dirPath, options = {}) {
    const cleanDir = this.sanitizePath(dirPath, { extraRoots: options._extraRoots || [] });
    const files = this.walkDir(cleanDir);
    const results = [];

    for (const file of files) {
      try {
        const result = await this.ingestFile(file, options);
        results.push(result);
      } catch (err) {
        console.warn(`Failed to ingest file ${file}:`, err.message);
        results.push({ path: file, error: err.message, chunksCount: 0 });
      }
    }

    return results;
  },

  // Feeds are downloaded through netGuard (SSRF protection), then parsed from the string.
  async _fetchFeed(url) {
    const { netGuard } = await import('./netguard.js');
    const res = await netGuard.fetch(url, {
      responseType: 'text',
      headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8' }
    });
    return getRssParser().parseString(String(res.data));
  },

  async ingestRss(rssUrl, options = {}) {
    const feed = await this._fetchFeed(rssUrl);
    const results = [];

    console.error(`Ingesting RSS Feed: "${feed.title}" (${feed.items.length} items)...`);

    for (const item of feed.items) {
      if (!item.link && !item.content && !item.contentSnippet && !item.summary) continue;

      // Try to fetch full article text from link first
      let articleText = '';
      let articleChunks = 0;

      if (item.link) {
        try {
          const result = await this.ingestUrl(item.link, options);
          // ingestUrl returns chunksCount (the old check read `chunks`, which was always
          // undefined, so every item was ingested a second time from the feed text).
          articleChunks = result?.chunksCount || 0;
          if (articleChunks > 0) {
            results.push(result);
            await this.sleep(1000);
            continue; // Article extracted successfully — done
          }
        } catch (err) {
          // Article fetch failed (paywall/403/timeout) — fall through to RSS content
        }
      }

      // ── Fallback: use content embedded in the RSS feed item itself ────────
      const itemText = [
        item.title || '',
        item.contentSnippet || item.summary || '',
        // Strip HTML tags from content field
        (item.content || item['content:encoded'] || '').replace(/<[^>]+>/g, ' ')
      ].filter(Boolean).join('. ').replace(/\s+/g, ' ').trim();

      if (itemText.length < 30) {
        console.warn(`Skipping feed item (no usable content): ${item.title || item.link}`);
        continue;
      }

      // Ingest the feed item text directly as an article document
      try {
        const title = item.title || `Feed item from ${feed.title}`;
        const sourceUrl = item.link || rssUrl;
        const result = await this.storeDocument(title, sourceUrl, 'article', {
          feedUrl: rssUrl,
          feedTitle: feed.title,
          publishedDate: item.pubDate || item.isoDate || null,
          author: item.creator || item.author || null,
          extractedAt: new Date().toISOString(),
          source: 'rss_feed_content'
        }, itemText, options);
        results.push(result);
      } catch (err) {
        console.warn(`Failed to ingest feed item "${item.title}":`, err.message);
      }
    }

    return results;
  },

  async ingestGithubRepo(repoUrl, options = {}) {
    // AUDIT-01 / CWE-78: Use sanitized temp path inside OS temp dir, not process.cwd()
    // to prevent writing cloned repos inside the application workspace
    const tempDir = path.join(os.tmpdir(), `vidilearn_repo_${Date.now()}`);
    console.log(`Safe cloning repository ${repoUrl} without shell evaluation...`);
    
    // Shell safety: spawn git directly using execFileSync args array, bypassing shell
    try {
      execFileSync('git', ['clone', '--depth', '1', '--no-tags', '--single-branch', repoUrl, tempDir], {
        stdio: 'ignore',
        timeout: 60000  // AUDIT-03 / CWE-400: Abort clone after 60 seconds (hangs prevention)
      });
      const results = await this.ingestDirectory(tempDir, { ...options, _extraRoots: [tempDir] });
      return results;
    } finally {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  },

  /**
   * Lists a zip's entries from its central directory (name and declared uncompressed size)
   * without extracting anything, so EPUB paths and total size can be checked first.
   */
  listZipEntries(filePath) {
    const buf = fs.readFileSync(filePath);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a zip file');
    const count = buf.readUInt16LE(eocd + 10);
    let p = buf.readUInt32LE(eocd + 16);
    const entries = [];
    for (let n = 0; n < count; n++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip central directory');
      const size = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
      entries.push({ name: buf.toString('utf8', p + 46, p + 46 + nameLen), size });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  },

  async parseEpubSimple(filePath) {
    const maxBytes = Number(process.env.VIDILEARN_MAX_EPUB_BYTES || 200 * 1024 * 1024);
    const maxEntries = 10000;
    // 1. Check every entry before anything is written: no absolute paths, no '..', bounded size.
    const entries = this.listZipEntries(filePath);
    if (entries.length > maxEntries) throw new Error(`Failed to parse EPUB: too many entries (${entries.length} > ${maxEntries})`);
    let declared = 0;
    for (const e of entries) {
      const parts = e.name.split(/[\\/]/);
      if (e.name.startsWith('/') || e.name.startsWith('\\') || /^[a-zA-Z]:/.test(e.name) || parts.includes('..')) {
        throw new Error(`Failed to parse EPUB: unsafe path in archive: ${e.name}`);
      }
      declared += e.size;
    }
    if (declared > maxBytes) throw new Error(`Failed to parse EPUB: too large when extracted (${declared} bytes > ${maxBytes}; set VIDILEARN_MAX_EPUB_BYTES to raise)`);

    // 2. Extract into a private folder in the OS temp folder, removed whatever happens.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-epub-'));
    try {
      try {
        execFileSync('unzip', ['-q', '-o', '--', filePath, '-d', tempDir], { stdio: 'ignore', timeout: 60000 });
      } catch (e) {
        throw new Error(`Failed to parse EPUB: extraction failed (is 'unzip' installed?): ${e.message}`);
      }
      // 3. Check what was really written (sizes in a header can lie).
      const root = fs.realpathSync(tempDir);
      const files = this.walkDir(tempDir, 0, 20, maxEntries);
      let written = 0;
      for (const f of files) {
        const real = fs.realpathSync(f);
        if (!real.startsWith(root + path.sep)) throw new Error(`Failed to parse EPUB: unsafe path in archive: ${f}`);
        written += fs.statSync(real).size;
      }
      if (written > maxBytes) throw new Error(`Failed to parse EPUB: too large when extracted (${written} bytes > ${maxBytes})`);

      let fullText = '';
      for (const file of files.filter(f => /\.(x?html?|xml)$/i.test(f))) {
        fullText += fs.readFileSync(file, 'utf8').replace(/<\/?[^>]+(>|$)/g, ' ') + '\n';
      }
      return fullText;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  },

  async transcribeAudioLocal(audioPath) {
    console.log(`Local transcription requested for ${audioPath}.`);
    // Private folder in the OS temp folder; removed whatever happens.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-audio-'));
    const rawAudioPath = path.join(tempDir, 'audio.f32le');
    try {
      // Shell safety: execute ffmpeg cleanly with separate args
      execFileSync('ffmpeg', ['-i', audioPath, '-ar', '16000', '-ac', '1', '-f', 'f32le', rawAudioPath], { stdio: 'ignore' });
      const buffer = fs.readFileSync(rawAudioPath);
      const floatArr = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);

      const { pipeline } = await import('@huggingface/transformers');
      const transcriber = await pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny.en', { dtype: 'fp32' });
      const result = await transcriber(floatArr);
      return result.text;
    } catch (err) {
      throw new Error(`Local transcription failed. Ensure 'ffmpeg' is installed. Error: ${err.message}`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  },

  /**
   * Store a document and its chunks.
   * - Same url/path, same text: no-op (reported as `unchanged`), nothing is re-embedded.
   * - Same url/path, changed text: embeddings are computed first (unchanged chunks reuse their
   *   stored vectors), then the old chunks are swapped for the new ones in one transaction. If
   *   embedding fails, the previously stored version is left intact.
   * - Identical text already stored under another path: reported as `duplicate`, no new row.
   */
  async storeDocument(title, url, sourceType, metadata, text, options = {}) {
    const contentHash = dbService.hashText(text);
    const existing = dbService.getDocumentByUrl(url);

    if (existing && existing.metadata?.contentHash === contentHash && dbService.countChunksForDocument(existing.id) > 0) {
      return { id: existing.id, title, url, sourceType, chunksCount: dbService.countChunksForDocument(existing.id), unchanged: true };
    }
    if (!existing) {
      const dup = dbService.findDocumentByContentHash(contentHash, url);
      if (dup) {
        return { id: null, title, url, sourceType, chunksCount: 0, duplicate: true, duplicateOf: dup.id, duplicateOfUrl: dup.url };
      }
    }

    const chunks = await this.embedChunks(text, existing ? existing.id : null, options.embedProvider || options.provider);
    const result = dbService.writeDocument({
      existingId: existing ? existing.id : null,
      title,
      url,
      sourceType,
      metadata: { ...metadata, contentHash },
      chunks
    });
    return { id: result.id, title, url, sourceType, chunksCount: result.chunksCount };
  },

  /** Chunk text and embed it in batches, reusing stored vectors of `reuseFromDocId`. */
  async embedChunks(text, reuseFromDocId = null, embedProvider = null) {
    const texts = embeddingService.chunkText(text);
    const reuse = reuseFromDocId ? dbService.getChunkEmbeddingsForDocument(reuseFromDocId) : new Map();
    const pending = texts.map((t, i) => (reuse.has(t) ? -1 : i)).filter(i => i >= 0);
    const vectors = await embeddingService.embedBatch(pending.map(i => texts[i]), { provider: embedProvider });
    const fresh = new Map(pending.map((idx, k) => [idx, vectors[k]]));
    return texts.map((t, i) => ({ text: t, embedding: reuse.get(t) || fresh.get(i) }));
  },

  /** Kept for API compatibility: embed `text` and append its chunks to an existing document. */
  async saveChunksToDb(docId, text, embedProvider = null) {
    const chunks = await this.embedChunks(text, null, embedProvider);
    const saved = [];
    dbService.transaction(() => {
      chunks.forEach((c, i) => {
        const r = dbService.insertChunk(docId, c.text, c.embedding, i, {}, { returnInserted: true });
        if (r) saved.push({ id: r.id, index: i, inserted: true });
      });
    });
    return saved;
  },

  // AUDIT-03 / CWE-400: Limit recursion depth to prevent zip bombs, symlink loops, and resource exhaustion
  walkDir(dir, depth = 0, maxDepth = 6, maxFiles = 500) {
    if (depth > maxDepth) {
      console.warn(`[Security] walkDir: Max depth ${maxDepth} reached at ${dir}. Skipping deeper traversal.`);
      return [];
    }
    let results = [];
    const list = fs.readdirSync(dir);
    for (const filename of list) {
      if (results.length >= maxFiles) {
        console.warn(`[Security] walkDir: Max file limit ${maxFiles} reached. Stopping traversal.`);
        break;
      }
      const file = path.join(dir, filename);
      // Skip hidden files and dotfiles
      if (path.basename(file).startsWith('.')) continue;
      const stat = fs.lstatSync(file); // lstatSync to detect symlinks, not follow them
      if (stat.isSymbolicLink()) {
        // AUDIT-03: Refuse to follow symlinks to prevent circular loops
        console.warn(`[Security] walkDir: Skipping symlink at ${file}`);
        continue;
      }
      if (stat.isDirectory()) {
        results = results.concat(this.walkDir(file, depth + 1, maxDepth, maxFiles - results.length));
      } else {
        results.push(file);
      }
    }
    return results;
  }
};
