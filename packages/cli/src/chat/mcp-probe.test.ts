import { McpHttpClient } from "@omega/core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpClient } from "@omega/core";
import {
  describeMcpProbeAuth,
  formatMcpAddProbeNote,
  formatMcpBridgeOfferToolList,
  formatMcpProbeStatus,
  formatMcpTestReport,
  mcpBridgeOfferAnswer,
  mcpTestJsonReceipt,
  probeMcpServer
} from "./mcp-probe.js";
import { setMcpSecret } from "./mcp-secrets.js";

// Every test isolates OMEGA_HOME: the auth description + failure classifier consult the in-chat
// secret store (names only), and the developer's real ~/.omega must never leak into assertions.
let home: string;
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, ...extra });
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "omega-probe-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

/** A clock that returns the scripted instants in order (then keeps returning the last one). */
function scriptedNow(instants: readonly number[]): () => number {
  let i = 0;
  return () => instants[Math.min(i++, instants.length - 1)]!;
}

function fakeClient(tools: readonly string[], onClose?: () => void): McpClient {
  return {
    async listTools() {
      return tools.map((name) => ({ name, description: `${name} tool`, inputSchema: { type: "object" as const } }));
    },
    async callTool() {
      return { content: [] };
    },
    async close() {
      onClose?.();
    }
  };
}

function throwingClient(message: string, onClose?: () => void): McpClient {
  return {
    async listTools() { throw new Error(message); },
    async callTool() { return { content: [] }; },
    ...(onClose !== undefined ? { async close() { onClose(); } } : {})
  };
}

describe("probeMcpServer — connect + list + latency, no config write", () => {
  it.each([
    ["a command", { command: "API_TOKEN=FAKE-VALUE srv" }, "spawn API_TOKEN=FAKE-VALUE srv ENOENT", "API_TOKEN=[hidden]"],
    ["an address", { url: "https://u:FAKE-VALUE@h.example/mcp" }, "cannot open https://u:FAKE-VALUE@h.example/mcp", "https://[hidden]@h.example/mcp"]
  ])("shows %s inside the error text without its values", async (_what, server, message, shown) => {
    const result = await probeMcpServer({ name: "db", ...server }, { mcpClientFactory: () => throwingClient(message), env: env() });
    expect(JSON.stringify(result)).not.toContain("FAKE-VALUE");
    expect(result).toMatchObject({ connected: false, error: expect.stringContaining(shown), note: expect.stringContaining(shown) });
  });

  it("connects, counts tools, sorts names, and times the round trip with the injected clock", async () => {
    const result = await probeMcpServer(
      { name: "notion", command: "notion-mcp" },
      { mcpClientFactory: () => fakeClient(["write", "search"]), now: scriptedNow([1000, 1312]), env: env() }
    );
    expect(result.connected).toBe(true);
    if (!result.connected) throw new Error("unreachable");
    expect(result.transport).toBe("stdio");
    expect(result.latencyMs).toBe(312);
    expect(result.toolCount).toBe(2);
    expect(result.toolNames).toEqual(["search", "write"]); // sorted
  });

  it("closes the probe client on success AND on failure (never leaks a spawned server)", async () => {
    let closed = 0;
    await probeMcpServer(
      { name: "ok", command: "x" },
      { mcpClientFactory: () => fakeClient(["a"], () => { closed += 1; }), env: env() }
    );
    expect(closed).toBe(1);
    await probeMcpServer(
      { name: "bad", command: "x" },
      { env: env(), mcpClientFactory: () => throwingClient("connection refused", () => { closed += 1; }) }
    );
    expect(closed).toBe(2);
  });

  it("classifies a failure through the shipped taxonomy — a missing placeholder key reads as needs-key", async () => {
    const result = await probeMcpServer(
      { name: "notion", command: "notion-mcp", env: { NOTION_TOKEN: "" } },
      { env: env(), mcpClientFactory: () => throwingClient("connection refused") } // NOTION_TOKEN unset → needs-key
    );
    expect(result.connected).toBe(false);
    if (result.connected) throw new Error("unreachable");
    expect(result.failure).toBe("needs-key");
    expect(result.note).toContain("NOTION_TOKEN");
    expect(result.error).toContain("connection refused");
  });

  it("a hung server times out (bounded probe) and classifies as timeout", async () => {
    const result = await probeMcpServer(
      { name: "hung", command: "x" },
      {
        env: env(),
        timeoutMs: 25,
        mcpClientFactory: () => ({
          listTools: () => new Promise<never>(() => { /* hangs forever */ }),
          async callTool() { return { content: [] }; }
        })
      }
    );
    expect(result.connected).toBe(false);
    if (result.connected) throw new Error("unreachable");
    expect(result.failure).toBe("timeout");
  });

  it("http targets report the http transport", async () => {
    const result = await probeMcpServer(
      { name: "remote", url: "https://mcp.example.com" },
      { mcpClientFactory: () => fakeClient(["ping"]), env: env() }
    );
    expect(result.connected).toBe(true);
    expect(result.transport).toBe("http");
  });
});

