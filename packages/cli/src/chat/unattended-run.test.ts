import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  type JsonValue,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { runContextCompactionEnabled } from "./run-context-compaction.js";
import { createChatToolRuntime } from "./tool-runtime.js";
import {
  WebReach,
  chatRunsUnattended,
  chatWebToolsUnreachable,
  defaultChatCommandTimeoutMs,
  withoutUnreachableWebTools,
} from "./unattended-run.js";

const EMPTY_HOME = { OMEGA_HOME: "/nonexistent-omega-home" };

describe("unattended runs", () => {
  it("are those nobody is typing at", () => {
    expect(chatRunsUnattended({ json: false, isTty: true, oneShot: false })).toBe(false);
    for (const run of [
      { json: true, isTty: true, oneShot: false },
      { json: false, isTty: false, oneShot: false },
      { json: false, isTty: true, oneShot: true },
    ])
      expect(chatRunsUnattended(run)).toBe(true);
    expect(defaultChatCommandTimeoutMs(false)).toBe(60_000);
    expect(defaultChatCommandTimeoutMs(true)).toBe(300_000);
  });

  it("offer web tools only when a request can leave", () => {
    const at = (
      env: NodeJS.ProcessEnv,
      more: { unattended?: boolean; network?: "none" | "full" } = {},
    ): boolean =>
      chatWebToolsUnreachable({
        env: { ...EMPTY_HOME, ...env },
        unattended: more.unattended ?? true,
        network: more.network,
      });
    expect(at({})).toBe(false);
    expect(at({ OMEGA_OFFLINE: "1" })).toBe(true);
    expect(at({ OMEGA_OFFLINE: "1" }, { unattended: false })).toBe(true);
    expect(at({ OMEGA_OFFLINE: "0" })).toBe(false);
    expect(at({}, { network: "none" })).toBe(true);
    expect(at({ OMEGA_SANDBOX_NETWORK: "none" })).toBe(true);
    expect(at({}, { network: "none", unattended: false })).toBe(false);
    const tools = ["shell", "web_search", "web_fetch", "fetch_url", "mcp__docs__search"].map(
      (name) => ({ name }) as ToolDefinition,
    );
    expect(withoutUnreachableWebTools(tools, true).map((tool) => tool.name)).toEqual([
      "shell",
      "mcp__docs__search",
    ]);
    expect(withoutUnreachableWebTools(tools, false)).toHaveLength(5);
  });

  it("offer no web tools without a network, also when the host passes its own fetch", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-unattended-"));
    const web = ["web_search", "web_fetch", "web_fetch_many", "video_transcript"];
    const offered = async (env: NodeJS.ProcessEnv, network?: "none" | "full", json = true) => {
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot,
        io: {
          env: { ...EMPTY_HOME, ...env },
          fetch: (async () => new Response("page")) as typeof fetch,
          confirm: async () => true,
        },
        json,
        isTty: !json,
        ...(network === undefined ? {} : { sandboxPolicyOptions: { network } }),
        buildBaseTools: () => [],
        loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
        discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      });
      return runtime.baseTools.map((tool) => tool.name).filter((name) => web.includes(name));
    };
    try {
      expect(await offered({})).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
      expect(await offered({}, "none")).toEqual([]);
      expect(await offered({ OMEGA_SANDBOX_NETWORK: "none" })).toEqual([]);
      expect(await offered({ OMEGA_OFFLINE: "1" })).toEqual([]);
      expect(await offered({}, "none", false)).toContain("web_fetch");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("summarize older turns unless told not to", () => {
    const on = (args: readonly string[], env: NodeJS.ProcessEnv = {}, unattended = true): boolean =>
      runContextCompactionEnabled({ args, env: { ...EMPTY_HOME, ...env }, unattended });
    expect(on([])).toBe(true);
    expect(on([], {}, false)).toBe(false);
    expect(on(["--no-auto-compact"])).toBe(false);
    for (const value of ["0", "off", "FALSE", "no"])
      expect(on([], { OMEGA_CONTEXT_COMPACTION: value })).toBe(false);
    expect(on([], { OMEGA_CONTEXT_COMPACTION: "1" })).toBe(true);
  });
});

describe("web tools of a run without a way out", () => {
  const SEARCH =
    "web_search failed: DuckDuckGo search failed (Instant Answer HTTP error, HTML HTTP error). Web search did not run.";
  const IPV6 = "web_fetch failed: connect ENETUNREACH 2001:db8::154:443 - Local (:::0)";
  const IPV4 = "web_fetch failed: connect ENETUNREACH 192.0.2.7:443 - Local (0.0.0.0:0)";
  const context = {} as ToolExecutionContext;
  /** Whether `web_fetch` is still offered after a run saw these results, in this order. */
  async function offeredAfter(...results: readonly (JsonValue | Error)[]): Promise<boolean> {
    const reach = new WebReach();
    const queue = [...results];
    const tool = (name: string): ToolDefinition =>
      reach.watch({
        name,
        description: name,
        inputSchema: { type: "object" },
        execute: async () => {
          const next = queue.shift()!;
          if (next instanceof Error) throw next;
          return next;
        },
      });
    const search = tool("web_search");
    const fetching = tool("web_fetch");
    expect(await fetching.isAvailable?.({ runId: "r", agentId: "a", turn: 0 })).toBe(true);
    for (const result of results) {
      if (result instanceof Error) await expect(search.execute({}, context)).rejects.toThrow();
      else expect(await search.execute({}, context)).toEqual(result);
    }
    return (await fetching.isAvailable?.({ runId: "r", agentId: "a", turn: 1 })) === true;
  }
  const failed = (error: string): JsonValue => ({ ok: false, error });

  it("are withdrawn when there is no route", async () => {
    expect(await offeredAfter(failed(IPV4))).toBe(false);
    expect(await offeredAfter(failed(SEARCH), failed(IPV6))).toBe(false);
    expect(await offeredAfter(failed(IPV6), failed(SEARCH))).toBe(false);
    expect(await offeredAfter({ ok: false, results: [failed(IPV4)] })).toBe(false);
    const cause = new AggregateError([new Error("connect ENETUNREACH 192.0.2.7:443")]);
    expect(await offeredAfter(new TypeError("fetch failed", { cause }))).toBe(false);
  });

  it("stay when the network may well be there", async () => {
    expect(await offeredAfter(failed(IPV6), failed(IPV6))).toBe(true);
    expect(await offeredAfter(failed(SEARCH), failed(SEARCH))).toBe(true);
    expect(
      await offeredAfter(failed(SEARCH.replace("HTML HTTP error", "HTML HTTP 403")), failed(IPV6)),
    ).toBe(true);
    expect(await offeredAfter({ ok: true, backend: "x", results: [] }, failed(IPV4))).toBe(true);
    expect(await offeredAfter(failed("web_search: 'query' is required."), failed(IPV6))).toBe(true);
  });

  it("leave every other tool as it is", () => {
    const shell = { name: "shell" } as ToolDefinition;
    expect(new WebReach().watch(shell)).toBe(shell);
  });
});
