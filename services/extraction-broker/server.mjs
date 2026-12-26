import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { createExtractionClient } from "./extractor.mjs";

const client = createExtractionClient();
const token = String(process.env.WINDOW_EXTRACTION_BROKER_TOKEN || "");
const allowedOrigins = new Set(String(process.env.WINDOW_EXTRACTION_ALLOWED_ORIGINS || "").split(",").map((item) => item.trim()).filter(Boolean));
const port = Number(process.env.WINDOW_EXTRACTION_PORT || 8776);

function exact(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

async function body(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > 300_000) throw new Error("Request exceeds the extraction broker limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createExtractionHandler(extractionClient = client) {
  return async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/shadow-extraction") { response.writeHead(404).end(); return; }
    if (!token || !exact(request.headers.authorization, `Bearer ${token}`)) { response.writeHead(401).end(); return; }
    if (!allowedOrigins.has(String(request.headers.origin || ""))) { response.writeHead(403).end(); return; }
    try {
      const result = await extractionClient.shadow(await body(request));
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (token.length < 16 || !allowedOrigins.size) throw new Error("Exact extraction broker token and origins are required.");
  createServer(createExtractionHandler()).listen(port, "127.0.0.1");
}
