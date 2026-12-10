// The long-horizon idle limit (LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS, 900 s) is passed as a provider's `timeoutMs` by
// Harbor, `omega agents`, the code-worker CLI and the long-horizon harness profiles; the core default stays 300 s.
// The behavioural cases prove, at scale (200 ms vs 5,000 ms against a server that holds its headers for 800 ms), that
// the `timeoutMs` the product sets is the limit a call gets: the longer one lets a slow first byte through, the
// shorter one aborts. A real local server is used so the wait is on response headers, as behind a header-holding proxy.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MODEL_HTTP_IDLE_TIMEOUT_MS } from "./model-http-fetch.js";
import { ChatCompletionsCompatibleProvider, DEFAULT_MODEL_REQUEST_TIMEOUT_MS, LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS } from "./models.js";
import type { ModelRequest } from "./types.js";

const HOLD_HEADERS_MS = 800;
const request: ModelRequest = {
  agent: { id: "fixture", name: "fixture", instructions: "Reply briefly.", model: "fixture", tools: [] },
  messages: [{ role: "user", content: "think for a while" }], tools: [], modalities: ["text"]
};

let server: Server | undefined;

afterEach(async () => {
  const open = server;
  server = undefined;
  if (open === undefined) return;
  open.closeAllConnections();
  await new Promise<void>((resolve) => open.close(() => resolve()));
});

/** A local chat-completions server that sends nothing, headers included, for HOLD_HEADERS_MS, then answers. */
async function headerHoldingServer(): Promise<string> {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "fixture", object: "chat.completion", created: 1, model: "fixture",
          choices: [{ index: 0, message: { role: "assistant", content: "late answer" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }));
      }, HOLD_HEADERS_MS);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
}

describe("LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS", () => {
  it("is 900,000 ms, the transport's own idle limit, while the core adapter default stays 300,000 ms", () => {
    expect(LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS).toBe(900_000);
    expect(LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS).toBe(DEFAULT_MODEL_HTTP_IDLE_TIMEOUT_MS);
    expect(DEFAULT_MODEL_REQUEST_TIMEOUT_MS).toBe(300_000);
  });
});

describe("a provider's timeoutMs against a server that holds its headers (scaled)", () => {
  it("the longer idle limit lets the late first byte through and the call completes", async () => {
    const baseUrl = await headerHoldingServer();
    const provider = new ChatCompletionsCompatibleProvider({ id: "fixture", model: "fixture", baseUrl, apiKey: "k", timeoutMs: 5_000 });
    const response = await provider.generate(request);
    expect(response.content).toBe("late answer");
  }, 15_000);

  it("the shorter idle limit aborts the same call before the first byte", async () => {
    const baseUrl = await headerHoldingServer();
    const provider = new ChatCompletionsCompatibleProvider({ id: "fixture", model: "fixture", baseUrl, apiKey: "k", timeoutMs: 200 });
    const error = await provider.generate(request).then(() => undefined, (caught: unknown) => caught as Error);
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toContain("200 ms");
  }, 15_000);
});
