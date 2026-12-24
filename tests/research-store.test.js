// 1.8 research must store through ingestionService.storeDocument, so re-running the same research
// does not duplicate documents and stored documents carry a content hash.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-research-'));
process.env.VIDILEARN_HOME = path.join(work, 'home');
const modelsAvailable = fs.existsSync(path.join(process.env.VIDILEARN_MODEL_CACHE || path.join(os.homedir(), '.cache/vidilearn/models'), 'Xenova/all-MiniLM-L6-v2'));

let cwd;
before(() => {
  // Fake yt-dlp: a search returning two videos.
  const fake = path.join(work, 'yt-dlp');
  fs.writeFileSync(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ entries: [{ id: 'vid1', title: 'Tides one' }, { id: 'vid2', title: 'Tides two' }] }));\n`, { mode: 0o755 });
  process.env.VIDILEARN_YTDLP_PATH = fake;
  cwd = process.cwd();
  process.chdir(work); // research writes its report folder in the current folder
});
after(() => { process.chdir(cwd); delete process.env.VIDILEARN_YTDLP_PATH; });

test('running the same research twice stores each video once, with a content hash', { skip: !modelsAvailable && 'embedding model not available' }, async () => {
  const { youtubeExtractor } = await import('../src/extractors/youtube.js');
  youtubeExtractor.extract = async (url) => ({
    title: url.endsWith('vid1') ? 'Tides one' : 'Tides two',
    author: 'Channel', publishedDate: '20240101', extractedAt: '2024-01-01T00:00:00Z',
    transcript: `Transcript for ${url}: tidal turbines turn ocean currents into electricity.`,
  });
  const { researchService } = await import(path.join(cwd, 'src/services/research.js'));
  const { dbService } = await import(path.join(cwd, 'src/services/db.js'));

  await researchService.runResearch('tides', { limit: 2 });
  await researchService.runResearch('tides', { limit: 2 });

  const docs = dbService.getAllDocuments();
  assert.equal(docs.length, 2, `expected 2 documents, got ${docs.length}: ${docs.map(d => d.url).join(', ')}`);
  for (const d of docs) assert.ok(d.metadata.contentHash, `document ${d.url} has no contentHash`);
  const chunks = dbService.db.prepare('SELECT count(*) AS n FROM chunks').get().n;
  assert.equal(chunks, 2, 'one chunk per video, not duplicated');
});
