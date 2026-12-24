// Runtime checks for dependencies that npm may install without their build or download step.
//
// npm 12 blocks dependency install scripts by default (tested; npm 10 does not), and a package cannot approve scripts for
// the people who install it (a published package's `allowScripts` is ignored; only the installing
// project's policy counts). Two of vidilearn's dependencies need theirs:
// - better-sqlite3 builds or downloads its native binding in `install` (required);
// - yt-dlp-exec downloads the yt-dlp binary in `postinstall` (YouTube subtitles, playlists,
//   channels, search). vidilearn does not need that download: it also uses a yt-dlp found on
//   PATH or set with VIDILEARN_YTDLP_PATH. It is an optional dependency because that postinstall
//   can fail (npm 10, global install: `npx bin-version-check-cli` not found), and a failed
//   optional dependency does not fail the install. Its download is a Python zipapp, used only
//   when python3 is available.
// onnxruntime-node's postinstall only fetches optional CUDA libraries on Linux x64, and
// protobufjs's only prints a version warning, so neither is needed.

import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { USER_AGENT } from './useragent.js';
import { assertYtDlpTarget } from './youtubeurl.js';

const require = createRequire(import.meta.url);

export class DependencyError extends Error {
  constructor(message, fix) {
    super(fix ? `${message}\n${fix}` : message);
    this.name = 'DependencyError';
    this.code = 'VIDILEARN_DEPENDENCY_MISSING';
  }
}

export const NATIVE_FIX = [
  'Fix (npm 12 blocks dependency install scripts by default):',
  '  project install:  npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3',
  '  global install:   npm install -g --allow-scripts=better-sqlite3 vidilearn',
  '  npx / MCP config: npx -y --allow-scripts=better-sqlite3 vidilearn <command>',
].join('\n');

export const YTDLP_FIX = [
  'Fix: install yt-dlp (https://github.com/yt-dlp/yt-dlp#installation), for example',
  '  pipx install yt-dlp     or your system package manager (apt, brew, winget, pacman)',
  'or point vidilearn at an existing binary: VIDILEARN_YTDLP_PATH=/path/to/yt-dlp',
].join('\n');

const NATIVE_PATTERNS = /Could not locate the bindings file|better_sqlite3\.node|NODE_MODULE_VERSION|was compiled against a different Node\.js version|invalid ELF header|Cannot find module '[^']*better_sqlite3/;

export function isNativeBindingError(err) {
  return Boolean(err && NATIVE_PATTERNS.test(String(err.message || err)));
}

export function nativeBindingError(cause) {
  const e = new DependencyError('better-sqlite3 native module is not built, so vidilearn cannot open its database.', NATIVE_FIX);
  e.cause = cause;
  return e;
}

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

function bundledYtDlpPath() {
  try {
    const dir = path.dirname(require.resolve('yt-dlp-exec/package.json'));
    return path.join(dir, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  } catch { return null; }
}

// yt-dlp-exec downloads the zipapp build, a Python script (`#!/usr/bin/env python3`). Running it
// without that interpreter fails with a bare "env: 'python3': No such file or directory".
function interpreterAvailable(file, env) {
  let head = '';
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(128);
    const n = fs.readSync(fd, buf, 0, 128, 0);
    fs.closeSync(fd);
    head = buf.subarray(0, n).toString('latin1');
  } catch { return false; }
  if (!head.startsWith('#!')) return true; // a native binary
  const parts = head.slice(2).split('\n')[0].trim().split(/\s+/);
  const interp = path.basename(parts[0]) === 'env' ? parts[1] : parts[0];
  if (!interp) return false;
  if (path.isAbsolute(interp)) return isExecutable(interp);
  return String(env.PATH || '').split(path.delimiter).filter(Boolean).some((dir) => isExecutable(path.join(dir, interp)));
}

/**
 * Find a yt-dlp binary: VIDILEARN_YTDLP_PATH, then the one yt-dlp-exec downloads (if its
 * postinstall ran), then `yt-dlp` on PATH. Returns null when none exists.
 */
