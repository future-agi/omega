// Test plumbing for openai.ts, gemini.ts and cli-recall.ts: a server on 127.0.0.1 that speaks the
// OpenAI embeddings API (POST /v1/embeddings) the way Ollama, LM Studio and OpenAI do, or at the path
// the Gemini API's OpenAI-compatible endpoint uses (POST /v1beta/openai/embeddings), and records what it
// received. Its vectors mark three concepts by keyword, so a paraphrase with no shared word still
// lands near the record it means. The embedder makes real HTTP requests to it.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { markTestFetch } from "@omega/core/testing";
export interface StandInRequest {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: { model: string; input: string[]; dimensions?: number };
}

export interface EmbeddingsStandIn {
  /** `http://127.0.0.1:<port>`: append `/v1` (or `/v1beta/openai`) for the embedder's `baseUrl`. */
  readonly url: string;
  readonly requests: readonly StandInRequest[];
  close(): Promise<void>;
}

const CONCEPTS = [
  /revenue|churn|business|perform|quarter|customer/i,
  /approv|sign|release|deploy|production/i,
  /office|floor|move/i
];

/** A vector of `dims` numbers: one per concept the text mentions, then a small constant. */
export function conceptVector(text: string, dims: number): number[] {
  const vector = new Array<number>(dims).fill(0);
  CONCEPTS.forEach((pattern, index) => {
    vector[index] = pattern.test(text) ? 1 : 0;
  });
  vector[CONCEPTS.length] = 0.05;
  return vector;
}

/**
 * Start the stand-in. Every vector it returns has `dims` numbers (768 is nomic-embed-text's length), and
 * it answers POST at `path` only.
 */
export async function startEmbeddingsStandIn(dims = 768, path = "/v1/embeddings"): Promise<EmbeddingsStandIn> {
  const requests: StandInRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const body = JSON.parse(raw) as StandInRequest["body"];
      requests.push({ path: req.url ?? "", authorization: req.headers.authorization, body });
      if (req.method !== "POST" || req.url !== path) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }));
        return;
      }
      const data = body.input.map((text, index) => ({ object: "embedding", index, embedding: conceptVector(text, dims) }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data, model: body.model }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

export interface CohereEmbedRequest {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: { model: string; texts: string[]; input_type: string; embedding_types: string[] };
}

/**
 * Replaces `fetch` with a stand-in for Cohere's Embed API (`POST <api>/v2/embed`) until `restore()`:
 * concept vectors of `dims` numbers under `embeddings.float`. Install it before the embedder is
 * built, as an embedder keeps the `fetch` it was built with.
 */
export function cohereEmbedStandIn(dims = 1536): { requests: CohereEmbedRequest[]; restore: () => void } {
  const requests: CohereEmbedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = JSON.parse(String(init?.body ?? "{}")) as CohereEmbedRequest["body"];
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization"), body });
    if (!url.endsWith("/v2/embed")) return Response.json({ message: `no route ${url}` }, { status: 404 });
    return Response.json({ id: "embed-1", embeddings: { float: body.texts.map((text) => conceptVector(text, dims)) }, texts: body.texts });
  }) as typeof fetch);
  return { requests, restore: () => { globalThis.fetch = original; } };
}
