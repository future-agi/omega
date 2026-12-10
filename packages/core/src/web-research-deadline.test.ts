import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createBraveSearchPort,
  createHttpWebFetchPort,
  createWebFetchTool,
  createWebSearchTool,
  type WebFetchPort,
  type WebSearchPort
} from "./web-research.js";
import type { ToolExecutionContext } from "./types.js";

/**
 * THE HANG. The owner asked an ordinary question, the agent ran a web search, and the turn never
 * came back — "it did web search and stuck on fetch ... its not returing result".
 *
 * The cause was not a network failure. Node's `fetch` has NO default timeout, so a server that
 * accepts the TCP connection and then never writes a response parks the promise for as long as the
 * socket stays open. Nothing throws, nothing rejects, nothing to catch — the tool simply never
 * returns and the turn is dead. Every fetch in the web stack was unbounded.
 *
 * These tests hold the deadline at both layers by REPRODUCING the condition rather than mocking it:
 * a real socket that accepts and stays silent, and a port that never settles.
 */

/** A server that accepts the connection and deliberately never responds. The exact failure mode. */
let silent: Server;
let silentUrl: string;

beforeAll(async () => {
  silent = createServer(() => {
    /* accept, hold the socket open, never write a response */
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address() as AddressInfo;
  silentUrl = `http://127.0.0.1:${port}/search`;
});

afterAll(async () => {
  // closeAllConnections is required: the held-open sockets would keep the server alive otherwise.
  silent.closeAllConnections?.();
  await new Promise<void>((resolve) => silent.close(() => resolve()));
});

describe("the web path cannot hang the turn", () => {
  it("REQUEST layer: a silent server aborts instead of parking forever", async () => {
    const searchPort = createBraveSearchPort({
      apiKey: "test-key",
      endpoint: silentUrl,
      timeoutMs: 250
    });
    const tool = createWebSearchTool(searchPort);

    const started = Date.now();
    const result = (await tool.execute({ query: "what's the weather" })) as { ok: boolean; error?: string };
    const elapsed = Date.now() - started;

    // FAIL-CLOSED, not fail-silent: a repairable result the agent can react to and report.
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/web_search failed/i);
    // Without the signal this never resolves at all; the bound proves the abort fired.
    expect(elapsed).toBeLessThan(5_000);
  }, 20_000);

  it("REQUEST layer: the pinned native web_fetch transport preserves the abort deadline", async () => {
    const fetchPort = createHttpWebFetchPort({
      allowPrivateNetworkForTesting: true,
      timeoutMs: 250
    });
    const tool = createWebFetchTool(fetchPort);

    const started = Date.now();
    const result = (await tool.execute({ url: silentUrl })) as { ok: boolean; error?: string };
    const elapsed = Date.now() - started;

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/web_fetch failed/i);
    expect(elapsed).toBeLessThan(5_000);
  }, 20_000);

  it("TOOL layer: a port that ignores its signal still cannot hang the turn", async () => {
    // A custom port is free to ignore the request deadline — wedge in parsing, redirects, or its own
    // retry loop. The tool-layer bound is what makes that survivable, so it is tested independently.
    const neverSettles: WebSearchPort = {
      id: "never-settles",
      search: () => new Promise(() => { /* never resolves, never rejects */ })
    };
    const tool = createWebSearchTool(neverSettles, { deadlineMs: 200 });

    const result = (await tool.execute({ query: "status" })) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out after 200ms/i);
  }, 20_000);

  it("TOOL layer: web_fetch is bounded on the same terms", async () => {
    const neverSettles: WebFetchPort = {
      id: "never-settles",
      fetchPage: () => new Promise(() => { /* never resolves */ })
    };
    const tool = createWebFetchTool(neverSettles, { deadlineMs: 200 });
    let artifactWrites = 0;
    const context = {
      sandbox: {
        async writeFile() {
          artifactWrites += 1;
        }
      }
    } as unknown as ToolExecutionContext;

    const result = (await tool.execute(
      { url: "https://example.test/doc" },
      context
    )) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out after 200ms/i);
    expect(artifactWrites).toBe(0);
  }, 20_000);

  it("artifact persistence cannot hang a successful web_fetch or claim an incomplete file", async () => {
    const fast: WebFetchPort = {
      id: "fast",
      async fetchPage(url) {
        return { url, title: "Data", text: "preview", truncated: true, rawBody: "complete response" };
      }
    };
    const context = {
      sandbox: {
        writeFile: () => new Promise<void>(() => { /* never resolves */ })
      }
    } as unknown as ToolExecutionContext;
    const tool = createWebFetchTool(fast, { deadlineMs: 200 });

    const started = Date.now();
    const result = (await tool.execute(
      { url: "https://example.test/data" },
      context
    )) as {
      ok: boolean;
      text?: string;
      artifact?: { saved?: boolean; complete?: boolean; reason?: string };
    };

    expect(result.ok).toBe(true);
    expect(result.text).toBe("preview");
    expect(result.artifact).toMatchObject({
      saved: false,
      complete: false,
      reason: "sandbox_write_failed"
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  it("a healthy backend is untouched by the deadline", async () => {
    // The bound must not cost a working search anything, or it trades one defect for another.
    const fast: WebSearchPort = {
      id: "fast",
      search: async () => [{ title: "T", url: "https://example.test", snippet: "S" }]
    };
    const tool = createWebSearchTool(fast, { deadlineMs: 200 });
    const result = (await tool.execute({ query: "weather" })) as { ok: boolean; resultCount?: number };
    expect(result.ok).toBe(true);
    expect(result.resultCount).toBe(1);
  });
});
