
/**
 * Dynamic Extractor (Playwright)
 */
export const dynamicExtractor = {
  async extract(url) {
    let browser;
    try {
      // Lazy load playwright
      let chromium;
      try {
        ({ chromium } = await import('playwright'));
      } catch (e) {
        throw new Error('Playwright is not installed (optional: npm i playwright && npx playwright install chromium)');
      }

      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
      
      const content = await page.content();
      const [{ JSDOM }, { Readability }] = await Promise.all([import('jsdom'), import('@mozilla/readability')]);
      const dom = new JSDOM(content, { url });
      const reader = new Readability(dom.window.document);
      const article = reader.parse();

      await browser.close();
      browser = null;

      const clean_text = article?.textContent?.trim() || '';
      if (!clean_text) throw new Error(`No readable content found at ${url}`);

      return {
        sourceType: 'article-dynamic',
        source_url: url,
        title: article?.title || 'Unknown',
        byline: article?.byline,
        published_date: null, // Harder to extract from rendered DOM without specific selectors
        clean_text,
        articleContent: clean_text,
        word_count: clean_text.split(/\s+/).length,
        metadata: {
          excerpt: article?.excerpt,
          siteName: article?.siteName,
          renderedBy: 'playwright'
        },
        extractedAt: new Date().toISOString()
      };
    } catch (error) {
      if (browser) await browser.close().catch(() => {});
      throw new Error(`Dynamic Extraction Failed: ${error.message}`);
    }
  }
};