import { YoutubeTranscript } from 'youtube-transcript';
import axios from 'axios';
import { USER_AGENT } from '../services/useragent.js';
import { assertYouTubeUrl } from '../services/youtubeurl.js';

// yt-dlp-exec is optional at runtime: its postinstall binary download can fail silently (or be
// blocked by npm's install-script policy). Load it lazily and fall back to YouTube oEmbed.
let ytDlpPromise = null;
async function getYtDlp() {
  if (!ytDlpPromise) {
    ytDlpPromise = import('../services/deps.js').then(({ deps }) => deps.getYtDlp()).catch((err) => { ytDlpPromise = null; throw err; });
  }
  return ytDlpPromise;
}

/**
 * YouTube Extractor
 */
export const youtubeExtractor = {
  async extract(url, options = {}) {
    url = assertYouTubeUrl(url);
    try {
      let metadata;
      try {
        metadata = await this.getMetadata(url);
      } catch (metaErr) {
        metadata = await this.getOEmbedMetadata(url, metaErr);
      }

      let transcript = null;
      if (options.includeTranscript !== false) {
        transcript = await this.getTranscript(url, options);
      }

      return {
        ...metadata,
        transcript,
        isLive: metadata.isLive,
        extractedAt: new Date().toISOString()
      };
    } catch (error) {
      throw new Error(`YouTube Extraction Failed: ${error.message}`);
    }
  },

  // Lightweight metadata without yt-dlp (title + channel only).
  async getOEmbedMetadata(url, cause) {
    const res = await axios.get('https://www.youtube.com/oembed', {
      params: { url, format: 'json' },
      headers: { 'User-Agent': USER_AGENT },
      timeout: 10000
    }).catch((err) => {
      throw new Error(`metadata unavailable (yt-dlp: ${cause?.message || 'n/a'}; oEmbed: ${err.message})`);
    });
    const d = res.data || {};
    return {
      sourceType: 'youtube',
      url,
      title: d.title,
      channel: d.author_name,
      author: d.author_name,
      thumbnails: d.thumbnail_url ? [{ url: d.thumbnail_url }] : [],
      isLive: false,
      metadata: { metadataSource: 'oembed' }
    };
  },

  async getMetadata(url) {
    url = assertYouTubeUrl(url);
    const ytDlp = await getYtDlp();
    const data = await ytDlp(url, {
      dumpSingleJson: true,
      noWarnings: true
    });

    return {
      sourceType: 'youtube',
      url: data.original_url || url,
      title: data.title,
      description: data.description,
      channel: data.uploader,
      author: data.uploader,
      publishedDate: data.upload_date,
      tags: data.tags || [],
      thumbnails: data.thumbnails || [],
      subtitles: data.subtitles || {},
      isLive: data.is_live || data.was_live || false,
      metadata: {
        viewCount: data.view_count,
        duration: data.duration,
        likeCount: data.like_count,
        isLive: data.is_live,
        isUpcoming: data.is_upcoming
      }
    };
  },

  async getTranscript(url, options = {}) {
    url = assertYouTubeUrl(url);
    try {
      const segments = await YoutubeTranscript.fetchTranscript(url, {
        lang: options.lang || 'en'
      });

      if (options.stream) {
        for (const segment of segments) {
          process.stdout.write(segment.text + ' ');
        }
        process.stdout.write('\n');
      }

      const text = segments.map(s => s.text).join(' ').trim();
      return text || null;
    } catch (err) {
      // Return null rather than a placeholder sentence, which used to be indexed as if it
      // were the video's content.
      return null;
    }
  },

  async getSubtitles(url) {
    url = assertYouTubeUrl(url);
    // Returns subtitle info from metadata
    const metadata = await this.getMetadata(url);
    return metadata.subtitles;
  },

  async extractPlaylist(url) {
    url = assertYouTubeUrl(url);
    try {
      const ytDlp = await getYtDlp();
      const data = await ytDlp(url, {
        dumpSingleJson: true,
        flatPlaylist: true,
        noWarnings: true
      });

      if (!data.entries) {
        throw new Error("No entries found in playlist");
      }

      return {
        sourceType: 'youtube-playlist',
        url,
        title: data.title,
        video_urls: data.entries.map(entry => entry.url || `https://www.youtube.com/watch?v=${entry.id}`),
        metadata: {
          video_count: data.entries.length
        }
      };
    } catch (error) {
      throw new Error(`Playlist Extraction Failed: ${error.message}`);
    }
  }
};