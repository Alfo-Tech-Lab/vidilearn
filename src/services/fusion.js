import fs from 'fs';
import path from 'path';
import { dbService } from './db.js';
import { embeddingService } from './embedding.js';
import axios from 'axios';
import { resolveOutputFile, writeOutputFile } from './output.js';

export const fusionService = {
  async fuseKnowledge(topic, options = {}) {
    console.log(`Fusing local memory knowledge for topic: "${topic}"...`);
    
    // 1. Get semantic query embedding
    const queryEmbedArr = await embeddingService.embed(topic);
    const queryEmbedding = queryEmbedArr[0].embedding;

    // 2. Retrieve top matching chunks from multiple sources
    const results = await dbService.search(topic, queryEmbedding, 15, { groupByDocument: false }); // context for synthesis: keep several chunks per source
    
    if (results.length === 0) {
      throw new Error(`No matching local memory assets found for topic: "${topic}". Ingest related materials first.`);
    }

    // Classify by source type
    const sourceTypes = {};
    const sourcesList = [];
    results.forEach(r => {
      if (!sourceTypes[r.source_type]) sourceTypes[r.source_type] = 0;
      sourceTypes[r.source_type]++;
      if (!sourcesList.some(s => s.id === r.document_id)) {
        sourcesList.push({ id: r.document_id, title: r.title, url: r.url, type: r.source_type });
      }
    });

    console.log(`Retrieved ${results.length} chunks across ${sourcesList.length} unique sources.`);
    console.log('Sources breakdown:', sourceTypes);

    let synthesis = '';

    if (options.useOllama) {
      const contextText = results.map((r, idx) => `[Doc ${idx+1}: ${r.title} (${r.source_type})]\n${r.text}`).join('\n\n');
      
      const promptSynth = `Act as a synthesis engine. Review these resources about "${topic}". Synthesize a unified guide, highlighting consensus (points they all agree on) and contradictions (disagreements, differences in facts or figures).
Resources Context:
${contextText.slice(0, 8000)}`;

      try {
        const response = await axios.post(`${options.ollamaUrl || 'http://127.0.0.1:11434'}/api/generate`, {
          model: options.ollamaModel || 'qwen2.5',
          prompt: promptSynth,
          stream: false
        });
        synthesis = response.data.response;
      } catch (err) {
        console.warn("Ollama fusion failed, utilizing rule-based extraction.");
      }
    }

    if (synthesis) {
      synthesis = `### Synthesis (written by local LLM: ${options.ollamaModel || 'qwen2.5'})\n\n${synthesis}\n`;
    } else {
      // No LLM: quote the retrieved passages verbatim with their sources. Nothing is summarised or
      // inferred, so the report cannot claim agreement or contradictions that nobody checked.
      const note = options.useOllama
        ? 'Ollama was requested but did not answer, so this report contains extracts only.'
        : 'No LLM was used. These are the passages retrieved for the topic, quoted verbatim; they are not a summary.';
      synthesis = `### Extracts (no LLM)\n\n_${note}_\n\n`;
      results.forEach((r, idx) => {
        const text = String(r.text || '').replace(/\s+/g, ' ').trim();
        const quoted = text.length > 600 ? `${text.slice(0, 600)}…` : text;
        const where = r.url ? ` - ${r.url}` : '';
        synthesis += `${idx + 1}. Source: **${r.title}** (${r.source_type})${where}\n\n   > ${quoted}\n\n`;
      });
    }

    const outputFile = resolveOutputFile(options.output, `fusion_${topic.toLowerCase().replace(/[^a-z0-9]/g, '_')}.md`, { force: options.force });
    
    let report = `# Knowledge Fusion Report: ${topic}\n\n`;
    report += `Generated on: ${new Date().toLocaleDateString()}\n\n`;
    report += `## Content\n${synthesis}\n\n`;
    report += `## Sources\n`;
    sourcesList.forEach((s, idx) => {
      report += `${idx+1}. **${s.title}** (${s.type}) - URL: ${s.url || 'Local source'}\n`;
    });

    return writeOutputFile(outputFile, report, { force: options.force });
  }
};
