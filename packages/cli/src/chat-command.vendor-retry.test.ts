import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, createProviderFromModel } from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { useOwnOmegaHome } from "./chat/own-omega-home.test-helper.js";

useOwnOmegaHome();

/**
 * DC-01: a vendor that answers 429 must be called at most the transport policy's attempts
 * (3 retries + 1 = 4). Before the fix the chat turn loop re-ran the whole turn on top of the model
 * retry wrapper: (3 + 1) x (3 + 1) = 16 real requests. A real HTTP server counts the requests.
 */
describe("chat line mode: vendor retries do not stack", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function vendor(status: number, body: string): Promise<{ hits: () => number; url: string }> {
    let hits = 0;
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        hits += 1;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(body);
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return { hits: () => hits, url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` };
  }

  function providerFor(url: string) {
    const toLocal: typeof fetch = (input, init) => {
      const original = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return fetch(`${url}${original.pathname}${original.search}`, init);
    };
    return createProviderFromModel("openai:gpt-4o-mini", {
      apiKey: "sk-local-test",
      fetch: toLocal,
      retry: { baseDelayMs: 1, maxDelayMs: 2 }
    });
  }

  async function chatOnce(provider: ReturnType<typeof providerFor>): Promise<{ code: number; text: string }> {
    const chunks: string[] = [];
    const lines = ["hello", "/exit"];
    const code = await chatCommand(["--model", "openai:gpt-4o-mini"], {
      isTty: false,
      workspace: mkdtempSync(path.join(tmpdir(), "omega-vendor-retry-")),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      sleep: async () => {},
      provider,
      stdout: { write: (c: string) => (chunks.push(String(c)), true) } as never,
      stdin: (async function* () { for (const l of lines) yield `${l}\n`; })() as never
    });
    if (process.env.DBG) console.log(chunks.join("").slice(-1500));
    return { code, text: chunks.join("") };
  }

  it("a vendor that always answers 429 is called exactly the policy's 4 times", async () => {
    const v = await vendor(429, JSON.stringify({ error: { message: "slow down", type: "rate_limit_exceeded" } }));
    await chatOnce(providerFor(v.url));
    expect(v.hits()).toBe(4);
  }, 60_000);

  it("a 500 (not safe to resend) is sent once", async () => {
    const v = await vendor(500, JSON.stringify({ error: { message: "boom" } }));
    await chatOnce(providerFor(v.url));
    expect(v.hits()).toBe(1);
  }, 60_000);
});
