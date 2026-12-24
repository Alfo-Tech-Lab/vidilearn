// One chunk with invalid metadata JSON must not break every search (found in Phase 1, task 3:
// before the fix, `fuse`, `rag-test` and `benchmark` all failed with a JSON SyntaxError).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.VIDILEARN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-search-robust-'));

test('search returns results when a chunk has invalid metadata JSON', async () => {
  const { dbService } = await import('../src/services/db.js');
  const db = dbService.db;
  const v = new Float32Array(384).fill(0); v[0] = 1;
  const emb = Buffer.from(v.buffer);
  const doc = db.prepare("INSERT INTO documents (title, url, source_type, metadata) VALUES ('Tides', 'u1', 'md', '{}')").run().lastInsertRowid;
  db.prepare("INSERT INTO chunks (chunk_uuid, document_id, text, embedding, chunk_index, hash, metadata) VALUES ('a', ?, 'tidal turbines make electricity', ?, 0, 'ha', '{\"ok\":true}')").run(doc, emb);
  db.prepare("INSERT INTO chunks (chunk_uuid, document_id, text, embedding, chunk_index, hash, metadata) VALUES ('b', ?, 'tidal currents are strong', ?, 1, 'hb', '{broken')").run(doc, emb);
  // vec_chunks is filled by the app on insert; mirror it for these hand-made rows.
  for (const row of db.prepare('SELECT id, embedding FROM chunks').all()) {
    db.prepare('INSERT INTO vec_chunks(rowid, embedding) VALUES (?, ?)').run(BigInt(row.id), row.embedding);
  }

  const results = await dbService.search('tidal', v, 5);
  assert.equal(results.length, 2);
  const broken = results.find(r => r.text.includes('currents'));
  assert.deepEqual(broken.metadata, {}, 'invalid metadata is returned as an empty object');
  const ok = results.find(r => r.text.includes('turbines'));
  assert.deepEqual(ok.metadata, { ok: true });
});