describe("`/mcp add` probe copy — the receipt after the caller persisted the entry", () => {
  it("success = the spec'd bridge-now offer with real latency + tool count", async () => {
    const probe = await probeMcpServer(
      { name: "notion", command: "notion-mcp" },
      { mcpClientFactory: () => fakeClient(Array.from({ length: 12 }, (_, i) => `t${i}`)), now: scriptedNow([0, 312]), env: env() }
    );
    expect(formatMcpAddProbeNote("notion", probe)).toBe(
      `✓ "notion" connected (312ms) · 12 tools — bridge now? [Y/n/select]`
    );
  });

  it("singular tool count reads as '1 tool'", async () => {
    const probe = await probeMcpServer(
      { name: "one", command: "x" },
      { mcpClientFactory: () => fakeClient(["only"]), now: scriptedNow([0, 5]), env: env() }
    );
    expect(formatMcpProbeStatus(probe)).toBe("connected (5ms) · 1 tool");
  });

  it("failure = saved-disabled receipt + the classified fix + the real recovery commands", async () => {
    const probe = await probeMcpServer(
      { name: "notion", command: "notion-mcp", env: { NOTION_TOKEN: "" } },
      { env: env(), mcpClientFactory: () => throwingClient("401 unauthorized") }
    );
    const note = formatMcpAddProbeNote("notion", probe);
    expect(note).toContain(`✗ "notion" didn't connect — saved disabled`);
    expect(note).toContain("needs its key"); // the classified headline IS the fix
    expect(note).toContain("/mcp enable notion");
    expect(note).toContain("omega mcp test notion");
  });
});

describe("bridge-now offer answers (pure)", () => {
  it("Enter/empty and y/yes bridge (the capital-Y default); n/no skips; s/select selects; anything else dismisses", () => {
    for (const yes of ["", "y", "Y", "yes", "YES", "  y  "]) {
      expect(mcpBridgeOfferAnswer(yes)).toBe("bridge");
    }
    for (const no of ["n", "N", "no"]) {
      expect(mcpBridgeOfferAnswer(no)).toBe("skip");
    }
    for (const sel of ["s", "select", "SELECT", "sel"]) {
      expect(mcpBridgeOfferAnswer(sel)).toBe("select");
    }
    expect(mcpBridgeOfferAnswer("what's the weather")).toBe("dismiss");
    expect(mcpBridgeOfferAnswer("/queue")).toBe("dismiss");
  });

  it("`select` lists the probed tools capped at 8 (+N more) and re-asks without promising absent UI", () => {
    const names = Array.from({ length: 12 }, (_, i) => `tool_${i}`);
    const line = formatMcpBridgeOfferToolList({ name: "notion", toolNames: names });
    expect(line).toContain(`"notion" — 12 tools:`);
    expect(line).toContain("tool_7");
    expect(line).not.toContain("tool_8"); // capped
    expect(line).toContain("+4 more");
    expect(line).toContain("bridge all? [Y/n]");
    expect(formatMcpBridgeOfferToolList({ name: "e", toolNames: [] })).toContain("(none reported)");
  });
});

describe("auth description — names + set/missing only, never a value", () => {
  it("http bearer: env-set vs missing", () => {
    expect(describeMcpProbeAuth({ name: "r", url: "https://x", authTokenEnv: "TOK" }, env({ TOK: "supersecret" })))
      .toBe("bearer TOK (set in env)");
    expect(describeMcpProbeAuth({ name: "r", url: "https://x", authTokenEnv: "TOK" }, env()))
      .toBe("bearer TOK (missing)");
  });

  it("a placeholder satisfied by the in-chat secret store reads 'set in secret store'", () => {
    setMcpSecret("NOTION_TOKEN", "supersecret", env());
    const line = describeMcpProbeAuth({ name: "notion", command: "x", env: { NOTION_TOKEN: "" } }, env());
    expect(line).toBe("env NOTION_TOKEN (set in secret store)");
    expect(line).not.toContain("supersecret");
  });

  it("no credentials configured reads 'none required'; fixed env values are counted, not printed", () => {
    expect(describeMcpProbeAuth({ name: "fs", command: "x" }, env())).toBe("none required");
    const line = describeMcpProbeAuth({ name: "fs", command: "x", env: { MODE: "fast" } }, env());
    expect(line).toBe("1 env value configured");
    expect(line).not.toContain("fast");
  });
});

