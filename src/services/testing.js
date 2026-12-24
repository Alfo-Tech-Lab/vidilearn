import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { performance } from 'perf_hooks';
import { youtubeExtractor } from '../extractors/youtube.js';
import { articleExtractor } from '../extractors/article.js';
import { embeddingService } from './embedding.js';
import { dbService } from './db.js';
import { ingestionService } from './ingestion.js';
import chalk from 'chalk';

export const testingService = {
  // 1. Mass testing suite
  async runTestSuite(datasetDir) {
    if (!fs.existsSync(datasetDir)) {
      throw new Error(`Dataset directory ${datasetDir} does not exist.`);
    }

    console.log(`Loading test suite cases from: ${datasetDir}...`);
    const files = fs.readdirSync(datasetDir).filter(f => f.endsWith('.json'));
    const results = [];

    const startTime = performance.now();

    for (const file of files) {
      const filePath = path.join(datasetDir, file);
      const testCase = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      
      console.log(`Running test [${testCase.id}] Category: ${testCase.category} - URL: ${testCase.url}`);
      
      const startCaseTime = performance.now();
      let status = 'PASSED';
      let errorMsg = null;
      let data = null;

      try {
        if (testCase.category === 'web' || testCase.category === 'article') {
          data = await articleExtractor.extract(testCase.url);
        } else {
          data = await youtubeExtractor.extract(testCase.url, { includeTranscript: testCase.expected.hasTranscript });
        }

        // Validate expectations
        if (testCase.expected.hasTranscript && (!data.transcript || data.transcript.startsWith("Transcript unavailable"))) {
          throw new Error("Expected transcript but none found or unavailable.");
        }
        if (testCase.expected.minWords) {
          const wordCount = (data.transcript || data.clean_text || data.articleContent || '').split(/\s+/).length;
          if (wordCount < testCase.expected.minWords) {
            throw new Error(`Expected at least ${testCase.expected.minWords} words but got ${wordCount}.`);
          }
        }
      } catch (err) {
        status = 'FAILED';
        errorMsg = err.message;
        console.error(`Test [${testCase.id}] failed: ${err.message}`);
      }

      const endCaseTime = performance.now();
      results.push({
        id: testCase.id,
        category: testCase.category,
        url: testCase.url,
        status,
        latencyMs: endCaseTime - startCaseTime,
        error: errorMsg
      });
    }

    const totalDuration = performance.now() - startTime;
    const passed = results.filter(r => r.status === 'PASSED').length;
    const failed = results.filter(r => r.status === 'FAILED').length;

    console.log('\n==================================================');
    console.log('            GOLDEN BENCHMARK RESULTS');
    console.log('==================================================');
    console.log(`Total Cases:  ${results.length}`);
    console.log(`Passed:       ${passed} (${((passed/results.length)*100).toFixed(1)}%)`);
    console.log(`Failed:       ${failed}`);
    console.log(`Avg Latency:  ${(results.reduce((acc, r) => acc + r.latencyMs, 0) / results.length).toFixed(0)}ms`);
    console.log(`Total Time:   ${(totalDuration/1000).toFixed(2)}s`);
    console.log('==================================================\n');

    return { total: results.length, passed, failed, results };
  },

  // 2. Stress memory leak test
  async runStressTest(hours = 1) {
    console.log(`Starting stress test simulation for ${hours} hour(s)...`);
    console.log(`Tracking heap memory growth...`);

    const end = Date.now() + hours * 3600000;
    let iteration = 0;
    const initialMem = process.memoryUsage().heapUsed;

    return new Promise((resolve) => {
      const interval = setInterval(async () => {
        if (Date.now() > end) {
          clearInterval(interval);
          const finalMem = process.memoryUsage().heapUsed;
          console.log(`\nStress test complete. Memory Growth: ${((finalMem - initialMem)/1024/1024).toFixed(2)} MB`);
          resolve();
          return;
        }

        iteration++;
        const sentences = Array(100).fill("This is a simulated sentence block for memory profiling.");
        const text = sentences.join(' ');
        const chunks = embeddingService.chunkText(text);
        
        if (iteration % 5 === 0) {
          const heap = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2);
          console.log(`[Iteration ${iteration}] Active Heap: ${heap} MB`);
        }
      }, 1000);
    });
  },

  // 4. Embedding performance benchmark
  async runBenchmarkEmbeddings(isCI = false, parallel = 1) {
    // Warm up the embedding and reranking models so that cold loading/compiling is not measured in latency
    const warmupEmbed = await embeddingService.embed("warmup query");
    await dbService.search("warmup query", warmupEmbed[0].embedding, 1).catch(() => null);

    const sentences = [
      "Artificial Intelligence and agentic workflows are shaping developers' toolchains.",
      "Offline-first retrieval engines allow developers to run LLM memory queries locally.",
      "The database utilizes FTS5 virtual tables to perform hybrid text matches.",
      "Transformers.js allows browser and server runtime executions without API call latency.",
      "LanceDB and SQLite are excellent choices for embedded, zero-setup storage systems."
    ];

    const startTime = performance.now();

    // Map to parallel runners
    const runThread = async () => {
      let threadCount = 0;
      for (let i = 0; i < Math.max(1, Math.round(20 / parallel)); i++) {
        for (const sent of sentences) {
          await embeddingService.embed(sent);
          threadCount++;
        }
      }
      return threadCount;
    };

    const threadPromises = [];
    for (let p = 0; p < parallel; p++) {
      threadPromises.push(runThread());
    }

    const counts = await Promise.all(threadPromises);
    const count = counts.reduce((acc, c) => acc + c, 0);

    const duration = (performance.now() - startTime) / 1000;

    const vectorsPerMin = (count / duration) * 60;
    const embeddingLatency = (duration * 1000) / count;

    // Search performance profile
    const searchStart = performance.now();
    const mockEmbed = await embeddingService.embed("agentic database");
    await dbService.search("agentic database", mockEmbed[0].embedding, 5);
    const searchDuration = performance.now() - searchStart;

    // Memory: RSS is what the process holds in RAM (models, native buffers, JS heap); heap is only
    // the JS part. Peak RSS comes from the OS (resourceUsage().maxRSS is in kilobytes).
    const mem = process.memoryUsage();
    const rssMb = mem.rss / 1024 / 1024;
    const peakRssMb = process.resourceUsage().maxRSS / 1024;
    const heapMb = mem.heapUsed / 1024 / 1024;

    // Performance target metrics validation asserts
    const targetEmbedThroughputOk = vectorsPerMin >= 500;
    const targetSearchLatencyOk = searchDuration < 100;

    console.log('\n==================================================');
    console.log('          PERFORMANCE SPEC TELEMETRY REPORT');
    console.log('==================================================');
    console.log(`Throughput:      ${vectorsPerMin.toFixed(0)} chunks/min (Target: >500) [${targetEmbedThroughputOk ? 'PASSED' : 'FAILED'}]`);
    console.log(`Embedding Lat:   ${embeddingLatency.toFixed(1)}ms`);
    console.log(`Search Latency:  ${searchDuration.toFixed(1)}ms (Target: <100ms) [${targetSearchLatencyOk ? 'PASSED' : 'FAILED'}]`);
    console.log(`Process RSS:     ${rssMb.toFixed(1)} MB (peak ${peakRssMb.toFixed(1)} MB)`);
    console.log(`JS heap used:    ${heapMb.toFixed(1)} MB (part of RSS)`);
    console.log('==================================================\n');

    if (isCI) {
      if (!targetEmbedThroughputOk || !targetSearchLatencyOk) {
        console.error(chalk.red("CI Assertion Failure: Telemetry metrics did not satisfy performance spec thresholds."));
        process.exit(1);
      }
      console.log(chalk.green("CI Telemetry checks passed successfully."));
    }
  },

  // 5. RAG Pipeline verification test
  // Deprecated: a 3-query keyword check, kept until the Phase 3 evaluation replaces it.
  // Returns { passed, total } and sets process.exitCode = 1 when any query fails.
  async runRagPipelineTest({ groundTruth } = {}) {
    console.warn(chalk.yellow('rag-test is deprecated: it checks 3 fixed queries against videos you may not have ingested. It will be replaced by a proper evaluation; use `vidilearn evaluate` for retrieval metrics.'));
    // Resolved from the package, not the current folder, so it works from anywhere. The default
    // file lives in the repo (it is not in the npm package); pass --ground-truth to use your own.
    const gtPath = groundTruth
      ? path.resolve(groundTruth)
      : fileURLToPath(new URL('../../datasets/ground_truth/rag_ground_truth.json', import.meta.url));
    if (!fs.existsSync(gtPath)) {
      console.error(chalk.red(`Ground truth file not found: ${gtPath}`));
      console.error('Pass one with --ground-truth <file> (a JSON array of {query, expected_document, expected_keywords}).');
      process.exitCode = 1;
      return { passed: 0, total: 0 };
    }
    console.log(`Ground truth: ${gtPath}`);

    const testSuite = JSON.parse(fs.readFileSync(gtPath, 'utf8'));
    let totalPassed = 0;

    console.log(`\nEvaluating ${testSuite.length} Ground Truth queries...`);

    for (let testCase of testSuite) {
      console.log(`\nQuery: "${testCase.query}"`);
      const queryEmbedArr = await embeddingService.embed(testCase.query);
      const results = await dbService.search(testCase.query, queryEmbedArr[0].embedding, 3);
      
      const matchedDoc = results.find(r => r.title.toLowerCase().includes(testCase.expected_document.toLowerCase()));
      const bestChunk = results[0] ? results[0].text : '';
      
      const foundKeywords = testCase.expected_keywords.filter(kw => bestChunk.toLowerCase().includes(kw.toLowerCase()));
      const keywordSuccess = foundKeywords.length > 0;

      console.log(`- Top Retrieved: "${results[0] ? results[0].title : 'None'}" (Score: ${results[0] ? results[0].score.toFixed(2) : 0})`);
      console.log(`- Document Match : ${matchedDoc ? chalk.green('PASSED') : chalk.red('FAILED')}`);
      console.log(`- Keyword Matches: ${foundKeywords.length}/${testCase.expected_keywords.length} (${foundKeywords.join(', ')})`);

      if (matchedDoc && keywordSuccess) {
        totalPassed++;
      }
    }

    // A query passes when the expected document is in the top 3 AND the top chunk contains at least
    // one expected keyword. This is a pass rate, not precision.
    const passRate = testSuite.length ? (totalPassed / testSuite.length) * 100 : 0;
    const allPassed = totalPassed === testSuite.length;
    console.log('\n==================================================');
    console.log('            RAG-TEST (deprecated) RESULT');
    console.log('==================================================');
    console.log(`Pass rate: ${passRate.toFixed(1)}% (${totalPassed}/${testSuite.length})`);
    console.log(`Status   : ${allPassed ? chalk.green('PASSED') : chalk.red('FAILED')}`);
    console.log('==================================================\n');
    if (!allPassed) process.exitCode = 1;
    return { passed: totalPassed, total: testSuite.length };
  }
};
