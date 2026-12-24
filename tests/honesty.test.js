// No made-up numbers or text (Phase 1, task 3: audit items 1.2, 1.3, 1.4, 1.5 and the
// benchmark memory figure). Every value a command prints must be measured or derived.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated database for this file (node --test runs each file in its own process).
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-honesty-'));
process.env.VIDILEARN_HOME = HOME;
process.env.VIDILEARN_TELEMETRY = '0';
const BIN = path.resolve('bin/vidilearn.js');
const modelsAvailable = fs.existsSync(path.join(process.env.VIDILEARN_MODEL_CACHE || path.join(os.homedir(), '.cache/vidilearn/models'), 'Xenova/all-MiniLM-L6-v2'));

// The 1.3 tests plant corrupt rows in HOME; the other groups get a clean database of their own.
const CLEAN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-honesty-clean-'));

function cli(args, { cwd = process.cwd(), env = {}, home = CLEAN_HOME } = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd, encoding: 'utf8', timeout: 180000,
    env: { ...process.env, VIDILEARN_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0', ...env },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe('1.2 live-test (simulated telemetry) is removed', () => {
  test('the command no longer exists', () => {
    const help = cli(['--help']);
    assert.doesNotMatch(help.out, /live-test/);
    const r = cli(['live-test', 'https://www.youtube.com/watch?v=jNQXAC9IVRw']);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /unknown command/);
  });

  test('no random numbers are printed as measurements anywhere in testing.js', () => {
    const src = fs.readFileSync('src/services/testing.js', 'utf8');
    assert.doesNotMatch(src, /Math\.random/);
    assert.doesNotMatch(src, /runLiveStreamTest/);
  });
});

describe('1.3 metadata corruption is computed, not hard-coded', () => {
  before(async () => {
    const { dbService } = await import('../src/services/db.js');
    const db = dbService.db;
    const emb = Buffer.from(new Float32Array(384).fill(0.01).buffer);
    const good = db.prepare("INSERT INTO documents (title, url, source_type, metadata) VALUES ('ok', 'u1', 'md', '{\"a\":1}')").run().lastInsertRowid;
    db.prepare("INSERT INTO chunks (chunk_uuid, document_id, text, embedding, chunk_index, hash, metadata) VALUES ('c1', ?, 'fine', ?, 0, 'h1', '{}')").run(good, emb);
    db.prepare("INSERT INTO chunks (chunk_uuid, document_id, text, embedding, chunk_index, hash, metadata) VALUES ('c2', ?, 'bad meta', ?, 1, 'h2', '{oops')").run(good, emb);
    // An orphan chunk can exist in databases written with foreign keys off (older versions).
    // (Invalid document metadata cannot be stored: the json_extract index rejects it.)
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT INTO chunks (chunk_uuid, document_id, text, embedding, chunk_index, hash, metadata) VALUES ('c3', 99999, 'orphan', ?, 0, 'h3', NULL)").run(emb);
    db.pragma('foreign_keys = ON');
  });

  test('MCP audit_vectors counts invalid metadata and orphan chunks', async () => {
    const { handleToolCall } = await import('../src/services/mcp.js');
    const r = await handleToolCall('audit_vectors', {});
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.invalidDocumentMetadata, 0);
    assert.equal(body.invalidChunkMetadata, 1);
    assert.equal(body.orphanChunks, 1);
    assert.equal(body.metadataCorruptionCount, 2);
  });

  test('CLI audit prints the computed count', () => {
    const r = cli(['audit'], { home: HOME });
    assert.match(r.out, /\[Metadata Corruption\]\s*:\s*2 issues/);
  });
});

describe('1.4 fusion without an LLM is extractive and labelled', { skip: !modelsAvailable && 'embedding model not available' }, () => {
  test('no invented consensus; quoted passages with their sources', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-fuse-'));
    fs.writeFileSync(path.join(work, 'tides.md'), '# Tides\nTidal turbines turn ocean currents into electricity.');
    fs.writeFileSync(path.join(work, 'zoo.md'), '# Zoo\nElephants at the zoo have really long trunks.');
    const env = { VIDILEARN_ALLOWED_ROOTS: work };
    assert.equal(cli(['ingest', work], { env }).code, 0);
    const out = path.join(work, 'report.md');
    const r = cli(['fuse', 'tidal electricity', '--output', out], { env });
    assert.equal(r.code, 0, r.out);
    const report = fs.readFileSync(out, 'utf8');
    assert.doesNotMatch(report, /Consensus Overview|All matching documents|core terminology is used consistently/);
    assert.match(report, /Extracts \(no LLM\)/);
    assert.match(report, /> .*Tidal turbines turn ocean currents into electricity/);
    assert.match(report, /tides/); // source label
  });
});

describe('1.5 rag-test is honest about what it measures', { skip: !modelsAvailable && 'embedding model not available' }, () => {
  test('reports a pass rate (not "Precision"), says it is deprecated, exits 1 on failure', () => {
    const r = cli(['rag-test'], { cwd: os.tmpdir() });
    assert.doesNotMatch(r.out, /Precision Rate/);
    assert.match(r.out, /deprecated/i);
    assert.match(r.out, /Pass rate: \d+(\.\d)?% \(\d+\/3\)/);
    // The bundled 3 queries are about videos that are not ingested here, so they all fail.
    assert.equal(r.code, 1, r.out);
  });
});

describe('benchmark memory figure', { skip: !modelsAvailable && 'embedding model not available' }, () => {
  test('reports process RSS and labels heap separately', () => {
    const r = cli(['benchmark']);
    assert.match(r.out, /Process RSS:\s+\d+(\.\d)? MB/);
    assert.match(r.out, /JS heap used:\s+\d+(\.\d)? MB/);
    assert.doesNotMatch(r.out, /RAM Footprint/);
  });
});
