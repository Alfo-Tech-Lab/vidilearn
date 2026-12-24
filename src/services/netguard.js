// Outbound request guard (SSRF protection).
//
// Anything vidilearn ingests can later be read back by an MCP client, so a URL that points at a
// loopback, private, link-local or otherwise reserved address (for example a local admin page or
// the cloud metadata service at 169.254.169.254) must never be fetched.
//
// How it works:
// - URLs are parsed with the WHATWG URL parser, which normalises decimal, hex and octal IPv4
//   forms ("2130706433", "0x7f000001") to dotted form before they are checked.
// - IP literals are checked directly; host names are checked inside the socket `lookup` hook, so
//   the address that is checked is the address that is connected to (DNS rebinding cannot swap
//   in a private address after the check).
// - Redirects are followed by hand, one hop at a time, and every hop is checked again.
// - Responses are size-limited and redirects are capped.
//
// Opt out (for example to ingest an intranet wiki on purpose): VIDILEARN_ALLOW_PRIVATE_URLS=1.

import net from 'node:net';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { USER_AGENT } from './useragent.js';

const V4_RANGES = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
// IPv6 is an allowlist: only global unicast (2000::/3) may be fetched, minus the reserved ranges
// inside it below. Two translated forms outside 2000::/3 are judged by the IPv4 address they
// carry (see embeddedV4): IPv4-mapped ::ffff:0:0/96 and the well-known NAT64 prefix 64:ff9b::/96.
// Everything else outside 2000::/3 is refused, including local-use NAT64 64:ff9b:1::/48 and
// SIIT ::ffff:0:0:0/96, which could otherwise carry 127.0.0.1.
const V6_GLOBAL_UNICAST = ['2000::', 3];
const V6_RESERVED_IN_GLOBAL = [
  ['2001::', 23],     // IETF protocol assignments (Teredo, ORCHID, benchmarking, ...)
  ['2001:db8::', 32], // documentation
  ['3fff::', 20],     // documentation (RFC 9637)
];

const blockList = new net.BlockList();
for (const [addr, prefix] of V4_RANGES) blockList.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of V6_RESERVED_IN_GLOBAL) blockList.addSubnet(addr, prefix, 'ipv6');
const globalUnicast = new net.BlockList();
globalUnicast.addSubnet(V6_GLOBAL_UNICAST[0], V6_GLOBAL_UNICAST[1], 'ipv6');

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;

// Test-only hooks (never set in production code paths).
let hooks = {};

function blockedError(message) {
  const err = new Error(`SSRF_BLOCKED: ${message}`);
  err.code = 'SSRF_BLOCKED';
  return err;
}

function privateAllowed() {
  return process.env.VIDILEARN_ALLOW_PRIVATE_URLS === '1';
}

/** Expand an IPv6 address (including an embedded dotted IPv4 tail) to 8 numbers. */
function expandV6(ip) {
  let s = ip.toLowerCase().split('%')[0];
  const v4tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) {
    const o = v4tail[1].split('.').map(Number);
    s = s.slice(0, -v4tail[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const fill = tail !== undefined ? Array(8 - h.length - t.length).fill('0') : [];
  return [...h, ...fill, ...t].map((x) => parseInt(x || '0', 16));
}

function v4FromWords(hi, lo) {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** IPv4 address carried inside an IPv6 one that is judged by that IPv4 address, if any. */
function embeddedV4(ip) {
  const w = expandV6(ip);
  const zeros = (a, b) => w.slice(a, b).every((x) => x === 0);
  // `translated`: the IPv6 address is only a wrapper, so the IPv4 address alone decides.
  if (zeros(0, 5) && w[5] === 0xffff) return { v4: v4FromWords(w[6], w[7]), translated: true }; // ::ffff:a.b.c.d
  if (w[0] === 0x64 && w[1] === 0xff9b && zeros(2, 6)) return { v4: v4FromWords(w[6], w[7]), translated: true }; // 64:ff9b::/96
  // 6to4 is inside 2000::/3: refuse a private IPv4 tail, then apply the IPv6 rules as well.
  if (w[0] === 0x2002) return { v4: v4FromWords(w[1], w[2]), translated: false };
  return null;
}

function isBlockedAddress(ip) {
  if (hooks.publicOverride?.(ip)) return false;
  const family = net.isIP(ip);
  if (family === 4) return blockList.check(ip, 'ipv4');
  if (family === 6) {
    const emb = embeddedV4(ip);
    if (emb && blockList.check(emb.v4, 'ipv4')) return true;
    if (emb?.translated) return false;
    const addr = ip.split('%')[0];
    if (!globalUnicast.check(addr, 'ipv6')) return true;
    return blockList.check(addr, 'ipv6');
  }
  return true; // not an IP address at all: refuse rather than guess
}

/** Socket lookup hook: resolves, refuses private answers, and hands the checked address to the socket. */
function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const done = (addrs) => {
    if (!addrs.length) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }));
    if (!privateAllowed()) {
      const bad = addrs.find((a) => isBlockedAddress(a.address));
      if (bad) return callback(blockedError(`${hostname} resolves to a blocked address (${bad.address})`));
    }
    if (options.all) return callback(null, addrs);
    return callback(null, addrs[0].address, addrs[0].family);
  };
  const fake = hooks.lookup?.(hostname);
  if (fake) return done(fake.map((address) => ({ address, family: net.isIP(address) })));
  dns.lookup(hostname, { all: true, family: options.family || 0 }, (err, addrs) => (err ? callback(err) : done(addrs)));
}

