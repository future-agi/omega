/**
 * A recording embeddings server on 127.0.0.1 for the HTTP embedders' tests (OpenAI-compatible,
 * Cohere, Bedrock). Real sockets: the embedder under test builds its URL, headers and body exactly
 * as it would for the vendor, and the server records what arrived before answering with `respond`.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedEmbeddingsRequest {
  readonly method: string;
  /** The request path with its query, as the server received it. */
  readonly path: string;
  /** Header names lower-cased, as Node delivers them. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly rawBody: string;
  readonly body: Record<string, unknown>;
}

/** What the server sends back: JSON (status 200 unless set), raw text, or nothing at all ("hang"). */
export type EmbeddingsReply =
  | { readonly status?: number; readonly json: unknown }
  | { readonly status: number; readonly text: string }
  | "hang";

export interface EmbeddingsServer {
  /** `http://127.0.0.1:<port>`, no trailing slash. */
  readonly url: string;
  readonly requests: RecordedEmbeddingsRequest[];
  close(): Promise<void>;
}

/** Starts the server. `respond` gets each request and its 0-based position. */
export async function startEmbeddingsServer(
  respond: (request: RecordedEmbeddingsRequest, index: number) => EmbeddingsReply
): Promise<EmbeddingsServer> {
  const requests: RecordedEmbeddingsRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const headers: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      let body: Record<string, unknown> = {};
      try {
        body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }
      const recorded: RecordedEmbeddingsRequest = { method: req.method ?? "", path: req.url ?? "", headers, rawBody: raw, body };
      requests.push(recorded);
      const reply = respond(recorded, requests.length - 1);
      if (reply === "hang") return;
      if ("json" in reply) {
        res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.json));
      } else {
        res.writeHead(reply.status, { "content-type": "text/plain" });
        res.end(reply.text);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

/** A vector that encodes its text: `[length, 1, 0, …]` at `dims` numbers. */
export function lengthVector(text: string, dims: number): number[] {
  return [text.length, 1, ...new Array<number>(Math.max(0, dims - 2)).fill(0)];
}
