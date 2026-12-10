import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, ToolRegistry } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import { mountMcp, resolveMcpOptions } from "./mcp.js";
import type { OmegaAgentMcpServer } from "./types.js";
import { cleanup, workspace } from "./phase3.fixture.js";

// A harness MCP server can set `deferLoading`: `true` or a list of the server's own tool names. The mounted tools carry
// it, `ToolRegistry.schemas()` shows it, and a server without the field mounts as before.

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-records-server.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(async () => { await cleanup(dirs); });
const flagged = (tools: readonly { name: string; deferLoading?: boolean }[]) =>
  tools.filter((entry) => Object.hasOwn(entry, "deferLoading") && entry.deferLoading === true).map((entry) => entry.name).sort();

async function mounted(extra: Partial<OmegaAgentMcpServer>) {
  const root = await workspace(dirs);
  const state = path.join(root, "records-state.json");
  await writeFile(state, JSON.stringify({ records: { a1: "alpha" } }));
  const server: OmegaAgentMcpServer = { name: "records", command: process.execPath, args: [FIXTURE, state, path.join(root, "log.jsonl")], readOnlyTools: ["lookup"], ...extra };
  const config = resolveMcpOptions({ servers: [server] }, () => undefined)!;
  const mount = await mountMcp(config, root, new AbortController().signal);
  const registry = new ToolRegistry();
  for (const tool of mount.tools) registry.register(tool);
  return { mount, registry, names: mount.tools.map((tool) => tool.name).sort() };
}

describe("harness MCP deferLoading", () => {
  it("defers every tool of a server with deferLoading: true", async () => {
    const { mount, registry, names } = await mounted({ deferLoading: true });
    try {
      expect(names.length).toBeGreaterThan(1);
      expect(flagged(mount.tools)).toEqual(names);
      expect(flagged(registry.schemas())).toEqual(names);
    } finally { await mount.close(); }
  });

  it("defers only the listed server tool names", async () => {
    const { mount, registry } = await mounted({ deferLoading: ["lookup"] });
    try {
      expect(flagged(mount.tools)).toEqual(["mcp_records_lookup"]);
      expect(flagged(registry.schemas())).toEqual(["mcp_records_lookup"]);
    } finally { await mount.close(); }
  });

  it("(control) mounts with no deferred tool when the field is absent", async () => {
    const { mount, registry, names } = await mounted({});
    try {
      expect(names.length).toBeGreaterThan(1);
      expect(flagged(mount.tools)).toEqual([]);
      expect(flagged(registry.schemas())).toEqual([]);
    } finally { await mount.close(); }
  });

  it.each([["a string", "yes"], ["a list with a number", ["lookup", 1]], ["a list with an empty name", [""]]])(
    "rejects deferLoading as %s, naming the server", (_label, value) => {
      const server = { name: "records", command: process.execPath, deferLoading: value } as unknown as OmegaAgentMcpServer;
      expect(() => resolveMcpOptions({ servers: [server] }, () => undefined)).toThrow(/mcp server "records": deferLoading must be/);
    });

  it("ignores an inherited deferLoading: nothing is deferred", async () => {
    Object.defineProperty(Object.prototype, "deferLoading", { value: true, configurable: true, enumerable: false, writable: true });
    try {
      const { mount, registry } = await mounted({});
      try {
        expect(flagged(mount.tools)).toEqual([]);
        expect(flagged(registry.schemas())).toEqual([]);
      } finally { await mount.close(); }
    } finally { delete (Object.prototype as Record<string, unknown>).deferLoading; }
  });

  it("sends only the listed tool with defer_loading to a provider with toolSearch", async () => {
    const root = await workspace(dirs);
    const state = path.join(root, "s.json");
    await writeFile(state, JSON.stringify({ records: { a1: "x" } }));
    const bodies: { tools: { name: string; defer_loading?: boolean }[] }[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "m", model: "t", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    });
    const provider = new AnthropicMessagesProvider({ id: "t", model: "t", authMode: "apiKey", token: () => "unused", fetch, toolSearch: "regex" } as never);
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, mcp: { servers: [{ name: "records", command: process.execPath, args: [FIXTURE, state, path.join(root, "l.jsonl")], readOnlyTools: ["lookup"], deferLoading: ["lookup"] }] } });
    await handle.run("hi");
    const sent = bodies[0]!.tools.filter((tool) => tool.name.startsWith("mcp_records_"));
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.filter((tool) => tool.defer_loading === true).map((tool) => tool.name)).toEqual(["mcp_records_lookup"]);
  }, 60_000);
});