function resolveYtDlpPath({ env = process.env, bundledPath = bundledYtDlpPath() } = {}) {
  const explicit = env.VIDILEARN_YTDLP_PATH;
  if (explicit) {
    if (!isExecutable(explicit)) throw new DependencyError(`VIDILEARN_YTDLP_PATH is set to ${explicit}, which does not exist or is not executable.`, YTDLP_FIX);
    return explicit;
  }
  if (bundledPath && isExecutable(bundledPath) && interpreterAvailable(bundledPath, env)) return bundledPath;
  const names = process.platform === 'win32' ? ['yt-dlp.exe', 'yt-dlp'] : ['yt-dlp'];
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

// Runs yt-dlp directly (yt-dlp-exec is used only for its downloaded binary). Same call shape as
// yt-dlp-exec: camelCase -> --kebab-case, true -> --flag, false -> --no-flag, arrays repeat,
// JSON output parsed. Two differences close option injection: every value is joined to its
// option with "=", so a value can never be read as a separate option, and the URL comes after
// "--", so it can never be read as an option either.
function toArgs(url, flags = {}) {
  const args = [];
  for (const [key, value] of Object.entries(flags)) {
    if (value === undefined || value === null) continue;
    const name = `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v === true) args.push(name);
      else if (v === false) args.push(`--no-${name.slice(2)}`);
      else args.push(`${name}=${String(v)}`);
    }
  }
  args.push('--', url);
  return args;
}

function spawnRunner(binary) {
  return (url, flags, opts = {}) => new Promise((resolve, reject) => {
    execFile(binary, toArgs(url, flags), { maxBuffer: 256 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.message = `${err.message}${stderr ? `\n${stderr}` : ''}`; return reject(err); }
      const out = String(stdout);
      resolve(out.startsWith('{') ? JSON.parse(out) : out);
    });
  });
}

let ytDlpCache = null;
/** yt-dlp-exec bound to the resolved binary; throws one clear error when there is none. */
async function getYtDlp() {
  const binary = resolveYtDlpPath();
  if (!binary) throw new DependencyError('yt-dlp is not installed (needed for YouTube subtitles, playlists, channels and search).', YTDLP_FIX);
  if (ytDlpCache?.binary === binary) return ytDlpCache.run;
  const raw = spawnRunner(binary);
  // Every yt-dlp call identifies itself honestly; certificate checks stay on (yt-dlp's default).
  // Only https YouTube URLs (or vidilearn's own ytsearch query) reach yt-dlp: it fetches outside netguard.
  const run = async (url, flags = {}, opts) => raw(assertYtDlpTarget(url), { userAgent: USER_AGENT, ...flags }, opts);
  ytDlpCache = { binary, run };
  return run;
}

/** Status of each runtime dependency, for `doctor`. Never throws. */
async function checkAll() {
  const results = [];
  try {
    const Database = (await import('better-sqlite3')).default;
    new Database(':memory:').close();
    results.push({ name: 'better-sqlite3 native module', ok: true, detail: 'loaded' });
  } catch (err) {
    results.push({ name: 'better-sqlite3 native module', ok: false, required: true, detail: isNativeBindingError(err) ? 'MISSING (install script was not run)' : `ERROR: ${err.message.split('\n')[0]}`, fix: NATIVE_FIX });
  }
  try {
    await import('onnxruntime-node');
    results.push({ name: 'onnxruntime-node (embeddings)', ok: true, detail: 'loaded' });
  } catch (err) {
    results.push({ name: 'onnxruntime-node (embeddings)', ok: false, required: true, detail: `ERROR: ${err.message.split('\n')[0]}`, fix: 'Reinstall vidilearn; onnxruntime-node ships its CPU runtime in the npm package.' });
  }
  try {
    const p = resolveYtDlpPath();
    results.push(p
      ? { name: 'yt-dlp (YouTube subtitles, playlists, search)', ok: true, detail: p }
      : { name: 'yt-dlp (YouTube subtitles, playlists, search)', ok: false, required: false, detail: 'MISSING (optional; captions and oEmbed still work)', fix: YTDLP_FIX });
  } catch (err) {
    results.push({ name: 'yt-dlp (YouTube subtitles, playlists, search)', ok: false, required: false, detail: err.message.split('\n')[0], fix: YTDLP_FIX });
  }
  return results;
}

export const deps = { resolveYtDlpPath, getYtDlp, spawnRunner, checkAll, isNativeBindingError, nativeBindingError };
