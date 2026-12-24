import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { youtubeExtractor } from "../extractors/youtube.js";
import { articleExtractor } from "../extractors/article.js";
import { dbService } from "./db.js";
import { embeddingService } from "./embedding.js";
import { summarizeService } from "./summarize.js";
import { createRequire } from "module";

const PKG_VERSION = createRequire(import.meta.url)("../../package.json").version;

// stdout is the JSON-RPC channel for stdio MCP. Any console.log from a service (progress,
// duplicate notices, plugin messages) would corrupt the stream, so route all console output
// to stderr while the server runs.
function routeConsoleToStderr() {
  const toErr = (...args) => console.error(...args);
  console.log = toErr;
  console.info = toErr;
  console.debug = toErr;
  console.warn = toErr;
}

// Tool schemas are strict, and handleToolCall validates every call against them before running
// it, so a bad argument gets a specific INVALID_ARGUMENTS error instead of a crash.
const docId = { type: "integer", minimum: 1, description: "Document ID in database" };
export const TOOLS = [
  {
    name: "search_memory",
    description: "Hybrid keyword and semantic vector search in local memory",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 2000, description: "Search query" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Number of results, 1 to 50 (default 5)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_transcript",
    description: "Extract YouTube transcript text only",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", minLength: 1, maxLength: 2048, description: "YouTube video URL" },
        lang: { type: "string", minLength: 2, maxLength: 16, description: "Language code (default: en)" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "summarize_document",
    description: "Generate summary of a document in local memory",
    inputSchema: { type: "object", properties: { docId }, required: ["docId"], additionalProperties: false },
  },
  {
    name: "list_documents",
    description: "List all ingested documents in local memory",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "retrieve_chunks",
    description: "Retrieve all raw chunks belonging to a document ID",
    inputSchema: { type: "object", properties: { docId }, required: ["docId"], additionalProperties: false },
  },
  {
    name: "trace_chunk",
    description: "Trace chunk details by chunk UUID or ID",
    inputSchema: {
      type: "object",
      properties: { chunkId: { type: "string", minLength: 1, maxLength: 200, description: "Chunk UUID or database row ID" } },
      required: ["chunkId"],
      additionalProperties: false,
    },
  },
  {
    name: "validate_retrieval",
    description: "Run diagnostic checks on database dimensions and vector collapses",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "audit_vectors",
    description: "Audit database hashes for duplicate vectors and anomalies",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

/** Checks args against a tool's inputSchema (the subset these schemas use). Returns an error message or null. */
export function validateArgs(schema, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  for (const key of schema.required || []) {
    if (args[key] === undefined) return `${key} is required`;
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties[key];
    if (!rule) {
      if (schema.additionalProperties === false) return `${key} is not a known argument (expected: ${Object.keys(schema.properties).join(", ") || "none"})`;
      continue;
    }
    if (value === undefined) continue;
    if (rule.type === "string") {
      if (typeof value !== "string") return `${key} must be a string`;
      if (rule.minLength !== undefined && value.length < rule.minLength) return `${key} must be at least ${rule.minLength} characters`;
      if (rule.maxLength !== undefined && value.length > rule.maxLength) return `${key} must be at most ${rule.maxLength} characters`;
    } else if (rule.type === "integer") {
      const range = rule.maximum !== undefined ? `from ${rule.minimum} to ${rule.maximum}` : `of at least ${rule.minimum}`;
      if (typeof value !== "number" || !Number.isInteger(value)) return `${key} must be an integer ${range}`;
      if ((rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum)) return `${key} must be an integer ${range}`;
    }
  }
  return null;
}

function invalidArguments(message) {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: { code: "INVALID_ARGUMENTS", message } }, null, 2) }],
    isError: true,
  };
}

