// yt-dlp downloads whatever URL it is given, with its own HTTP client, outside netguard. So every
// value handed to yt-dlp must be an https URL on an exact YouTube host, or vidilearn's own
// `ytsearchN:<query>` search string. Anything else is refused before yt-dlp starts.

export const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

export class UrlNotAllowedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UrlNotAllowedError';
    this.code = 'VIDILEARN_URL_NOT_ALLOWED';
  }
}

const refuse = (input, why) => new UrlNotAllowedError(`URL not allowed for YouTube (${why}): ${String(input).slice(0, 200)}`);

/** Returns the normalised URL (pass this, not the raw input, to yt-dlp); throws UrlNotAllowedError. */
export function assertYouTubeUrl(input) {
  if (typeof input !== 'string' || input.length === 0) throw refuse(input, 'empty');
  if (input.startsWith('-')) throw refuse(input, 'starts with "-", which yt-dlp would read as an option');
  if (input !== input.trim()) throw refuse(input, 'leading or trailing whitespace');
  let u;
  try { u = new URL(input); } catch { throw refuse(input, 'not an absolute URL'); }
  if (u.protocol !== 'https:') throw refuse(input, 'only https is allowed');
  if (u.username || u.password) throw refuse(input, 'credentials in the URL');
  if (u.port && u.port !== '443') throw refuse(input, 'non-default port');
  if (!YOUTUBE_HOSTS.has(u.hostname.toLowerCase())) throw refuse(input, `host ${u.hostname} is not a YouTube host`);
  return u.href;
}

const SEARCH = /^ytsearch\d{0,3}:/;

/** For yt-dlp: a YouTube URL, or a `ytsearchN:` query built by vidilearn (one argument, so the query text cannot become an option). */
export function assertYtDlpTarget(input) {
  if (typeof input === 'string' && SEARCH.test(input)) return input;
  return assertYouTubeUrl(input);
}
