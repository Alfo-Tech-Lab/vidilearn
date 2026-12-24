// Regression tests for the production bugs fixed in 3.0.0. Run with: npm test
// Uses Node's built-in test runner (no Jest / experimental VM modules needed).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

// Isolated database for every test run (must be set before db.js is imported).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-test-'));
process.env.VIDILEARN_HOME = TMP;
process.env.VIDILEARN_TELEMETRY = '0';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const { buildFtsQuery, dbService } = await import('../src/services/db.js');
const { articleExtractor } = await import('../src/extractors/article.js');
const { ingestionService } = await import('../src/services/ingestion.js');
const { templatesService } = await import('../src/services/templates.js');
const { detectionService } = await import('../src/services/detection.js');

// Model-dependent tests run only when the embedding model can be loaded (cached or online).
const { embeddingService } = await import('../src/services/embedding.js');
let modelsAvailable = true;
try { await embeddingService.init(); } catch { modelsAvailable = false; }

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('FTS query building', () => {
  test('terms are OR-joined so natural-language questions still match', () => {
    assert.equal(buildFtsQuery('solar panel efficiency'), '"solar" OR "panel" OR "efficiency"');
  });

  test('FTS5 operators and syntax in user input are quoted, not executed', () => {
    for (const q of ['AND OR NOT', '"unclosed quote', 'foo:bar* (test)', 'perovskite NOT silicon']) {
      const fts = buildFtsQuery(q);
      assert.ok(fts.length > 0);
      assert.doesNotThrow(() => dbService.db.prepare('SELECT count(*) FROM chunks_fts WHERE chunks_fts MATCH ?').get(fts), q);
    }
  });

  test('non-ASCII text is kept (CJK, accents)', () => {
    assert.match(buildFtsQuery('東京の桜'), /東京の桜/);
    assert.match(buildFtsQuery('café résumé'), /café/);
  });

  test('stopwords are dropped unless the query is only stopwords', () => {
    assert.equal(buildFtsQuery('what is the role of qubits'), '"role" OR "qubits"');
    assert.equal(buildFtsQuery('to be or not'), '"to" OR "be" OR "or" OR "not"');
  });

  test('empty and punctuation-only input give an empty query', () => {
    assert.equal(buildFtsQuery(''), '');
    assert.equal(buildFtsQuery('?!...'), '');
  });
});

describe('Packaging', () => {
  test('CommonJS require() works (no top-level await in the module graph)', () => {
    const mod = require('../src/index.js');
    assert.ok(mod.dbService && mod.ingestionService);
  });

  test('MCP server reports the package version', () => {
    const src = fs.readFileSync(new URL('../src/services/mcp.js', import.meta.url), 'utf8');
    assert.ok(!src.includes('"1.2.0"'));
    assert.ok(src.includes('package.json'));
    assert.ok(pkg.version);
  });

  test('detection still recognises YouTube and article URLs', () => {
    assert.equal(detectionService.detect('https://youtu.be/dQw4w9WgXcQ'), 'youtube');
    assert.equal(detectionService.detect('https://example.com'), 'article');
  });
});

