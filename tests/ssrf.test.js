// SSRF regression tests (audit item 1.1).
// Every route that fetches a user- or document-supplied URL must refuse loopback, private,
// link-local and other reserved addresses: axios (articles), RSS, Playwright (including
// sub-requests), redirects and DNS answers checked at connection time.
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const ADMIN_TEXT = 'TOP SECRET ADMIN PANEL. '.repeat(40); // > 300 chars so Readability keeps it
const page = (body, title = 'Admin') =>
  `<!doctype html><html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${body}</p></article></body></html>`;

let srv1; let srv2; let port1; let port2;
const hits = { admin: 0, sub: 0 };

function listen(server, host) {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

before(async () => {
  // srv1 on 127.0.0.1 plays the "public" site in the redirect/rebinding tests (through a test
  // policy hook); srv2 on 127.0.0.2 is always the private target.
  srv1 = http.createServer((req, res) => {
    if (req.url === '/admin') { hits.admin++; res.end(page(ADMIN_TEXT)); return; }
    if (req.url === '/redirect-private') { res.writeHead(302, { Location: `http://127.0.0.2:${port2}/admin` }); res.end(); return; }
    if (req.url === '/redirect-file') { res.writeHead(302, { Location: 'file:///etc/passwd' }); res.end(); return; }
    if (req.url === '/redirect-loop') { res.writeHead(302, { Location: '/redirect-loop' }); res.end(); return; }
    if (req.url === '/huge') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('x'.repeat(12 * 1024 * 1024)); return; }
    if (req.url === '/feed.xml') {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Internal</title><item><title>Secret</title><link>http://127.0.0.1:${port1}/admin</link><description>${ADMIN_TEXT}</description></item></channel></rss>`);
      return;
    }
    if (req.url === '/with-subrequest') {
      res.end(`<!doctype html><html><body><p>${'Public article text. '.repeat(30)}</p><img src="http://127.0.0.2:${port2}/sub.png"></body></html>`);
      return;
    }
    res.end(page('public page '.repeat(40), 'Public'));
  });
  srv2 = http.createServer((req, res) => {
    if (req.url === '/admin') hits.admin++;
    if (req.url === '/sub.png') hits.sub++;
    res.end(page(ADMIN_TEXT));
  });
  port1 = await listen(srv1, '127.0.0.1');
  port2 = await listen(srv2, '127.0.0.2');
});

after(() => { srv1.close(); srv2.close(); });

afterEach(async () => {
  delete process.env.VIDILEARN_ALLOW_PRIVATE_URLS;
  // Tolerates the module not existing yet, so the failing-test-first run shows behaviour failures.
  try { (await import('../src/services/netguard.js')).netGuard._resetTestHooks(); } catch {}
});

// Test-only policy: treat 127.0.0.1 as a public address so redirects and DNS answers that lead
// on to another (private) address can be exercised without the internet.
async function treatLoopbackOneAsPublic() {
  const { netGuard } = await import('../src/services/netguard.js');
  netGuard._setTestHooks({ publicOverride: (ip) => ip === '127.0.0.1' });
  return netGuard;
}

describe('SSRF: axios article fetch', () => {
  test('loopback URL is refused and the server is never contacted', async () => {
    const { articleExtractor } = await import('../src/extractors/article.js');
    const before = hits.admin;
    await assert.rejects(articleExtractor.extract(`http://127.0.0.1:${port1}/admin`), /SSRF_BLOCKED/);
    assert.equal(hits.admin, before);
  });

  for (const [label, host] of [['decimal', '2130706433'], ['hex', '0x7f000001'], ['octal-ish', '0177.0.0.1'], ['IPv6 loopback', '[::1]'], ['IPv4-mapped IPv6', '[::ffff:127.0.0.1]'], ['localhost name', 'localhost']]) {
    test(`loopback in ${label} form is refused`, async () => {
      const { articleExtractor } = await import('../src/extractors/article.js');
      await assert.rejects(articleExtractor.extract(`http://${host}:${port1}/admin`), /SSRF_BLOCKED/);
    });
  }

  test('redirect from an allowed host to a private address is refused', async () => {
    await treatLoopbackOneAsPublic();
    const { articleExtractor } = await import('../src/extractors/article.js');
    const before = hits.admin;
    await assert.rejects(articleExtractor.extract(`http://127.0.0.1:${port1}/redirect-private`), /SSRF_BLOCKED/);
    assert.equal(hits.admin, before);
  });

  test('redirect to a non-http scheme is refused', async () => {
    await treatLoopbackOneAsPublic();
    const { articleExtractor } = await import('../src/extractors/article.js');
    await assert.rejects(articleExtractor.extract(`http://127.0.0.1:${port1}/redirect-file`), /SSRF_BLOCKED|scheme/i);
  });

  test('redirect loops stop at the redirect limit', async () => {
    await treatLoopbackOneAsPublic();
    const { articleExtractor } = await import('../src/extractors/article.js');
    await assert.rejects(articleExtractor.extract(`http://127.0.0.1:${port1}/redirect-loop`), /redirects/i);
  });

  test('responses over the size limit are refused', async () => {
    await treatLoopbackOneAsPublic();
    const { articleExtractor } = await import('../src/extractors/article.js');
    await assert.rejects(articleExtractor.extract(`http://127.0.0.1:${port1}/huge`), /too large|maxContentLength|size/i);
  });

  test('DNS answer is checked at connection time (a name that resolves to a private IP is refused)', async () => {
    const ng = await treatLoopbackOneAsPublic();
    ng._setTestHooks({ publicOverride: (ip) => ip === '127.0.0.1', lookup: (host) => (host === 'internal.test' ? ['127.0.0.2'] : null) });
    const { articleExtractor } = await import('../src/extractors/article.js');
    const before = hits.admin;
    await assert.rejects(articleExtractor.extract(`http://internal.test:${port2}/admin`), /SSRF_BLOCKED/);
    assert.equal(hits.admin, before);
  });

  test('DNS rebinding: a later private answer for the same name is refused', async () => {
    const ng = await treatLoopbackOneAsPublic();
    let calls = 0;
    ng._setTestHooks({ publicOverride: (ip) => ip === '127.0.0.1', lookup: (host) => (host === 'rebind.test' ? [++calls === 1 ? '127.0.0.1' : '127.0.0.2'] : null) });
    const { articleExtractor } = await import('../src/extractors/article.js');
    const first = await articleExtractor.extract(`http://rebind.test:${port1}/`);
    assert.match(first.clean_text, /public page/);
    const before = hits.admin;
    await assert.rejects(articleExtractor.extract(`http://rebind.test:${port2}/admin`), /SSRF_BLOCKED/);
    assert.equal(hits.admin, before);
  });

  test('VIDILEARN_ALLOW_PRIVATE_URLS=1 opts out', async () => {
    process.env.VIDILEARN_ALLOW_PRIVATE_URLS = '1';
    const { articleExtractor } = await import('../src/extractors/article.js');
    const res = await articleExtractor.extract(`http://127.0.0.1:${port1}/admin`);
    assert.match(res.clean_text, /TOP SECRET/);
  });
});

