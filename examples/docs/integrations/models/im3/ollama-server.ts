// Test plumbing for ollama.ts: a server on 127.0.0.1 that speaks Ollama's native POST /api/chat,
// standing in for Ollama. It answers each request with the next scripted turn, as newline-delimited
// JSON when the request streams (Ollama's default) and as one object when it does not, and records
// what it received. The provider makes real HTTP requests to it.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

/** One model turn: the chunks of `message` it streams, then the closing counts. */
export interface OllamaTurn {
  readonly chunks: readonly Record<string, unknown>[];
  readonly promptEvalCount: number;
  readonly evalCount: number;
}

export interface OllamaServer {
  /** The server's root, as `createOllamaChatProvider` takes it: no `/v1`, no `/api`. */
  readonly baseUrl: string;
  readonly requests: readonly ReceivedRequest[];
  close(): Promise<void>;
}

function lines(model: string, turn: OllamaTurn): string[] {
  const at = "2026-10-02T09:00:00Z";
  return [
    ...turn.chunks.map((message) => JSON.stringify({ model, created_at: at, message: { role: "assistant", ...message }, done: false })),
    JSON.stringify({
      model,
      created_at: at,
      message: { role: "assistant", content: "" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: turn.promptEvalCount,
      eval_count: turn.evalCount
    })
  ];
}

/** Start the server. `turns` answer the requests in order; a request past the last gets a 500. */
export async function startOllamaServer(turns: readonly OllamaTurn[]): Promise<OllamaServer> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method ?? "", path: req.url ?? "", authorization: req.headers.authorization, body });
      const turn = turns[requests.length - 1];
      if (req.method !== "POST" || req.url !== "/api/chat" || turn === undefined) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no scripted turn for request ${requests.length}` }));
        return;
      }
      const model = String(body.model);
      if (body.stream === false) {
        const message = Object.assign({ role: "assistant", content: "" }, ...turn.chunks) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model, message, done: true, done_reason: "stop", prompt_eval_count: turn.promptEvalCount, eval_count: turn.evalCount }));
        return;
      }
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${lines(model, turn).join("\n")}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}
