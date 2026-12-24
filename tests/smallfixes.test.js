// Phase 1 task 7: tui shows the real database path (VIDILEARN_HOME); evaluate works from any
// folder, reports honestly named metrics and accepts a ground-truth file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = path.resolve('bin/vidilearn.js');
const modelsAvailable = fs.existsSync(path.join(process.env.VIDILEARN_MODEL_CACHE || path.join(os.homedir(), '.cache/vidilearn/models'), 'Xenova/all-MiniLM-L6-v2'));
function cli(args, { home, cwd = os.tmpdir(), input, env = {} }) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd, input, encoding: 'utf8', timeout: 180000,
    env: { ...process.env, VIDILEARN_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0', ...env },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test('tui prints the database path under VIDILEARN_HOME', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-tui-'));
  const r = cli(['tui'], { home, input: 'exit\n' });
  assert.ok(r.out.includes(path.join(home, 'vidilearn.db')), r.out.slice(0, 400));
  assert.ok(!r.out.includes('~/.vidilearn/vidilearn.db'));
});

describe('evaluate', { skip: !modelsAvailable && 'embedding model not available' }, () => {
  test('works from any folder with the default ground truth and honest metric names', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-eval-'));
    const r = cli(['evaluate'], { home, cwd: os.tmpdir() });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Queries\s*:\s*3/);
    for (const m of ['Hit@1', 'Hit@5', 'Hit@10', 'MRR@10']) assert.match(r.out, new RegExp(`${m}\\s*:\\s*\\d\\.\\d\\d`));
    for (const old of ['Precision@5', 'False Positive Rate', 'Cross-Domain Leakage']) assert.ok(!r.out.includes(old), old);
  });

  test('--ground-truth with an ingested document scores it', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-eval2-'));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-eval-docs-'));
    fs.writeFileSync(path.join(work, 'tides.md'), '# Tides\nTidal turbines turn ocean currents into electricity.');
    fs.writeFileSync(path.join(work, 'zoo.md'), '# Zoo\nElephants at the zoo have long trunks.');
    assert.equal(cli(['ingest', work], { home, env: { VIDILEARN_ALLOWED_ROOTS: work } }).code, 0);
    const gt = path.join(work, 'gt.json');
    fs.writeFileSync(gt, JSON.stringify([{ query: 'tidal turbines electricity', expected_document: 'tides', expected_keywords: ['tidal'] }]));
    const r = cli(['evaluate', '--ground-truth', gt], { home });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Queries\s*:\s*1/);
    assert.match(r.out, /Hit@1\s*:\s*1\.00/);
    assert.match(r.out, /MRR@10\s*:\s*1\.00/);
  });

  test('a missing --ground-truth file is a clear error', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-eval3-'));
    const r = cli(['evaluate', '--ground-truth', '/nonexistent/gt.json'], { home });
    assert.equal(r.code, 1);
    assert.match(r.out, /Ground truth file not found: \/nonexistent\/gt\.json/);
  });
});
