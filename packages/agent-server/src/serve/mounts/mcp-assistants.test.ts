import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";
import type { ServeAuthHandlers } from "../auth/actions.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const REVISION = "2026-07-28";
const LIST_META = {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const MODERN_META = { ...LIST_META, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
const callHeaders = (name: string) => ({ "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": name });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type Preset = { id: string; entryId: string; name: string; description: string | null };
const PRESETS: Preset[] = [
  { id: "preset_alpha", entryId: "greet", name: "Alpha", description: "Alpha assistant" },
  { id: "preset_bravo", entryId: "greet", name: "Bravo", description: null },
  { id: "preset_broken", entryId: "broken", name: "Broken", description: null },
  { id: "preset_hidden", entryId: "greet", name: "Hidden", description: "secret" },
  // Shares its id with an entry: the entry wins.
  { id: "other", entryId: "greet", name: "Shadow", description: "shadow" },
];

function waiting() {
  return {
    id: "run-1", status: "waiting", lastCheckpointId: "checkpoint-1", output: null,
    checkpoints: [{ id: "checkpoint-1", phase: "waiting", nextNodeIds: ["approve"] }],
    approvals: [{ runId: "run-1", checkpointId: "checkpoint-1", nodeId: "approve", approvalId: "approve", reason: PRIVATE, input: PRIVATE }],
  };
}

async function fixture(auth: ServeAuthHandlers = {}) {
  const seen: Array<{ method: string; path: string; body: any; authorization?: string; scope?: string | string[] }> = [];
  const entries = ["other", "greet", "broken"].map((id) => ({
    id, label: id, kind: "workflow", status: id === "broken" ? "error" : "ready", runnable: id !== "broken",
    source: { module: "fixture.ts", export: id }, loadError: null, default: id === "greet", fingerprint: null,
  }));
  const state = { run: undefined as Record<string, unknown> | undefined, keep: false, incarnations: {} as Record<string, string> };
  const incarnationOf = (id: string) => state.incarnations[id] ?? `incarnation-${id}`;
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      const body = text ? JSON.parse(text) : null;
      seen.push({ method, path, body, authorization: req.headers.authorization, scope: req.headers["x-omega-thread-scope"] });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (path === "/studio/v1/entries") return reply(200, { entries });
      const entryMatch = /^\/studio\/v1\/entries\/([^/]+)(\/schemas)?$/.exec(path);
      if (entryMatch) {
        const entry = entries.find((item) => item.id === decodeURIComponent(entryMatch[1]!));
        if (!entry) return reply(404, { error: { code: "entry_not_found", message: PRIVATE } });
        return reply(200, entryMatch[2] ? { protocol: "studio-schemas/1", entryId: entry.id,
          input: { source: "manifest", schema: { type: "string", title: `${entry.id} input` } }, output: null, state: null, tools: [] } : entry);
      }
      if (path === "/studio/v1/presets/search" && method === "POST") {
        const offset = body?.offset ?? 0, limit = body?.limit ?? 10;
        return reply(200, { presets: PRESETS.slice(offset, offset + limit).map((preset) => ({ ...preset, versions: [] })), total: PRESETS.length });
      }
      const presetMatch = /^\/studio\/v1\/presets\/([^/]+)$/.exec(path);
      if (presetMatch && method === "GET") {
        const preset = PRESETS.find((item) => item.id === decodeURIComponent(presetMatch[1]!));
        if (!preset) return reply(404, { error: { code: "preset_not_found", message: PRIVATE } });
        return reply(200, { ...preset, versions: [], incarnation: incarnationOf(preset.id) });
      }
      if (path === "/studio/v1/runs" && method === "POST") {
        const preset = body?.preset ? PRESETS.find((item) => item.id === body.preset.id) : undefined;
        if (!state.keep) state.run = { id: "run-1", status: "succeeded", entryId: body.entry, output: { greeting: "Hello" },
          ...(preset ? { preset: { id: preset.id, name: preset.name, version: 1 }, presetIncarnation: incarnationOf(preset.id) } : {}) };
        return reply(202, { id: "run-1", status: "running" });
      }
      if (method === "GET" && ["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/join"].includes(path)) return reply(200, state.run);
      if (path === "/studio/v1/runs/run-1/resume" && method === "POST") {
        state.run = { id: "run-1", status: "succeeded", output: { approved: true } };
        return reply(202, { id: "run-1", status: "running" });
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    auth, studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    mounts: [mcpMount],
  });
  cleanups.push(() => front.close(100));
  const rpc = (path: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${front.port}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
        accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const writes = () => seen.filter((request) => request.method === "POST" && request.path !== "/studio/v1/presets/search");
  return { seen, state, rpc, writes };
}

const names = (result: { tools: Array<{ name: string }> }) => result.tools.map((tool) => tool.name);
const call = (name: string) => ({ name, arguments: { input: "Ada" } });

describe("assistants (run presets) as MCP tools", () => {
  it("lists entry tools plus preset tools carrying the entry input schema", async () => {
    const f = await fixture();
    const response = await f.rpc("/mcp", "tools/list");
    expect(response.status).toBe(200);
    const { result } = await response.json();
    // The preset named "other" clashes with an entry; preset_broken's entry is not ready.
    expect(names(result)).toEqual(["broken", "greet", "other", "preset_alpha", "preset_bravo", "preset_hidden"]);
    const alpha = result.tools.find((tool: { name: string }) => tool.name === "preset_alpha");
    const greet = result.tools.find((tool: { name: string }) => tool.name === "greet");
    expect(alpha.description).toBe("Alpha assistant");
    expect(result.tools.find((tool: { name: string }) => tool.name === "preset_bravo").description).toBe("Bravo");
    expect(alpha.inputSchema).toEqual(greet.inputSchema);
    expect(alpha.inputSchema.properties.input).toMatchObject({ type: "string", title: "greet input" });
    expect(f.seen.filter((request) => request.path === "/studio/v1/entries/greet/schemas")).toHaveLength(1);
    expect(f.writes()).toEqual([]);
  });

  it("lists a preset the caller may not read by name only, with no description", async () => {
    const auth = { "assistants:read": ({ pathname }: { pathname: string }) => pathname.endsWith("/preset_hidden")
      ? { allow: false as const, status: 403 as const, reason: "private" } : { allow: true as const } };
    const f = await fixture(auth);
    const { result } = await (await f.rpc("/mcp", "tools/list")).json();
    const tool = (name: string) => result.tools.find((item: { name: string }) => item.name === name);
    expect(tool("preset_hidden").description).toBe("Hidden");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(tool("preset_alpha").description).toBe("Alpha assistant");
  });

  it("keeps the entry as the only tool when a preset id clashes with an entry id", async () => {
    const f = await fixture();
    const { result } = await (await f.rpc("/mcp", "tools/list")).json();
    const clash = result.tools.filter((tool: { name: string }) => tool.name === "other");
    expect(clash).toHaveLength(1);
    expect(clash[0].description).toBe("other");
  });

  it("lists entries only, with 200, when the preset list is refused", async () => {
    const f = await fixture({ "assistants:search": () => ({ allow: false, status: 403, reason: "no" }) });
    const response = await f.rpc("/mcp", "tools/list");
    expect(response.status).toBe(200);
    expect(names((await response.json()).result)).toEqual(["broken", "greet", "other"]);
  });

  it("reads the preset list under the caller's filter scope, which Studio applies", async () => {
    const f = await fixture({ "assistants:search": () => ({ allow: true, filter: { team: "a" } }) });
    const response = await f.rpc("/mcp", "tools/list");
    expect(response.status).toBe(200);
    const search = f.seen.filter((request) => request.path === "/studio/v1/presets/search");
    expect(search.length).toBeGreaterThan(0);
    for (const request of search) expect(JSON.parse(String(request.scope))).toEqual({ team: "a" });
  });

  it("still fails the catalog when the preset list fails upstream", async () => {
    const f = await fixture({ "entries:search": () => ({ allow: false, status: 403, reason: "no" }) });
    expect((await f.rpc("/mcp", "tools/list")).status).toBeGreaterThanOrEqual(400);
  });

  it("starts a run with the preset when a preset tool is called", async () => {
    const f = await fixture();
    const response = await f.rpc("/mcp", "tools/call", call("preset_alpha"));
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ content: [{ type: "text", text: JSON.stringify({ greeting: "Hello" }) }], isError: false });
    expect(f.writes()).toEqual([expect.objectContaining({ path: "/studio/v1/runs", body: { entry: "greet", input: "Ada", preset: { id: "preset_alpha" } } })]);
    expect(f.seen.some((request) => request.path === "/studio/v1/presets/preset_alpha")).toBe(true);
    expect(f.state.run).toMatchObject({ preset: { id: "preset_alpha" } });
  });

  it("sends no preset key for an entry tool, including one that shares an id with a preset", async () => {
    const f = await fixture();
    await f.rpc("/mcp", "tools/call", call("other"));
    expect(f.writes()[0]?.body).toEqual({ entry: "other", input: "Ada" });
  });

  it("answers unavailable for a preset whose entry is not runnable", async () => {
    const f = await fixture();
    const response = await f.rpc("/mcp", "tools/call", call("preset_broken"));
    expect((await response.json()).result).toEqual({ content: [{ type: "text", text: JSON.stringify({ status: "unavailable" }) }], isError: true });
    expect(f.writes()).toEqual([]);
  });

  it("admits /mcp/{presetId} and lists exactly that tool", async () => {
    const f = await fixture();
    const response = await f.rpc("/mcp/preset_alpha", "tools/list");
    expect(response.status).toBe(200);
    const { result } = await response.json();
    expect(names(result)).toEqual(["preset_alpha"]);
    expect(result.tools[0].description).toBe("Alpha assistant");
    expect(result.tools[0].inputSchema.properties.input).toMatchObject({ title: "greet input" });
    expect(f.writes()).toEqual([]);
  });

  it("runs the preset on /mcp/{presetId} and refuses another tool name there", async () => {
    const f = await fixture();
    const other = await f.rpc("/mcp/preset_alpha", "tools/call", call("greet"));
    expect(other.status).toBe(400);
    expect(f.writes()).toEqual([]);
    const response = await f.rpc("/mcp/preset_alpha", "tools/call", call("preset_alpha"));
    expect(response.status).toBe(200);
    expect(f.writes()).toEqual([expect.objectContaining({ body: { entry: "greet", input: "Ada", preset: { id: "preset_alpha" } } })]);
  });

  it("refuses /mcp/{presetId} for a preset whose entry is not ready", async () => {
    const f = await fixture();
    const response = await f.rpc("/mcp/preset_broken", "tools/list");
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe(-32601);
  });

  it.each([["tools/list", {}], ["tools/call", call("preset_hidden")], ["ping", {}]] as const)(
    "answers a denied preset and an unknown id identically on /mcp/{id} for %s", async (method, params) => {
      const auth = { "assistants:read": ({ pathname }: { pathname: string }) => pathname.endsWith("/preset_hidden")
        ? { allow: false as const, status: 403 as const, reason: "private" } : { allow: true as const } };
      const f = await fixture(auth);
      const denied = await f.rpc("/mcp/preset_hidden", method, params);
      const unknown = await f.rpc("/mcp/preset_unknown", method, method === "tools/call" ? call("preset_unknown") : params);
      expect(denied.status).toBe(404);
      expect(denied.status).toBe(unknown.status);
      expect(await denied.text()).toBe(await unknown.text());
      expect(f.writes()).toEqual([]);
    });

  it("answers a denied preset tool call like an unknown tool name", async () => {
    const auth = { "assistants:read": ({ pathname }: { pathname: string }) => pathname.endsWith("/preset_hidden")
      ? { allow: false as const, status: 404 as const, reason: "private" } : { allow: true as const } };
    const f = await fixture(auth);
    const denied = await f.rpc("/mcp", "tools/call", call("preset_hidden"));
    const unknown = await f.rpc("/mcp", "tools/call", call("preset_unknown"));
    expect(denied.status).toBe(unknown.status);
    expect(await denied.text()).toBe(await unknown.text());
    expect(f.writes()).toEqual([]);
  });

  it("answers a preset whose entry the caller may not read like an unknown tool name", async () => {
    const auth = { "entries:read": ({ pathname }: { pathname: string }) => pathname.endsWith("/greet")
      ? { allow: false as const, status: 403 as const, reason: "private entry" } : { allow: true as const } };
    const f = await fixture(auth);
    const denied = await f.rpc("/mcp", "tools/call", call("preset_alpha"));
    const unknown = await f.rpc("/mcp", "tools/call", call("preset_unknown"));
    expect(denied.status).toBe(400);
    expect(denied.status).toBe(unknown.status);
    expect(await denied.text()).toBe(await unknown.text());
    expect(f.writes()).toEqual([]);
  });

  it("refuses requestState minted under a preset tool when resumed under its entry tool", async () => {
    const f = await fixture();
    f.state.run = waiting(); f.state.keep = true;
    const issued = await f.rpc("/mcp", "tools/call", { ...call("preset_alpha"), _meta: MODERN_META }, callHeaders("preset_alpha"));
    const token = (await issued.json()).result.requestState as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const answers = { "checkpoint-1": { action: "accept", content: { approved: true } } };
    const wrong = await f.rpc("/mcp", "tools/call", { ...call("greet"), _meta: MODERN_META, requestState: token, inputResponses: answers }, callHeaders("greet"));
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error.message).toMatch(/requestState/);
    expect(f.writes().some((request) => request.path.endsWith("/resume"))).toBe(false);
    const right = await f.rpc("/mcp", "tools/call", { ...call("preset_alpha"), _meta: MODERN_META, requestState: token, inputResponses: answers }, callHeaders("preset_alpha"));
    expect(right.status).toBe(200);
    expect((await right.json()).result.isError).toBe(false);
  });

  it("refuses an answer to a run of a replaced preset: the preset behind the tool is not the one the run used", async () => {
    const f = await fixture();
    f.state.run = { ...waiting(), entryId: "greet", preset: { id: "preset_alpha", name: "Alpha", version: 1 }, presetIncarnation: "incarnation-preset_alpha" };
    f.state.keep = true;
    const issued = await f.rpc("/mcp", "tools/call", { ...call("preset_alpha"), _meta: MODERN_META }, callHeaders("preset_alpha"));
    const token = (await issued.json()).result.requestState as string;
    f.state.incarnations.preset_alpha = "incarnation-created-again";
    const answers = { "checkpoint-1": { action: "accept", content: { approved: true } } };
    const refused = await f.rpc("/mcp", "tools/call", { ...call("preset_alpha"), _meta: MODERN_META, requestState: token, inputResponses: answers }, callHeaders("preset_alpha"));
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await refused.json())).not.toContain("incarnation");
    expect(f.writes().some((request) => request.path.endsWith("/resume"))).toBe(false);
  });
});