export async function startMcpServer() {
  routeConsoleToStderr();
  const server = new Server(
    {
      name: "vidilearn",
      version: PKG_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    handleToolCall(request.params.name, request.params.arguments ?? {}));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Vidilearn MCP Server running on stdio");
}

/** Runs one MCP tool call and returns the MCP result object. Exported for tests. */
export async function handleToolCall(name, args = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (tool) {
    const problem = validateArgs(tool.inputSchema, args);
    if (problem) return invalidArguments(problem);
  }

  try {
    if (name === "search_memory") {
      const queryEmbedArr = await embeddingService.embed(args.query);
      const dbResults = await dbService.search(args.query, queryEmbedArr[0].embedding, args.limit || 5);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            results: dbResults.map(r => ({
              documentId: r.document_id,
              score: parseFloat(r.score.toFixed(4)),
              chunk: r.text,
              timestamp: r.metadata.timestamp || 0
            }))
          }, null, 2)
        }],
      };
    } else if (name === "get_transcript") {
      try {
        const transcript = await youtubeExtractor.getTranscript(args.url, { lang: args.lang });
        if (!transcript) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: {
                  code: "TRANSCRIPT_NOT_FOUND",
                  message: "No subtitles available for this video."
                }
              }, null, 2)
            }],
            isError: true
          };
        }
        return {
          content: [{ type: "text", text: transcript }],
        };
      } catch (e) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: {
                code: e.code === "VIDILEARN_URL_NOT_ALLOWED" ? "VIDILEARN_URL_NOT_ALLOWED" : "TRANSCRIPT_NOT_FOUND",
                message: e.message
              }
            }, null, 2)
          }],
          isError: true
        };
      }
    } else if (name === "summarize_document") {
      const stmt = dbService.db.prepare("SELECT text FROM chunks WHERE document_id = ?");
      const chunks = stmt.all(args.docId);
      if (chunks.length === 0) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: {
                code: "DOCUMENT_NOT_FOUND",
                message: `No document chunks found for ID: ${args.docId}`
              }
            }, null, 2)
          }],
          isError: true
        };
      }
      const text = chunks.map(c => c.text).join('\n');
      const summary = await summarizeService.summarize(text, 'bullet');
      return {
        content: [{ type: "text", text: summary }],
      };
    } else if (name === "list_documents") {
      const docs = dbService.getAllDocuments();
      return {
        content: [{ type: "text", text: JSON.stringify(docs, null, 2) }],
      };
    } else if (name === "retrieve_chunks") {
      const stmt = dbService.db.prepare("SELECT * FROM chunks WHERE document_id = ?");
      const chunks = stmt.all(args.docId);
      return {
        content: [{ type: "text", text: JSON.stringify(chunks, null, 2) }],
      };
    } else if (name === "trace_chunk") {
      const stmt = dbService.db.prepare("SELECT c.*, d.title, d.url FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.chunk_uuid = ? OR c.id = ?");
      const chunk = stmt.get(args.chunkId, args.chunkId);
      if (!chunk) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: {
                code: "CHUNK_NOT_FOUND",
                message: `No chunk found matching ID or UUID: ${args.chunkId}`
              }
            }, null, 2)
          }],
          isError: true
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(chunk, null, 2) }]
      };
    } else if (name === "validate_retrieval") {
      const chunks = dbService.db.prepare("SELECT * FROM chunks").all();
      let validCount = 0;
      let wrongDimension = 0;
      chunks.forEach(c => {
        const floatArr = new Float32Array(c.embedding.buffer, c.embedding.byteOffset, c.embedding.byteLength / 4);
        if (floatArr.length !== 384) wrongDimension++;
        else validCount++;
      });
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            totalChecked: chunks.length,
            validCount,
            invalidSizeCount: wrongDimension,
            status: wrongDimension === 0 ? "CLEAN" : "ANOMALOUS"
          }, null, 2)
        }]
      };
    } else if (name === "audit_vectors") {
      const chunks = dbService.db.prepare("SELECT hash FROM chunks").all();
      const hashes = new Set();
      let duplicates = 0;
      chunks.forEach(c => {
        if (hashes.has(c.hash)) duplicates++;
        else hashes.add(c.hash);
      });
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            totalScanned: chunks.length,
            duplicates,
            ...dbService.getMetadataIntegrity()
          }, null, 2)
        }]
      };
    } else {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: {
              code: "UNKNOWN_TOOL",
              message: `The tool ${name} is unrecognized.`
            }
          }, null, 2)
        }],
        isError: true
      };
    }
  } catch (error) {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          error: {
            code: "FATAL_ERROR",
            message: error.message
          }
        }, null, 2)
      }],
      isError: true,
    };
  }
}