const httpAgent = new http.Agent({ lookup: guardedLookup });
const httpsAgent = new https.Agent({ lookup: guardedLookup });

/** Refuse non-http(s) schemes and blocked IP literals / localhost names, without any network I/O. */
function assertUrlAllowed(input) {
  let url;
  try { url = new URL(input); } catch { throw blockedError(`invalid URL: ${String(input).slice(0, 200)}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw blockedError(`unsupported URL scheme ${url.protocol}`);
  if (privateAllowed()) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isBlockedAddress(host)) throw blockedError(`${host} is a blocked address`);
  if (host === 'localhost' || host.endsWith('.localhost')) throw blockedError(`${host} is a blocked host name`);
  return url;
}

/** Resolve a URL's host the same way the socket would, and refuse blocked answers (for Playwright). */
function assertUrlResolvesPublic(input) {
  const url = assertUrlAllowed(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (privateAllowed() || net.isIP(host)) return Promise.resolve(url);
  return new Promise((resolve, reject) => {
    guardedLookup(host, { all: true }, (err) => (err ? reject(err) : resolve(url)));
  });
}

let axiosPromise = null;
function getAxios() {
  if (!axiosPromise) axiosPromise = import('axios').then((m) => m.default);
  return axiosPromise;
}

/**
 * GET (or any method) with SSRF checks on every hop.
 * Returns the axios response of the final hop, with `finalUrl` set.
 * Options: headers, timeout, responseType, method, data, maxBytes, maxRedirects,
 * followRedirects (false returns the 3xx response itself, for Playwright).
 */
async function guardedFetch(input, options = {}) {
  const axios = await getAxios();
  const maxBytes = options.maxBytes ?? Number(process.env.VIDILEARN_MAX_FETCH_BYTES || DEFAULT_MAX_BYTES);
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const follow = options.followRedirects !== false;
  let current = assertUrlAllowed(input).href;
  for (let hop = 0; ; hop++) {
    let res;
    try {
      res = await axios.request({
        url: current,
        method: options.method || 'GET',
        data: options.data,
        headers: { 'User-Agent': USER_AGENT, ...options.headers },
        timeout: options.timeout ?? 10000,
        responseType: options.responseType,
        maxRedirects: 0,
        maxContentLength: maxBytes,
        maxBodyLength: maxBytes,
        proxy: false, // an environment proxy would resolve names itself and skip the lookup check
        httpAgent,
        httpsAgent,
        validateStatus: (s) => s < 400,
      });
    } catch (err) {
      const cause = err.cause?.code === 'SSRF_BLOCKED' ? err.cause : err;
      if (cause.code === 'SSRF_BLOCKED' || /SSRF_BLOCKED/.test(err.message)) {
        throw blockedError(String(cause.message).replace(/^SSRF_BLOCKED: /, ''));
      }
      if (/maxContentLength/.test(err.message)) {
        throw Object.assign(new Error(`Response too large (over ${maxBytes} bytes) from ${current}`), { code: 'ERESPONSETOOLARGE' });
      }
      throw err;
    }
    const location = res.headers?.location;
    if (res.status >= 300 && res.status < 400 && location) {
      if (!follow) { res.finalUrl = current; return res; }
      if (hop >= maxRedirects) throw Object.assign(new Error(`Too many redirects (over ${maxRedirects}) starting at ${input}`), { code: 'ETOOMANYREDIRECTS' });
      current = assertUrlAllowed(new URL(location, current).href).href;
      continue;
    }
    res.finalUrl = current;
    return res;
  }
}

/** Route every Playwright request through guardedFetch, so the browser never connects on its own. */
async function guardPlaywrightContext(context) {
  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    try {
      const headers = { ...req.headers() };
      delete headers.host;
      const res = await guardedFetch(url, {
        method: req.method(),
        data: req.postDataBuffer() || undefined,
        headers,
        responseType: 'arraybuffer',
        followRedirects: false,
        timeout: 15000,
      });
      const outHeaders = {};
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (v !== undefined && !['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) {
          outHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }
      await route.fulfill({ status: res.status, headers: outHeaders, body: Buffer.from(res.data || []) });
    } catch (err) {
      if (err.code === 'SSRF_BLOCKED') return route.abort('blockedbyclient');
      if (err.response) {
        return route.fulfill({ status: err.response.status, body: Buffer.from(err.response.data || []) });
      }
      return route.abort('failed');
    }
  });
  // WebSockets are not needed to read a page; refuse them all.
  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket(/.*/, (ws) => ws.close());
  }
}

export const netGuard = {
  isBlockedAddress,
  assertUrlAllowed,
  assertUrlResolvesPublic,
  fetch: guardedFetch,
  guardPlaywrightContext,
  lookup: guardedLookup,
  _setTestHooks(h) { hooks = { ...h }; },
  _resetTestHooks() { hooks = {}; },
};