describe('SSRF: address classification', () => {
  test('reserved ranges are blocked, public addresses are allowed', async () => {
    const { netGuard } = await import('../src/services/netguard.js');
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '198.18.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:10.0.0.1',
      '::ffff:169.254.169.254', '64:ff9b::7f00:1', '2002:7f00:1::', 'ff02::1']) {
      assert.equal(netGuard.isBlockedAddress(ip), true, `${ip} should be blocked`);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
      assert.equal(netGuard.isBlockedAddress(ip), false, `${ip} should be allowed`);
    }
  });

  test('IPv6 outside global unicast (2000::/3) is blocked, including translated IPv4 forms', async () => {
    const { netGuard } = await import('../src/services/netguard.js');
    for (const ip of [
      '64:ff9b:1::7f00:1',     // local-use NAT64 (RFC 8215) carrying 127.0.0.1
      '::ffff:0:127.0.0.1',    // SIIT IPv4-translated (::ffff:0:0/96) carrying 127.0.0.1
      '::ffff:0:8.8.8.8',      // same prefix, never a public destination
      '64:ff9b:1::808:808',    // local-use NAT64 is site-local whatever it carries
      '5f00::1',               // SRv6 SIDs (RFC 9602), outside 2000::/3
      '4000::1', 'e000::1',    // unassigned space
      '3fff::1',               // documentation (RFC 9637)
      '2001:db8::1',           // documentation
      '2001:20::1',            // ORCHIDv2, inside 2001::/23 (IETF protocol assignments)
      '2002:a00:1::',          // 6to4 carrying 10.0.0.1
    ]) {
      assert.equal(netGuard.isBlockedAddress(ip), true, `${ip} should be blocked`);
    }
    for (const ip of ['2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '2002:808:808::', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
      assert.equal(netGuard.isBlockedAddress(ip), false, `${ip} should be allowed`);
    }
  });

  test('metadata endpoint URL is refused before any connection', async () => {
    const { netGuard } = await import('../src/services/netguard.js');
    await assert.rejects(netGuard.fetch('http://169.254.169.254/latest/meta-data/'), /SSRF_BLOCKED/);
  });
});

describe('SSRF: RSS', () => {
  test('RSS feed on a loopback address is refused', async () => {
    const { ingestionService } = await import('../src/services/ingestion.js');
    await assert.rejects(ingestionService.ingestRss(`http://127.0.0.1:${port1}/feed.xml`), /SSRF_BLOCKED/);
  });
});

// Playwright is an optional dependency. These tests run whenever Playwright and a Chromium build
// are available (set VIDILEARN_BROWSER_PATH to use an existing Chromium), and are reported as
// skipped, with the reason, only when they are not installed.
async function playwrightUnavailable() {
  try {
    const { chromium } = await import('playwright');
    const exe = process.env.VIDILEARN_BROWSER_PATH || chromium.executablePath();
    const fs = await import('node:fs');
    return fs.existsSync(exe) ? false : `Chromium not found at ${exe} (run: npx playwright install chromium, or set VIDILEARN_BROWSER_PATH)`;
  } catch {
    return 'Playwright is not installed (optional dependency)';
  }
}
const pwSkip = await playwrightUnavailable();

describe('SSRF: Playwright', { skip: pwSkip }, () => {
  test('Playwright navigation to a loopback address is refused', async () => {
    const { dynamicExtractor } = await import('../src/extractors/dynamic.js');
    const before = hits.admin;
    await assert.rejects(dynamicExtractor.extract(`http://127.0.0.2:${port2}/admin`), /SSRF_BLOCKED/);
    assert.equal(hits.admin, before);
  });

  test('Playwright sub-requests to private addresses are aborted', async () => {
    await treatLoopbackOneAsPublic();
    const { dynamicExtractor } = await import('../src/extractors/dynamic.js');
    const before = hits.sub;
    const res = await dynamicExtractor.extract(`http://127.0.0.1:${port1}/with-subrequest`);
    assert.match(res.clean_text, /Public article text/);
    assert.equal(hits.sub, before, 'the private sub-request must never reach the server');
  });
});
