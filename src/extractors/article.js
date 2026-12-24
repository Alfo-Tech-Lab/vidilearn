import { dynamicExtractor } from './dynamic.js';
import { netGuard } from '../services/netguard.js';

/**
 * Article Extractor
 */
export const articleExtractor = {
  async extract(url) {
    try {
      // netGuard refuses loopback/private/reserved targets, re-checks every redirect, checks the
      // DNS answer at connection time and caps the response size (SSRF protection).
      const response = await netGuard.fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
        },
        timeout: 10000
      });

      const [{ JSDOM }, { Readability }] = await Promise.all([import('jsdom'), import('@mozilla/readability')]);
      const dom = new JSDOM(response.data, { url: response.finalUrl || url });
      // Readability mutates the document, so read metadata from a clone first.
      const doc = dom.window.document;
      const meta = {
        published_date: this.extractDate(doc),
        headings: this.extractHeadings(doc),
        images: this.extractImages(doc)
      };
      const reader = new Readability(doc.cloneNode(true));
      const article = reader.parse();

      if (!article || article.textContent.trim().length < 300) {
        // Thin content: try a headless browser (JS-rendered pages). If Playwright is not
        // installed, keep whatever static text we have instead of failing.
        try {
          return await dynamicExtractor.extract(url);
        } catch (dynErr) {
          const thin = article?.textContent?.trim();
          if (!thin) throw new Error(`No readable content at ${url} (${dynErr.message})`);
          article.textContent = thin;
        }
      }

      return {
        sourceType: 'article',
        source_url: url,
        title: article.title,
        byline: article.byline,
        published_date: meta.published_date,
        clean_text: article.textContent,
        articleContent: article.textContent, // name read by ingestion/CLI
        word_count: article.textContent.split(/\s+/).length,
        metadata: {
          excerpt: article.excerpt,
          siteName: article.siteName,
          lang: article.lang,
          headings: meta.headings,
          images: meta.images
        },
        extractedAt: new Date().toISOString()
      };
    } catch (error) {
      // Only blocked/forbidden responses are worth retrying in a real browser. DNS failures,
      // refused connections and timeouts are reported as they are, not hidden behind a
      // Playwright launch error.
      const status = error.response?.status;
      if (status === 401 || status === 403 || status === 429 || status === 503) {
        return await dynamicExtractor.extract(url);
      }
      if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') {
        throw new Error(`Could not resolve host for ${url}`);
      }
      if (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET') {
        throw new Error(`Connection failed for ${url} (${error.code})`);
      }
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
        throw new Error(`Timed out fetching ${url}`);
      }
      if (status) throw new Error(`HTTP ${status} fetching ${url}`);
      throw error;
    }
  },

  extractDate(doc) {
    return doc.querySelector('meta[property="article:published_time"]')?.getAttribute('content') ||
           doc.querySelector('meta[name="publish-date"]')?.getAttribute('content') || null;
  },

  extractHeadings(doc) {
    return [...doc.querySelectorAll('h1, h2, h3')]
      .map(el => ({ level: el.tagName.toLowerCase(), text: el.textContent.trim() }));
  },

  extractImages(doc) {
    return [...doc.querySelectorAll('img')]
      .map(el => el.getAttribute('src'))
      .filter(src => src?.startsWith('http'))
      .slice(0, 10);
  }
};