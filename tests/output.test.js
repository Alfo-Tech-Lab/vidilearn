// Phase 1 task 8: commands that write files take --output, print the full path, and never
// overwrite an existing file (or a non-empty folder) unless --force is given.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = path.resolve('bin/vidilearn.js');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-output-'));
const HOME = path.join(work, 'home');
const modelsAvailable = fs.existsSync(path.join(process.env.VIDILEARN_MODEL_CACHE || path.join(os.homedir(), '.cache/vidilearn/models'), 'Xenova/all-MiniLM-L6-v2'));

function cli(args, { cwd = work, env = {} } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd, encoding: 'utf8', timeout: 180000,
    env: { ...process.env, VIDILEARN_HOME: HOME, NO_COLOR: '1', FORCE_COLOR: '0', VIDILEARN_ALLOWED_ROOTS: work, ...env },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

// The same three checks for any command that writes one file.
function checkNoOverwrite(label, argsFor, { env } = {}) {
  test(`${label}: --output, full path, no silent overwrite, --force`, () => {
    const dir = fs.mkdtempSync(path.join(work, 'o-'));
    const file = path.join(dir, 'out.dat');
    const first = cli(argsFor(file), { env });
    assert.equal(first.code, 0, first.out);
    assert.ok(fs.existsSync(file), `${file} not written`);
    assert.ok(first.out.includes(file), `full path not printed:\n${first.out}`);

    fs.writeFileSync(file, 'KEEP ME');
    const second = cli(argsFor(file), { env });
    assert.equal(second.code, 1, second.out);
    assert.match(second.out, /already exists/);
    assert.match(second.out, /--force/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'KEEP ME', 'existing file was overwritten');

    const third = cli([...argsFor(file), '--force'], { env });
    assert.equal(third.code, 0, third.out);
    assert.notEqual(fs.readFileSync(file, 'utf8'), 'KEEP ME');
  });
}

describe('single-file outputs', () => {
  // The page server runs in its own process: spawnSync blocks this one, so an in-process server
  // could not answer the CLI child.
  let server, base;
  before(async () => {
    const code = `require('http').createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<html><head><title>Output test</title></head><body><article><p>' + 'Tidal turbines turn ocean currents into electricity. '.repeat(30) + '</p></article></body></html>'); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`;
    server = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(String(d).trim())));
    base = `http://127.0.0.1:${port}`;
  });
  after(() => server.kill());

  const env = { VIDILEARN_ALLOW_PRIVATE_URLS: '1' };
  checkNoOverwrite('article', (f) => ['article', `${base}/a`, '--output', f], { env });
  checkNoOverwrite('extract', (f) => ['extract', `${base}/a`, '--output', f], { env });

  test('article default output: printed as a full path', () => {
    const r = cli(['article', `${base}/a`], { env });
    assert.equal(r.code, 0, r.out);
    const m = r.out.match(/Saved to:\s*(\S+)/);
    assert.ok(m && path.isAbsolute(m[1]), r.out);
    assert.ok(fs.existsSync(m[1]));
  });
});

describe('commands that need ingested documents', { skip: !modelsAvailable && 'embedding model not available' }, () => {
  before(() => {
    const docs = path.join(work, 'docs');
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, 'tides.md'), '# Tides\nTidal turbines turn ocean currents into electricity. Tidal Energy is predictable.');
    assert.equal(cli(['ingest', docs]).code, 0);
  });
  checkNoOverwrite('fuse', (f) => ['fuse', 'tidal energy', '--output', f]);
  checkNoOverwrite('graph json', (f) => ['graph', '--format', 'json', '--output', f]);

  test('graph obsidian: --output folder, refuses a non-empty folder without --force', () => {
    const dir = path.join(work, 'vault');
    const r1 = cli(['graph', '--format', 'obsidian', '--output', dir]);
    assert.equal(r1.code, 0, r1.out);
    assert.ok(r1.out.includes(dir), r1.out);
    assert.ok(fs.readdirSync(dir).length > 0);
    const r2 = cli(['graph', '--format', 'obsidian', '--output', dir]);
    assert.equal(r2.code, 1, r2.out);
    assert.match(r2.out, /not empty/);
    assert.equal(cli(['graph', '--format', 'obsidian', '--output', dir, '--force']).code, 0);
  });
});

test('study: --output folder, full path, refuses a non-empty folder without --force', () => {
  const src = path.join(work, 'notes.txt');
  fs.writeFileSync(src, 'Tides are caused by the Moon. Tidal turbines turn currents into electricity. '.repeat(10));
  const dir = path.join(work, 'study-out');
  const r1 = cli(['study', src, '--output', dir]);
  assert.equal(r1.code, 0, r1.out);
  assert.ok(r1.out.includes(dir), r1.out);
  assert.ok(fs.existsSync(path.join(dir, 'anki_deck.tsv')));
  const r2 = cli(['study', src, '--output', dir]);
  assert.equal(r2.code, 1, r2.out);
  assert.match(r2.out, /not empty/);
  assert.equal(cli(['study', src, '--output', dir, '--force']).code, 0);
});

test('template: an absolute --dir is used as given and the full path is printed', () => {
  const dest = path.join(work, 'tpl-dest');
  const r = cli(['template', 'rag', '--dir', dest], { cwd: os.tmpdir() });
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(dest, 'vidilearn_template_rag', 'README.md')), r.out);
  assert.ok(r.out.includes(path.join(dest, 'vidilearn_template_rag')), r.out);
});

describe('research and dataset (yt-dlp and the extractor stubbed)', () => {
  let cwd;
  before(async () => {
    const fake = path.join(work, 'yt-dlp');
    fs.writeFileSync(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ entries: [{ id: 'vid1', title: 'Tides one' }] }));\n`, { mode: 0o755 });
    process.env.VIDILEARN_YTDLP_PATH = fake;
    process.env.VIDILEARN_HOME = path.join(work, 'svc-home');
    cwd = process.cwd();
    const { youtubeExtractor } = await import(path.join(cwd, 'src/extractors/youtube.js'));
    youtubeExtractor.extract = async (url) => ({ title: 'Tides one', author: 'C', publishedDate: '20240101', transcript: `Tidal turbines ${url}` });
  });
  after(() => { delete process.env.VIDILEARN_YTDLP_PATH; });

  test('dataset --output refuses to overwrite without force', async () => {
    const { datasetService } = await import(path.join(cwd, 'src/services/dataset.js'));
    const file = path.join(work, 'dataset.json');
    await datasetService.exportDataset('https://www.youtube.com/@x', { limit: 1, output: file });
    fs.writeFileSync(file, 'KEEP ME');
    await assert.rejects(datasetService.exportDataset('https://www.youtube.com/@x', { limit: 1, output: file }), /already exists/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'KEEP ME');
    await datasetService.exportDataset('https://www.youtube.com/@x', { limit: 1, output: file, force: true });
    assert.notEqual(fs.readFileSync(file, 'utf8'), 'KEEP ME');
  });

  test('research --output folder; refuses a non-empty folder without force', { skip: !modelsAvailable && 'embedding model not available' }, async () => {
    const { researchService } = await import(path.join(cwd, 'src/services/research.js'));
    const dir = path.join(work, 'research-out');
    const out = await researchService.runResearch('tides', { limit: 1, output: dir });
    assert.equal(out, dir);
    assert.ok(fs.existsSync(path.join(dir, 'markdown_report.md')));
    await assert.rejects(researchService.runResearch('tides', { limit: 1, output: dir }), /not empty/);
  });
});
