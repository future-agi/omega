/**
 * Plumbing for the local-model fix: a loopback server that answers Chat Completions requests the
 * way Ollama, LM Studio and vLLM do, with one text reply, as an event stream or as JSON. It records
 * every request it receives.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ChatServer {
  readonly baseUrl: string;
  readonly requests: { readonly path: string; readonly body: Record<string, unknown>; readonly authorization?: string }[];
  close(): Promise<void>;
}

export async function chatServer(text: string): Promise<ChatServer> {
  const requests: ChatServer["requests"] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8").on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      const authorization = request.headers.authorization;
      requests.push({ path: request.url ?? "", body, ...(authorization !== undefined ? { authorization } : {}) });
      const model = String(body.model);
      const usage = { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 };
      if (body.stream === true) {
        const chunk = (delta: unknown, finish: string | null) =>
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "c1", object: "chat.completion", model,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
