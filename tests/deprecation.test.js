// watch, dataset, live, test-suite and stress are deprecated in 3.1.0: they keep working and
// print one warning line on stderr. Other commands print no warning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = path.resolve('bin/vidilearn.js');
function cli(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-depr-'));
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 60000, env: { ...process.env, VIDILEARN_HOME: home, NO_COLOR: '1' } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('stress still works and warns once on stderr', () => {
  const r = cli(['stress', '--hours', '0.0005']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Stress test complete/);
  const lines = r.stderr.split('\n').filter(l => /deprecated/.test(l));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /`vidilearn stress` is deprecated and will be removed in 4\.0/);
  assert.doesNotMatch(r.stdout, /deprecated/);
});

test('test-suite still works and warns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-cases-'));
  const r = cli(['test-suite', dir]);
  assert.match(r.stderr, /`vidilearn test-suite` is deprecated/);
  assert.match(r.stdout, /Total Cases/);
});

test('help marks the five commands as deprecated', () => {
  const help = cli(['--help']).stdout;
  for (const c of ['watch', 'dataset', 'live', 'test-suite', 'stress']) {
    assert.match(help, new RegExp(`\\n\\s+${c}\\b[^\\n]*\\[deprecated\\]`), c);
  }
});

test('other commands print no deprecation warning', () => {
  const r = cli(['metrics']);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /deprecated/);
});
