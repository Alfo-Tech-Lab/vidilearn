// 1.9 EPUB and audio temp files: created with fs.mkdtempSync in the OS temp folder (never the
// current folder), always removed, and EPUB entry paths and total size are checked first.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-tempfiles-'));
process.env.VIDILEARN_HOME = path.join(work, 'home');

// Minimal zip writer (stored entries). `declaredSize` lets a test lie about an entry's size.
function makeZip(entries) {
  const locals = []; const centrals = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name); const data = Buffer.from(e.data);
    const crc = zlib.crc32(data); const size = e.declaredSize ?? data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const ourTempDirs = () => fs.readdirSync(os.tmpdir()).filter(n => /^vidilearn-(epub|audio)-/.test(n));
let cwd, beforeDirs;
before(() => { cwd = process.cwd(); process.chdir(work); beforeDirs = new Set(ourTempDirs()); });
after(() => process.chdir(cwd));
const leftovers = () => ({
  inCwd: fs.readdirSync(work).filter(n => /^temp_(epub|audio)_/.test(n)),
  inTmp: ourTempDirs().filter(n => !beforeDirs.has(n)),
});

describe('EPUB', () => {
  test('extracts text and leaves no temp files', async () => {
    const { ingestionService } = await import(path.join(cwd, 'src/services/ingestion.js'));
    const file = path.join(work, 'book.epub');
    fs.writeFileSync(file, makeZip([{ name: 'mimetype', data: 'application/epub+zip' }, { name: 'OEBPS/ch1.xhtml', data: '<html><body><p>Tidal turbines</p></body></html>' }]));
    const text = await ingestionService.parseEpubSimple(file);
    assert.match(text, /Tidal turbines/);
    assert.deepEqual(leftovers(), { inCwd: [], inTmp: [] });
  });

  test('refuses an entry that escapes the folder', async () => {
    const { ingestionService } = await import(path.join(cwd, 'src/services/ingestion.js'));
    const file = path.join(work, 'evil.epub');
    fs.writeFileSync(file, makeZip([{ name: '../escape.xhtml', data: '<p>x</p>' }]));
    await assert.rejects(ingestionService.parseEpubSimple(file), /unsafe path/);
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'escape.xhtml')), false);
    assert.deepEqual(leftovers(), { inCwd: [], inTmp: [] });
  });

  test('refuses an absolute entry path', async () => {
    const { ingestionService } = await import(path.join(cwd, 'src/services/ingestion.js'));
    const file = path.join(work, 'abs.epub');
    fs.writeFileSync(file, makeZip([{ name: '/etc/evil.xhtml', data: '<p>x</p>' }]));
    await assert.rejects(ingestionService.parseEpubSimple(file), /unsafe path/);
  });

  test('refuses a book whose declared size is over the limit', async () => {
    const { ingestionService } = await import(path.join(cwd, 'src/services/ingestion.js'));
    const file = path.join(work, 'bomb.epub');
    fs.writeFileSync(file, makeZip([{ name: 'a.xhtml', data: '<p>x</p>', declaredSize: 300 * 1024 * 1024 }]));
    await assert.rejects(ingestionService.parseEpubSimple(file), /too large/);
    assert.deepEqual(leftovers(), { inCwd: [], inTmp: [] });
  });
});

describe('audio', () => {
  test('ffmpeg output goes to an OS temp folder that is removed, even on failure', async () => {
    const { ingestionService } = await import(path.join(cwd, 'src/services/ingestion.js'));
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ffmpeg-'));
    const record = path.join(bin, 'out-path');
    // Fake ffmpeg: writes its output file, records where, then fails.
    fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!${process.execPath}\nconst out = process.argv[process.argv.length - 1];\nrequire('fs').writeFileSync(out, Buffer.alloc(64));\nrequire('fs').writeFileSync(${JSON.stringify(record)}, out);\nprocess.exit(1);\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
    try {
      await assert.rejects(ingestionService.transcribeAudioLocal(path.join(work, 'clip.mp3')));
    } finally { process.env.PATH = oldPath; }
    const out = fs.readFileSync(record, 'utf8');
    assert.ok(out.startsWith(fs.realpathSync(os.tmpdir()) + path.sep) || out.startsWith(os.tmpdir() + path.sep), out);
    assert.match(path.basename(path.dirname(out)), /^vidilearn-audio-/);
    assert.equal(fs.existsSync(path.dirname(out)), false, 'temp folder removed');
    assert.deepEqual(leftovers(), { inCwd: [], inTmp: [] });
    fs.rmSync(bin, { recursive: true, force: true });
  });
});