describe('Templates', () => {
  test('unknown template type throws without creating a directory', () => {
    const cwd = process.cwd();
    process.chdir(TMP);
    try {
      assert.throws(() => templatesService.createTemplate('bogus'), /Unknown template type/);
      assert.ok(!fs.existsSync(path.join(TMP, 'vidilearn_template_bogus')));
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('Path sanitization', () => {
  test('a sibling directory sharing the allowed root as a string prefix is refused', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-roots-'));
    const root = path.join(base, 'docs');
    const evil = path.join(base, 'docs-evil');
    fs.mkdirSync(root); fs.mkdirSync(evil);
    fs.writeFileSync(path.join(root, 'ok.txt'), 'ok');
    fs.writeFileSync(path.join(evil, 'x.txt'), 'x');
    const prev = process.env.VIDILEARN_ALLOWED_ROOTS;
    process.env.VIDILEARN_ALLOWED_ROOTS = root;
    try {
      assert.ok(ingestionService.sanitizePath(path.join(root, 'ok.txt')).endsWith('ok.txt'));
      assert.throws(() => ingestionService.sanitizePath(path.join(evil, 'x.txt')), /SECURITY_ERROR/);
    } finally {
      if (prev === undefined) delete process.env.VIDILEARN_ALLOWED_ROOTS; else process.env.VIDILEARN_ALLOWED_ROOTS = prev;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('a symlink inside home pointing outside it is refused', () => {
    const link = path.join(os.homedir(), `.vidilearn-test-link-${process.pid}`);
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-outside-'));
    fs.writeFileSync(path.join(target, 'secret.txt'), 's');
    const visible = path.join(os.homedir(), `vidilearn-test-link-${process.pid}`);
    fs.symlinkSync(target, visible);
    const cwd = process.cwd();
    process.chdir(os.homedir());
    try {
      assert.throws(() => ingestionService.sanitizePath(path.join(visible, 'secret.txt')), /SECURITY_ERROR/);
    } finally {
      process.chdir(cwd);
      fs.rmSync(visible, { force: true });
      fs.rmSync(link, { force: true });
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  test('paths outside the roots are refused the same way whether or not they exist', () => {
    assert.throws(() => ingestionService.sanitizePath('/etc/passwd'), /outside authorized/);
    assert.throws(() => ingestionService.sanitizePath('/etc/vidilearn-definitely-missing'), /outside authorized/);
  });

  test('a cloned repo in the temp folder can be ingested via an explicit extra root', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn_repo_'));
    fs.writeFileSync(path.join(tmp, 'README.md'), 'repo readme');
    const cwd = process.cwd();
    process.chdir(os.homedir());
    try {
      assert.throws(() => ingestionService.sanitizePath(path.join(tmp, 'README.md')), /outside authorized/);
      assert.ok(ingestionService.sanitizePath(path.join(tmp, 'README.md'), { extraRoots: [tmp] }).endsWith('README.md'));
    } finally {
      process.chdir(cwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('hidden folders and credential files are refused', () => {
    const d = path.join(os.homedir(), `vidilearn-test-secret-${process.pid}`);
    fs.mkdirSync(path.join(d, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(d, '.ssh', 'config'), 'x');
    fs.writeFileSync(path.join(d, 'id_ed25519'), 'x');
    fs.writeFileSync(path.join(d, 'server.pem'), 'x');
    fs.writeFileSync(path.join(d, 'service-account-prod.json'), 'x');
    fs.writeFileSync(path.join(d, 'notes.txt'), 'fine');
    try {
      assert.throws(() => ingestionService.sanitizePath(path.join(d, '.ssh', 'config')), /Hidden/);
      assert.throws(() => ingestionService.sanitizePath(path.join(d, 'id_ed25519')), /credential/);
      assert.throws(() => ingestionService.sanitizePath(path.join(d, 'server.pem')), /credential/);
      assert.throws(() => ingestionService.sanitizePath(path.join(d, 'service-account-prod.json')), /credential/);
      assert.ok(ingestionService.sanitizePath(path.join(d, 'notes.txt')).endsWith('notes.txt'));
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('Article extraction', () => {
  let server;
  let base;
  before(async () => {
    const para = (i) => `<p>Tidal turbines convert the kinetic energy of ocean currents into electricity. Paragraph ${i} explains why predictable tides make tidal power reliable.</p>`;
    server = http.createServer((req, res) => {
      if (req.url === '/article') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><head><title>Tidal Report</title><meta property="article:published_time" content="2026-01-02"></head><body><article><h1>Tidal Report</h1>${[0, 1, 2, 3, 4, 5].map(para).join('')}</article></body></html>`);
      } else {
        res.writeHead(404); res.end('nope');
      }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    // The test server is on loopback, which the SSRF guard refuses by default (covered in
    // tests/ssrf.test.js). These tests check extraction itself, so they use the documented opt-out.
    process.env.VIDILEARN_ALLOW_PRIVATE_URLS = '1';
  });
  after(() => { delete process.env.VIDILEARN_ALLOW_PRIVATE_URLS; server.close(); });

  test('returns articleContent (the field ingestion reads) and metadata', async () => {
    const data = await articleExtractor.extract(`${base}/article`);
    assert.ok(data.articleContent.length > 300);
    assert.equal(data.articleContent, data.clean_text);
    assert.equal(data.published_date, '2026-01-02');
    assert.equal(data.metadata.headings[0].text, 'Tidal Report');
  });

  test('DNS failures are reported as such, not as a Playwright error', async () => {
    await assert.rejects(articleExtractor.extract('http://nonexistent-host.invalid/x'), /Could not resolve host/);
  });

  test('HTTP 404 is reported with its status', async () => {
    await assert.rejects(articleExtractor.extract(`${base}/missing`), /HTTP 404/);
  });

  test('web page ingestion stores chunks (was 0 before)', { skip: !modelsAvailable && 'embedding model not available' }, async () => {
    const [r] = await ingestionService.ingest(`${base}/article`);
    assert.ok(r.chunksCount > 0, JSON.stringify(r));
  });
});

describe('Ingestion and hybrid search', { skip: !modelsAvailable && 'embedding model not available' }, () => {
  const dir = path.join(os.homedir(), `vidilearn-test-docs-${process.pid}`);
  before(() => {
    fs.mkdirSync(dir, { recursive: true });
    const topics = ['solar photovoltaic panels', 'quantum computing qubits', 'CRISPR gene editing', 'tidal ocean energy', 'sqlite database indexes'];
    topics.forEach((t, i) => {
      const body = Array.from({ length: 12 }, (_, k) => `Sentence ${k} of document ${i} is about ${t} and nothing else.`).join(' ');
      fs.writeFileSync(path.join(dir, `doc${i}.txt`), body);
    });
    fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('directory ingest reports per-file errors and stores the rest', async () => {
    const results = await ingestionService.ingest(dir);
    const failed = results.filter(r => r.error);
    assert.equal(failed.length, 1);
    assert.match(failed[0].error, /No extractable text/);
    assert.equal(results.filter(r => r.chunksCount > 0).length, 5);
  });

  test('re-ingesting the same file does not create duplicate documents', async () => {
    const before = dbService.getAllDocuments().length;
    await ingestionService.ingest(path.join(dir, 'doc0.txt'));
    assert.equal(dbService.getAllDocuments().length, before);
  });

  test('identical content from another path is reported as duplicate, no orphan row', async () => {
    const copy = path.join(dir, 'copy.txt');
    fs.copyFileSync(path.join(dir, 'doc1.txt'), copy);
    const before = dbService.getAllDocuments().length;
    const [r] = await ingestionService.ingest(copy);
    assert.equal(r.duplicate, true);
    assert.equal(dbService.getAllDocuments().length, before);
  });

  test('BM25 matches multi-word questions (was implicit AND => 0 hits)', async () => {
    const res = await dbService.search('how do qubits work in practice', null, 5);
    assert.ok(res.length > 0);
    assert.match(res[0].text, /qubits/);
  });

  test('hybrid search returns up to `limit` results (no score cutoff)', async () => {
    const total = dbService.db.prepare('SELECT count(*) AS n FROM chunks').get().n;
    const [{ embedding }] = await embeddingService.embed('energy');
    const res = await dbService.search('energy', embedding, 100);
    assert.equal(res.length, Math.min(100, total));
  });

  test('top hit is the right document', async () => {
    const [{ embedding }] = await embeddingService.embed('gene editing with CRISPR');
    const res = await dbService.search('gene editing with CRISPR', embedding, 5);
    assert.match(res[0].text, /CRISPR/);
  });

  test('search cache is invalidated when new content is ingested', async () => {
    const q = 'volcanic geothermal heat';
    const first = await dbService.search(q, null, 5);
    fs.writeFileSync(path.join(dir, 'geo.txt'), 'Volcanic geothermal heat drives turbines in Iceland. Geothermal plants use volcanic heat.');
    await ingestionService.ingest(path.join(dir, 'geo.txt'));
    const second = await dbService.search(q, null, 5);
    assert.ok(second.some(r => /geothermal/i.test(r.text)), 'new document visible right after ingest');
    assert.ok(second.length >= first.length);
  });

  test('reranker produces discriminative scores and reorders (was always 1.0)', async () => {
    const { rerankerService } = await import('../src/services/reranker.js');
    const logits = await rerankerService.score('what is tidal power', [
      'Bananas are a yellow tropical fruit.',
      'Tidal power converts the energy of ocean tides into electricity.'
    ]);
    assert.ok(logits[1] > logits[0] + 5, JSON.stringify(logits));
    const out = await rerankerService.rerank('what is tidal power', [
      { id: 1, text: 'Bananas are a yellow tropical fruit.', score: 0.03 },
      { id: 2, text: 'Tidal power converts the energy of ocean tides into electricity.', score: 0.02 }
    ], 2);
    assert.equal(out[0].id, 2);
  });

  test('re-ingesting an unchanged file is a no-op (no re-embedding, same chunk ids)', async () => {
    const f = path.join(dir, 'doc2.txt');
    const docId = dbService.getDocumentByUrl(f).id;
    const idsBefore = dbService.db.prepare('SELECT id FROM chunks WHERE document_id = ? ORDER BY id').all(docId).map(r => r.id);
    const [r] = await ingestionService.ingest(f);
    assert.equal(r.unchanged, true);
    const idsAfter = dbService.db.prepare('SELECT id FROM chunks WHERE document_id = ? ORDER BY id').all(docId).map(r => r.id);
    assert.deepEqual(idsAfter, idsBefore);
  });

  test('changed file replaces old chunks under the same document id', async () => {
    const f = path.join(dir, 'doc3.txt');
    const docId = dbService.getDocumentByUrl(f).id;
    fs.writeFileSync(f, 'Tidal lagoons store seawater behind walls and release it through turbines.');
    const [r] = await ingestionService.ingest(f);
    assert.equal(r.id, docId);
    const texts = dbService.db.prepare('SELECT text FROM chunks WHERE document_id = ?').all(docId).map(x => x.text).join(' ');
    assert.match(texts, /lagoons/);
    assert.doesNotMatch(texts, /Sentence 0 of document 3/);
  });

  test('a failure while embedding leaves the previously stored version intact', async () => {
    const f = path.join(dir, 'doc4.txt');
    const docId = dbService.getDocumentByUrl(f).id;
    const before = dbService.countChunksForDocument(docId);
    fs.writeFileSync(f, 'Completely new text that will fail to embed.');
    const orig = embeddingService.embedBatch;
    embeddingService.embedBatch = async () => { throw new Error('simulated model failure'); };
    try {
      await assert.rejects(ingestionService.ingest(f), /simulated model failure/);
    } finally {
      embeddingService.embedBatch = orig;
    }
    assert.ok(dbService.getDocumentByUrl(f));
    assert.equal(dbService.countChunksForDocument(docId), before);
  });

  test('a passage shared by two documents is stored for both', async () => {
    const shared = 'Photosynthesis converts light energy into chemical energy stored in glucose molecules.';
    const a = path.join(dir, 'shareA.txt');
    const b = path.join(dir, 'shareB.txt');
    fs.writeFileSync(a, `${shared} Plants in deserts close their stomata during the hottest hours of the day.`);
    fs.writeFileSync(b, `${shared} Algae in oceans produce a large share of the oxygen in the atmosphere.`);
    await ingestionService.ingest(a);
    await ingestionService.ingest(b);
    for (const f of [a, b]) {
      const id = dbService.getDocumentByUrl(f).id;
      const texts = dbService.db.prepare('SELECT text FROM chunks WHERE document_id = ?').all(id).map(x => x.text).join(' ');
      assert.match(texts, /Photosynthesis/, f);
    }
  });

  test('reranker sheds concurrent requests instead of queueing them all', async () => {
    const { rerankerService } = await import('../src/services/reranker.js');
    await rerankerService.init();
    const cands = [
      { id: 1, text: 'Bananas are a yellow tropical fruit.', score: 0.03 },
      { id: 2, text: 'Tidal power converts the energy of ocean tides into electricity.', score: 0.02 }
    ];
    const before = { ...rerankerService.stats };
    await Promise.all(Array.from({ length: 10 }, () => rerankerService.rerank('what is tidal power', cands, 2)));
    assert.equal(rerankerService.stats.reranked - before.reranked, 1);
    assert.equal(rerankerService.stats.shed - before.shed, 9);
    assert.equal(rerankerService.inFlight, 0);
  });

  test('vector-only search (empty query) does not call the reranker', async () => {
    const { rerankerService } = await import('../src/services/reranker.js');
    const before = rerankerService.stats.reranked;
    const [{ embedding }] = await embeddingService.embed('ocean energy');
    const res = await dbService.search('', embedding, 5);
    assert.ok(res.length > 0);
    assert.equal(rerankerService.stats.reranked, before);
  });

  test('embedBatch returns one normalized 384-d vector per input', async () => {
    const v = await embeddingService.embedBatch(['a cat', 'a dog', 'a car']);
    assert.equal(v.length, 3);
    for (const x of v) {
      assert.equal(x.length, 384);
      const norm = Math.sqrt(x.reduce((s, y) => s + y * y, 0));
      assert.ok(Math.abs(norm - 1) < 1e-3);
    }
  });
});