describe("omega mcp test report + JSON receipt", () => {
  it("prints transport/auth/latency/tool count on success", async () => {
    const server = { name: "notion", command: "notion-mcp", args: ["--std"] };
    const probe = await probeMcpServer(server, {
      mcpClientFactory: () => fakeClient(["search", "write"]),
      now: scriptedNow([0, 312]),
      env: env()
    });
    const report = formatMcpTestReport(server, probe, "user", env());
    expect(report).toContain(`MCP probe "notion" (user scope)`);
    expect(report).toContain("transport: stdio · notion-mcp --std");
    expect(report).toContain("auth:      none required");
    expect(report).toContain("status:    ✓ connected (312ms) · 2 tools");
    expect(report).toContain("tools:     2 — search, write");
  });

  it("failure report carries the classified note, the disabled state, and a retry line", async () => {
    const server = { name: "broke", command: "broke-mcp", enabled: false as const };
    const probe = await probeMcpServer(server, {
      env: env(),
      mcpClientFactory: () => throwingClient("connection refused"),
      surface: "line"
    });
    const report = formatMcpTestReport(server, probe, "user", env());
    expect(report).toContain("status:    ✗ not connected");
    expect(report).toContain("enabled:   no (config kept — omega mcp enable broke re-enables)");
    expect(report).toContain(`MCP "broke"`); // classified note included
    expect(report).toContain("retry:     omega mcp test broke");
    // REVIEW-33 class: a line surface never advertises the TUI-only /mcp key.
    expect(report).not.toContain("/mcp key");
  });

  it("an unreachable remote server is named with its address and the network's reason", async () => {
    const server = { name: "docs", url: "https://docs.example/mcp" };
    const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    const fetchImpl = (async () => { throw refused; }) as unknown as typeof fetch;
    const probe = await probeMcpServer(server, {
      env: env(), surface: "line", mcpClientFactory: () => new McpHttpClient({ url: server.url, fetch: fetchImpl })
    });
    const report = formatMcpTestReport(server, probe, "user", env());
    expect(report).toContain('MCP "docs" could not be reached — check its address (omega mcp get docs) and your network');
    expect(report).toContain("details: MCP server 'docs' unavailable: MCP HTTP request failed (");
    expect(report).toContain("docs.example");
    expect(report).toContain("ECONNREFUSED");
  });

  it("JSON receipt is the omega-mcp-test/v1 shape and never contains a secret value", async () => {
    const server = { name: "r", url: "https://x", authTokenEnv: "TOK" };
    const probe = await probeMcpServer(server, { mcpClientFactory: () => fakeClient(["a"]), env: env({ TOK: "supersecret" }) });
    const receipt = mcpTestJsonReceipt("user", server, probe, env({ TOK: "supersecret" }));
    expect(receipt).toMatchObject({
      protocol: "omega-mcp-test/v1",
      scope: "user",
      name: "r",
      found: true,
      transport: "http",
      enabled: true,
      connected: true,
      toolCount: 1,
      safety: { secretValuesPrinted: false, serverKeptRunning: false }
    });
    expect(JSON.stringify(receipt)).not.toContain("supersecret");
  });
});

describe("a remote server that wants a sign-in", () => {
  const server = { name: "docs", url: "https://docs.example/mcp" };
  const signIn = "sign-in needed (omega mcp login docs)";

  it("the report and the receipt say so instead of \"none required\"", async () => {
    const refused = await probeMcpServer(server, {
      mcpClientFactory: () => throwingClient("MCP HTTP request failed with status 401."), env: env(), surface: "line"
    });
    const report = formatMcpTestReport(server, refused, "user", env());
    expect(report).toContain(`auth:      ${signIn}`);
    expect(report).toContain("needs you to sign in — run: omega mcp login docs");
    expect(mcpTestJsonReceipt("user", server, refused, env())).toMatchObject({ connected: false, failure: "needs-oauth", auth: signIn });
    // Saved disabled by the in-chat add: enable loads it, reconnect would not.
    const added = formatMcpAddProbeNote("docs", await probeMcpServer(server, {
      mcpClientFactory: () => throwingClient("MCP HTTP request failed with status 401."), env: env()
    }));
    expect(added).toContain("omega mcp login docs, then /mcp enable docs");
    expect(added).not.toContain("/mcp reconnect");
  });

  it("a signed-in server reads signed in, an open one none required", async () => {
    const connected = await probeMcpServer(server, { mcpClientFactory: () => fakeClient(["search"]), env: env() });
    expect(describeMcpProbeAuth({ ...server, oauth: { clientId: "omega" } }, env(), connected)).toBe("signed in");
    expect(describeMcpProbeAuth(server, env(), connected)).toBe("none required");
  });
});
describe("how long a server may take", () => {
  afterEach(() => { vi.useRealTimers(); });
  const silent = (): McpClient => ({ listTools: () => new Promise(() => undefined), async callTool() { return { content: [] }; } });

  it("waits a minute for a command, whose first start downloads it, and 10 seconds for a URL", async () => {
    vi.useFakeTimers();
    const done: string[] = [];
    void probeMcpServer({ name: "local", command: "npx" }, { mcpClientFactory: silent, env: env() }).then(() => done.push("local"));
    void probeMcpServer({ name: "remote", url: "https://mcp.example/mcp" }, { mcpClientFactory: silent, env: env() }).then(() => done.push("remote"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(done).toEqual(["remote"]);
    await vi.advanceTimersByTimeAsync(49_000);
    expect(done).toEqual(["remote"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toEqual(["remote", "local"]);
  });

  it("gives one request to a local server two minutes", async () => {
    const client = createChatMcpClient({ name: "local", command: "npx" }, env());
    expect((client as unknown as { requestTimeoutMs: number }).requestTimeoutMs).toBe(120_000);
  });
});

import { createChatMcpClient } from "./mcp-bridge.js";
