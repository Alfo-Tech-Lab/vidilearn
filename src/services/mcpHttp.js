// Streamable HTTP transport for the MCP server, beside stdio.
//
// Safe defaults:
// - binds to 127.0.0.1 (VIDILEARN_MCP_HOST or --host to change; a non-loopback address prints a warning);
// - every request needs `Authorization: Bearer <token>` (VIDILEARN_MCP_TOKEN; if unset, a random
//   token is generated and printed once to stderr);
// - Host must name this server (loopback names, the bound address, or VIDILEARN_MCP_ALLOWED_HOSTS;
//   this blocks DNS rebinding), and a browser Origin is refused unless it
//   is listed in VIDILEARN_MCP_ALLOWED_ORIGINS;
// - rate limited per client address (VIDILEARN_MCP_RATE_LIMIT requests per minute, default 120);
// - request bodies over 1 MB are refused.
// Stateless: each POST gets its own server and transport, so there is no session state to leak.
import http from 'node:http';
import crypto from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer, routeConsoleToStderr, writeToolsEnabled } from './mcp.js';

const MAX_BODY = 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
const rpcError = (message, code = -32000) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

function tokensEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Token bucket per client address. */
export function createRateLimiter(perMinute, now = () => Date.now()) {
  const buckets = new Map();
  return (key) => {
    const t = now();
    const b = buckets.get(key) ?? { tokens: perMinute, at: t };
    b.tokens = Math.min(perMinute, b.tokens + ((t - b.at) / 60000) * perMinute);
    b.at = t;
    if (b.tokens < 1) { buckets.set(key, b); return Math.ceil(((1 - b.tokens) / perMinute) * 60); }
    b.tokens -= 1;
    buckets.set(key, b);
    if (buckets.size > 10000) buckets.delete(buckets.keys().next().value);
    return 0;
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Starts the HTTP MCP server. Resolves to { server, url, token, close() } once listening.
 * options: host, port (0 picks a free port), token, allowedOrigins (array), rateLimit (per minute).
 */
export async function startMcpHttpServer(options = {}) {
  const host = options.host || process.env.VIDILEARN_MCP_HOST || '127.0.0.1';
  const port = Number(options.port ?? process.env.VIDILEARN_MCP_PORT ?? 8765);
  let token = options.token || process.env.VIDILEARN_MCP_TOKEN || '';
  let generated = false;
  if (!token) { token = crypto.randomBytes(24).toString('base64url'); generated = true; }
  if (token.length < 16) throw new Error('VIDILEARN_MCP_TOKEN must be at least 16 characters.');
  const allowedOrigins = new Set(options.allowedOrigins ?? String(process.env.VIDILEARN_MCP_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean));
  const allowedHosts = new Set(String(process.env.VIDILEARN_MCP_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  const limit = createRateLimiter(Number(options.rateLimit ?? process.env.VIDILEARN_MCP_RATE_LIMIT ?? 120));

  let actualPort = port;
  const allowedHost = (h) => {
    if (!h) return false;
    const m = h.match(/^\[?([^\]]+?)\]?(?::(\d+))?$/);
    if (!m || (m[2] && Number(m[2]) !== actualPort)) return false;
    const name = m[1].toLowerCase();
    return LOOPBACK.has(name) || name === host || allowedHosts.has(name);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://placeholder');
      if (url.pathname !== '/mcp') return send(res, 404, rpcError('Not found: the MCP endpoint is /mcp'));
      if (!allowedHost(req.headers.host)) return send(res, 403, rpcError('Host header not allowed'));
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.has(origin)) return send(res, 403, rpcError(`Origin ${origin} not allowed (VIDILEARN_MCP_ALLOWED_ORIGINS)`));
      const auth = String(req.headers.authorization || '');
      if (!auth.startsWith('Bearer ') || !tokensEqual(auth.slice(7), token)) {
        return send(res, 401, rpcError('Missing or wrong bearer token'), { 'WWW-Authenticate': 'Bearer realm="vidilearn"' });
      }
      const wait = limit(req.socket.remoteAddress || 'unknown');
      if (wait > 0) return send(res, 429, rpcError('Rate limit exceeded'), { 'Retry-After': String(wait) });
      if (req.method !== 'POST') return send(res, 405, rpcError('Method not allowed: this server is stateless, use POST'), { Allow: 'POST' });

      let body;
      try {
        const raw = await readBody(req);
        body = raw ? JSON.parse(raw) : undefined;
      } catch (err) {
        return send(res, err.status || 400, rpcError(err.status === 413 ? 'Request body over 1 MB' : 'Invalid JSON', -32700));
      }

      const mcp = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close(); mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (!res.headersSent) send(res, 500, rpcError(`Internal error: ${err.message}`, -32603));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  actualPort = server.address().port;
  const shownHost = host.includes(':') ? `[${host}]` : host;
  const endpoint = `http://${shownHost}:${actualPort}/mcp`;
  return {
    server,
    url: endpoint,
    token,
    generated,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** CLI entry: start, print where it listens (and a generated token) to stderr, run until stopped. */
export async function runMcpHttpServer(options = {}) {
  routeConsoleToStderr();
  const s = await startMcpHttpServer(options);
  const host = options.host || process.env.VIDILEARN_MCP_HOST || '127.0.0.1';
  console.error(`Vidilearn MCP Server listening on ${s.url} (Streamable HTTP${writeToolsEnabled() ? ', write tools enabled' : ''})`);
  if (s.generated) console.error(`Bearer token (generated for this run; set VIDILEARN_MCP_TOKEN to choose one): ${s.token}`);
  if (!LOOPBACK.has(host)) console.error(`Warning: listening on ${host}, not loopback. Anyone who can reach this address and has the token can query your memory.`);
  return s;
}
