// npm 12 blocks dependency install scripts by default. Without them better-sqlite3 has no native
// binding and yt-dlp-exec has no binary. vidilearn must say so once, clearly, with the exact fix,
// and `doctor` must detect both (Phase 1, task 2).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = path.resolve('bin/vidilearn.js');
const HOOK = path.resolve('tests/fixtures/missing-native/register.mjs');

function cli(args, { env = {}, missingNative = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-install-'));
  const nodeArgs = missingNative ? ['--import', HOOK, BIN, ...args] : [BIN, ...args];
  const r = spawnSync(process.execPath, nodeArgs, {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, VIDILEARN_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0', VIDILEARN_TELEMETRY: '0', ...env },
  });
  fs.rmSync(home, { recursive: true, force: true });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe('missing better-sqlite3 native binding', () => {
  test('--help still works', () => {
    const r = cli(['--help'], { missingNative: true });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Usage: vidilearn/);
  });

  for (const cmd of [['metrics'], ['search', 'anything'], ['ingest', 'README.md']]) {
    test(`\`${cmd[0]}\` prints one clear error with the exact fix and exits 1`, () => {
      const r = cli(cmd, { missingNative: true, env: { VIDILEARN_ALLOWED_ROOTS: process.cwd() } });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /better-sqlite3/);
      assert.match(r.out, /npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3/);
      assert.match(r.out, /--allow-scripts=better-sqlite3/);
      assert.doesNotMatch(r.out, /\n\s+at .+\(.*\.js:\d+:\d+\)/, 'no stack trace');
    });
  }

  test('doctor reports the missing module with the fix instead of crashing', () => {
    const r = cli(['doctor'], { missingNative: true });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /better-sqlite3.*MISSING/i);
    assert.match(r.out, /npm install-scripts approve better-sqlite3/);
  });
});

describe('yt-dlp binary', () => {
  // A PATH with no yt-dlp on it (an empty folder; node itself is started by absolute path), and no
  // bundled binary (blocked postinstall).
  const nodeOnlyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-path-'));

  test('a missing yt-dlp gives one clear error with the fix', () => {
    const r = cli(['subtitles', 'https://www.youtube.com/watch?v=jNQXAC9IVRw'], { env: { PATH: nodeOnlyPath, VIDILEARN_YTDLP_PATH: '' } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /yt-dlp is not installed/);
    assert.match(r.out, /VIDILEARN_YTDLP_PATH/);
    assert.doesNotMatch(r.out, /ENOENT/);
  });

  test('VIDILEARN_YTDLP_PATH pointing at a missing file is reported as such', async () => {
    const { deps } = await import('../src/services/deps.js');
    assert.throws(() => deps.resolveYtDlpPath({ env: { VIDILEARN_YTDLP_PATH: '/nonexistent/yt-dlp', PATH: '' } }), /VIDILEARN_YTDLP_PATH.*does not exist/);
  });

  test('yt-dlp on PATH is found', async () => {
    const { deps } = await import('../src/services/deps.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-'));
    const fake = path.join(dir, 'yt-dlp');
    fs.writeFileSync(fake, '#!/bin/sh\necho 2099.01.01\n', { mode: 0o755 });
    try {
      assert.equal(deps.resolveYtDlpPath({ env: { PATH: dir }, bundledPath: '/nonexistent' }), fake);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('a bundled yt-dlp whose interpreter is missing is not used (npm 10 runs the download; python3 may be absent)', async () => {
    const { deps } = await import('../src/services/deps.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-bundled-'));
    const bundled = path.join(dir, 'yt-dlp');
    fs.writeFileSync(bundled, '#!/usr/bin/env python3\nprint(1)\n', { mode: 0o755 });
    try {
      assert.equal(deps.resolveYtDlpPath({ env: { PATH: nodeOnlyPath }, bundledPath: bundled }), null);
      const withPy = fs.mkdtempSync(path.join(os.tmpdir(), 'py-'));
      fs.writeFileSync(path.join(withPy, 'python3'), '#!/bin/sh\n', { mode: 0o755 });
      assert.equal(deps.resolveYtDlpPath({ env: { PATH: withPy }, bundledPath: bundled }), bundled);
      fs.rmSync(withPy, { recursive: true, force: true });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('yt-dlp-exec is an optional dependency, so a failed binary download does not fail the install', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.ok(pkg.optionalDependencies?.['yt-dlp-exec'], 'yt-dlp-exec should be in optionalDependencies');
    assert.equal(pkg.dependencies['yt-dlp-exec'], undefined);
  });

  test('without the yt-dlp-exec package, a yt-dlp on PATH still runs (same arguments and JSON parsing)', async () => {
    const { deps } = await import('../src/services/deps.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-run-'));
    const fake = path.join(dir, 'yt-dlp');
    fs.writeFileSync(fake, '#!/bin/sh\nprintf \'{"args":"%s"}\' "$*"\n', { mode: 0o755 });
    try {
      const run = deps.spawnRunner(fake);
      const out = await run('https://example.com/v', { dumpSingleJson: true, noWarnings: true, userAgent: 'ua x', playlistEnd: 3, skipDownload: false });
      assert.deepEqual(out, { args: '--dump-single-json --no-warnings --user-agent=ua x --playlist-end=3 --no-skip-download -- https://example.com/v' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('doctor reports yt-dlp status', () => {
    const r = cli(['doctor'], { env: { PATH: nodeOnlyPath, VIDILEARN_YTDLP_PATH: '' } });
    assert.match(r.out, /yt-dlp.*(MISSING|not found)/i, r.out);
  });
});
