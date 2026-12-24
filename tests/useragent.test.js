// 1.6 every request says who it is: `vidilearn/<version> (+repo URL)`, never Googlebot.
// 1.7 TLS certificates are always verified (no --no-check-certificates for yt-dlp).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.VIDILEARN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vidilearn-ua-'));
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const EXPECTED_UA = `vidilearn/${pkg.version} (+https://github.com/Alfo-Tech-Lab/vidilearn)`;

describe('HTTP requests send the vidilearn user agent', () => {
  let server, base;
  const seen = [];
  before(async () => {
    process.env.VIDILEARN_ALLOW_PRIVATE_URLS = '1'; // the test server is on loopback
    server = http.createServer((req, res) => {
      seen.push({ url: req.url, ua: req.headers['user-agent'] });
      if (req.url === '/feed.xml') {
        res.writeHead(200, { 'content-type': 'application/rss+xml' });
        res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>t</title></channel></rss>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>UA test</title></head><body><article><p>' + 'Words about tides. '.repeat(40) + '</p></article></body></html>');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { delete process.env.VIDILEARN_ALLOW_PRIVATE_URLS; server.close(); });

  test('article extraction', async () => {
    const { articleExtractor } = await import('../src/extractors/article.js');
    await articleExtractor.extract(`${base}/page`);
    const hit = seen.find(s => s.url === '/page');
    assert.equal(hit.ua, EXPECTED_UA);
  });

  test('RSS feed fetch', async () => {
    const { ingestionService } = await import('../src/services/ingestion.js');
    await ingestionService._fetchFeed(`${base}/feed.xml`);
    const hit = seen.find(s => s.url === '/feed.xml');
    assert.equal(hit.ua, EXPECTED_UA);
  });
});

// Option values are passed joined (--user-agent=<value>) so that no value can be read as an option.
const optionValue = (args, name) => { const a = args.find((x) => x.startsWith(`${name}=`)); return a === undefined ? undefined : a.slice(name.length + 1); };

describe('yt-dlp calls', () => {
  let dir, argsFile;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ytdlp-'));
    argsFile = path.join(dir, 'args.json');
    const fake = path.join(dir, 'yt-dlp');
    fs.writeFileSync(fake, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify({ title: 'Fake', entries: [{ id: 'abc' }] }));\n`, { mode: 0o755 });
    process.env.VIDILEARN_YTDLP_PATH = fake;
  });
  after(() => { delete process.env.VIDILEARN_YTDLP_PATH; fs.rmSync(dir, { recursive: true, force: true }); });

  test('metadata: honest user agent, certificates checked', async () => {
    const { youtubeExtractor } = await import('../src/extractors/youtube.js');
    await youtubeExtractor.getMetadata('https://www.youtube.com/watch?v=jNQXAC9IVRw');
    const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(optionValue(args, '--user-agent'), EXPECTED_UA, JSON.stringify(args));
    assert.ok(!args.includes('--no-check-certificates'), JSON.stringify(args));
    assert.ok(!args.join(' ').toLowerCase().includes('googlebot'), JSON.stringify(args));
  });

  test('playlist: honest user agent, certificates checked', async () => {
    const { youtubeExtractor } = await import('../src/extractors/youtube.js');
    await youtubeExtractor.extractPlaylist('https://www.youtube.com/playlist?list=PL123');
    const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(optionValue(args, '--user-agent'), EXPECTED_UA, JSON.stringify(args));
    assert.ok(!args.includes('--no-check-certificates'));
  });
});

test('no source file disables certificate checks or claims to be Googlebot', () => {
  const offenders = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(m?js)$/.test(e.name)) {
        const src = fs.readFileSync(p, 'utf8');
        if (/noCheckCertificates|no-check-certificates|rejectUnauthorized:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/.test(src)) offenders.push(`${p}: TLS`);
        if (/googlebot/i.test(src)) offenders.push(`${p}: Googlebot`);
      }
    }
  };
  walk('src'); walk('bin');
  assert.deepEqual(offenders, []);
});
