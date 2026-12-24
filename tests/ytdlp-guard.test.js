// yt-dlp fetches URLs itself, outside the SSRF guard. Every yt-dlp call must therefore receive only
// an https URL on an exact YouTube host (or vidilearn's own `ytsearchN:` query), and nothing that
// yt-dlp could read as an option.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vidilearn.js');

const REFUSED = {
  'loopback http': 'http://127.0.0.1:8080/watch?v=x',
  'loopback https': 'https://127.0.0.1/watch?v=x',
  localhost: 'https://localhost/watch?v=x',
  'private IP': 'https://10.0.0.5/watch?v=x',
  'metadata IP': 'http://169.254.169.254/latest/meta-data/',
  'IPv6 loopback': 'https://[::1]/watch?v=x',
  'look-alike host': 'https://youtube.com.evil.com/watch?v=x',
  'suffix trick': 'https://evilyoutube.com/watch?v=x',
  'user@host trick': 'https://www.youtube.com@127.0.0.1/watch?v=x',
  'credentials on a real host': 'https://user:pass@www.youtube.com/watch?v=x',
  'plain http YouTube': 'http://www.youtube.com/watch?v=x',
  'non-default port': 'https://www.youtube.com:8443/watch?v=x',
  'file scheme': 'file:///etc/passwd',
  'leading dash (option injection)': '--exec=touch /tmp/pwned',
  'leading dash, short option': '-o/tmp/x',
  'not a URL': 'watch?v=x',
};
const ALLOWED = [
  'https://www.youtube.com/watch?v=jNQXAC9IVRw',
  'https://youtube.com/watch?v=jNQXAC9IVRw',
  'https://m.youtube.com/watch?v=jNQXAC9IVRw',
  'https://music.youtube.com/watch?v=jNQXAC9IVRw',
  'https://youtu.be/jNQXAC9IVRw',
  'https://www.youtube.com/@channel/videos',
  'https://WWW.YOUTUBE.COM/watch?v=jNQXAC9IVRw',
];

describe('yt-dlp target check', async () => {
  const { assertYtDlpTarget } = await import('../src/services/youtubeurl.js');
  for (const [label, url] of Object.entries(REFUSED)) {
    test(`refused: ${label}`, () => {
      assert.throws(() => assertYtDlpTarget(url), (err) => err.code === 'VIDILEARN_URL_NOT_ALLOWED');
    });
  }
  for (const url of ALLOWED) {
    test(`allowed: ${url}`, () => {
      const out = assertYtDlpTarget(url);
      assert.ok(out.startsWith('https://'), out);
    });
  }
  test('vidilearn\'s own search query is allowed, even if the query text starts with "-"', () => {
    assert.equal(assertYtDlpTarget('ytsearch3:-sqlite fts5'), 'ytsearch3:-sqlite fts5');
  });
});

describe('every yt-dlp route refuses before running yt-dlp', () => {
  // A fake yt-dlp that records each call; it must never be called for a refused URL.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-guard-'));
  const marker = path.join(dir, 'called');
  const fake = path.join(dir, 'yt-dlp');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${marker}\necho '{}'\n`, { mode: 0o755 });
  const env = { ...process.env, VIDILEARN_YTDLP_PATH: fake, VIDILEARN_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'vl-home-')), NO_COLOR: '1' };
  const cli = (args) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 60000 });

  // Each of these passed vidilearn's old "contains youtube.com" check and reached yt-dlp.
  for (const args of [
    ['metadata', 'https://youtube.com.evil.com/watch?v=x'],
    ['metadata', 'http://127.0.0.1:9/youtube.com/watch?v=x'],
    ['subtitles', 'https://10.0.0.5/youtube.com/watch?v=x'],
    ['metadata', '--', '--exec=touch /tmp/x #youtube.com'],
    ['transcript', 'https://www.youtube.com@127.0.0.1/watch?v=x'],
  ]) {
    test(`vidilearn ${args.join(' ')}`, () => {
      fs.rmSync(marker, { force: true });
      const r = cli(args);
      assert.equal(fs.existsSync(marker), false, `yt-dlp was called: ${fs.existsSync(marker) && fs.readFileSync(marker, 'utf8')}`);
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout + r.stderr, /not allowed/i);
    });
  }

  test('deps.getYtDlp() refuses a private URL without spawning', async () => {
    fs.rmSync(marker, { force: true });
    process.env.VIDILEARN_YTDLP_PATH = fake;
    const { deps } = await import('../src/services/deps.js');
    const run = await deps.getYtDlp();
    await assert.rejects(run('http://192.168.1.1/', { dumpSingleJson: true }), (err) => err.code === 'VIDILEARN_URL_NOT_ALLOWED');
    assert.equal(fs.existsSync(marker), false);
  });

  test('yt-dlp receives the URL after "--" and option values joined with "="', async () => {
    const { deps } = await import('../src/services/deps.js');
    const run = await deps.getYtDlp();
    await run('https://www.youtube.com/watch?v=jNQXAC9IVRw', { dumpSingleJson: true, playlistEnd: 3 });
    const args = fs.readFileSync(marker, 'utf8').trim();
    fs.rmSync(marker);
    assert.match(args, /--playlist-end=3/);
    assert.match(args, / -- https:\/\/www\.youtube\.com\/watch\?v=jNQXAC9IVRw$/);
  });

  test('MCP get_transcript refuses a private URL', async () => {
    const { handleToolCall } = await import('../src/services/mcp.js');
    const res = await handleToolCall('get_transcript', { url: 'http://127.0.0.1:9/watch?v=x' });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /VIDILEARN_URL_NOT_ALLOWED|not allowed/i);
  });
});

describe('watch --webhook', () => {
  test('a webhook on a private address is refused and never contacted', async () => {
    let contacted = false;
    const server = http.createServer((req, res) => { contacted = true; res.end('ok'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      const { notifyWebhook } = await import('../src/services/watcher.js');
      const out = await notifyWebhook(`http://127.0.0.1:${port}/hook`, { event: 'test' });
      assert.equal(out.ok, false);
      assert.match(out.error, /private|not allowed|blocked/i);
      assert.equal(contacted, false);
    } finally { server.close(); }
  });
});
