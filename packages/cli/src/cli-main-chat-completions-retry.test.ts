// `--provider chat-completions` builds its provider with the same retry wrapper as the vendor providers: a model call
// whose socket is closed before any response is sent again, and OMEGA_MODEL_RETRY=off leaves the wrapper out.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { isRetryingModelProvider, type ModelRequest } from "@omega/core";
import { createProvider } from "./index.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
});

/** A Chat Completions stub whose first `resets` requests have their socket destroyed before any response. */
async function stub(resets: number): Promise<{ baseUrl: string; requests: () => number }> {
  let requests = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests += 1;
    if (requests <= resets) { req.socket.destroy(); return; }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c", object: "chat.completion", created: 0, model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "stub answer" }, finish_reason: "stop" }] }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests: () => requests };
}

const request = { agent: { name: "cc", instructions: "", model: "m" }, messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

describe("--provider chat-completions retry wrapper", () => {
  it("builds a retrying provider when model retry is on", () => {
    const setup = createProvider(["--provider", "chat-completions", "--base-url", "http://127.0.0.1:9/v1", "--model", "m"], {});
    expect(isRetryingModelProvider(setup.provider)).toBe(true);
    expect(setup.id).toBe("omega-gateway");
    expect(setup.provider.id).toBe("omega-gateway");
  });

  it("builds the bare provider when model retry is off", () => {
    const setup = createProvider(["--provider", "chat-completions", "--base-url", "http://127.0.0.1:9/v1", "--model", "m"], { OMEGA_MODEL_RETRY: "off" });
    expect(isRetryingModelProvider(setup.provider)).toBe(false);
  });

  it("a call whose socket is closed once before any response, then answered, completes", async () => {
    const server = await stub(1);
    const setup = createProvider(["--provider", "chat-completions", "--base-url", server.baseUrl, "--model", "m"], {});
    const response = await setup.provider.generate(request);
    expect(response.content).toBe("stub answer");
    expect(server.requests()).toBe(2);
  }, 20_000);
});
