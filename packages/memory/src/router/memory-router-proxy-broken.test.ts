import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listActionEpisodes } from "../living/action-ledger.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { createMemoryRouterProxy } from "./memory-router-proxy.js";

const HEADERS = {
  "x-omega-org-id": "org-a",
  "x-omega-user-id": "user-a",
  "x-omega-agent-id": "agent-a",
  "x-omega-workspace-id": "ws-a",
  "content-type": "application/json",
};
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("the memory router's proxy when something breaks off", () => {
  it("passes a broken stream on as broken, and learns nothing from it", async () => {
    const upstreamBaseUrl = await listen(
      createServer((req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Half an ans" } }] })}\n\n`,
        );
        setTimeout(() => res.destroy(), 30);
      }),
    );
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const proxy = createMemoryRouterProxy({ store, upstreamBaseUrl });
    const server = await proxy.listen();
    closers.push(async () => await server.close());
    const answer = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    await expect(answer.text()).rejects.toThrow();
    await proxy.drainPendingWrites();
    const episodes = await listActionEpisodes(store, {
      orgId: "org-a",
      ownerId: "user-a",
      agentId: "agent-a",
      workspaceId: "ws-a",
    });
    expect(episodes).toEqual([]);
  });

  for (const [end, gap] of [
    ["closes", 0],
    ["closes", 60],
    ["breaks off", 30],
  ] as const) {
    it(`learns a whole answer whose caller leaves at the end mark, when the model ${end} ${gap} ms later`, async () => {
      const upstreamBaseUrl = await listen(
        createServer((req, res) => {
          req.resume();
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "the whole answer" } }] })}\n\ndata: [DONE]\n\n`,
          );
          setTimeout(() => (end === "closes" ? res.end() : res.destroy()), gap);
        }),
      );
      const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
      const proxy = createMemoryRouterProxy({ store, upstreamBaseUrl });
      const server = await proxy.listen();
      closers.push(async () => await server.close());
      const caller = new AbortController();
      const answer = await fetch(`${server.url}/v1/chat/completions`, {
        method: "POST",
        headers: HEADERS,
        signal: caller.signal,
        body: JSON.stringify({
          model: "m",
          stream: true,
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      const reader = answer.body!.getReader();
      let text = "";
      while (!text.includes("[DONE]"))
        text += new TextDecoder().decode((await reader.read()).value);
      caller.abort();
      await expect
        .poll(
          async () => {
            await proxy.drainPendingWrites();
            return JSON.stringify(
              await listActionEpisodes(store, {
                orgId: "org-a",
                ownerId: "user-a",
                agentId: "agent-a",
                workspaceId: "ws-a",
              }),
            );
          },
          { timeout: 5_000 },
        )
        .toContain("whole answer");
    });
  }

  it("answers 400 to an address that cannot be read", async () => {
    const proxy = createMemoryRouterProxy({
      store: new InMemoryMemoryStore({ tenancy: "multi-tenant" }),
      upstreamBaseUrl: "http://127.0.0.1:1",
    });
    const server = await proxy.listen();
    closers.push(async () => await server.close());
    const text = await new Promise<string>((resolve) => {
      let got = "";
      const socket = connect(server.port, "127.0.0.1", () =>
        socket.write("GET // HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n"),
      );
      socket.on("data", (chunk) => {
        got += String(chunk);
      });
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(got));
    });
    expect(text).toMatch(/^HTTP\/1\.1 400 /);
  });
});
