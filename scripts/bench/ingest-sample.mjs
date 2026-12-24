#!/usr/bin/env node
// Ingest the first N SciFact documents with a given vidilearn source tree and dump what was
// stored (document url, chunk index, chunk text, SHA-256 of the stored vector bytes), so two
// versions can be compared exactly.
//   node scripts/bench/ingest-sample.mjs --code <dir> --data <scifact dir> --work <empty dir> --n 50 --out <file.json>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const CODE = path.resolve(arg('code', '.'));
const DATA = arg('data'); const WORK = arg('work'); const OUT = arg('out'); const N = Number(arg('n', 50));
if (!DATA || !WORK || !OUT) { console.error('usage: ingest-sample.mjs --code <dir> --data <dir> --work <dir> --n 50 --out <file>'); process.exit(2); }
process.env.VIDILEARN_HOME = path.resolve(WORK, 'home');
process.env.VIDILEARN_TELEMETRY = '0';
fs.mkdirSync(process.env.VIDILEARN_HOME, { recursive: true });

const { ingestionService } = await import(pathToFileURL(path.join(CODE, 'src/services/ingestion.js')).href);
const { dbService } = await import(pathToFileURL(path.join(CODE, 'src/services/db.js')).href);
const docs = fs.readFileSync(path.join(DATA, 'corpus.jsonl'), 'utf8').trim().split('\n').slice(0, N).map((l) => JSON.parse(l));
const log = console.log; console.log = () => {};
for (const d of docs) {
  const text = [d.title || '', d.text || ''].filter(Boolean).join('\n').trim();
  await ingestionService.storeDocument((d.title || String(d._id)).trim(), `beir:${d._id}`, 'beir', { corpus_id: String(d._id) }, text);
}
console.log = log;
const rows = dbService.db.prepare('SELECT d.url, c.chunk_index, c.text, c.embedding, c.hash FROM chunks c JOIN documents d ON d.id = c.document_id ORDER BY d.url, c.chunk_index').all();
const out = rows.map((r) => ({ url: r.url, chunk_index: r.chunk_index, text: r.text, hash: r.hash, vector_sha256: crypto.createHash('sha256').update(r.embedding).digest('hex') }));
fs.writeFileSync(OUT, JSON.stringify({ docs: docs.length, chunks: out.length, rows: out }, null, 1));
log(`${docs.length} docs, ${out.length} chunks -> ${OUT}`);
