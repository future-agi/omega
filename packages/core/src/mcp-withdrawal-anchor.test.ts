import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { importMcpTools, McpStdioClient, type McpClient } from "./mcp.js";
import { registerKnownSecretValuesSource } from "./provider-secret-mask.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { RuntimeMiddleware, ToolDefinition } from "./types.js";

const death = "MCP stdio server stdout closed.";
const call = (id: string, name: string) => ({ toolCalls: [{ id, name, arguments: {} }] });

function clientFixture(names: readonly string[]) {
  const listTools = vi.fn<McpClient["listTools"]>(async () => names.map((name) => ({ name, annotations: { readOnlyHint: true } })));
  const callTool = vi.fn<McpClient["callTool"]>(async () => ({ content: [{ type: "text", text: "result" }] }));
  return { listTools, callTool };
}

async function run(turns: readonly ScriptedTurn[], definitions: readonly ToolDefinition[], middleware: readonly RuntimeMiddleware[] = []) {
  const model = scriptedModel({ turns });
  const tools = new ToolRegistry();
  for (const definition of definitions) tools.register(definition);
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools, trace, streaming: "off", middleware });
  const result = await runtime.run({ id: "fixture", name: "Fixture", instructions: "Check the tools.", model: model.id }, { input: "Go." });
  return { requests: model.requests, result, trace, offers: model.requests.map(({ tools }) => tools.map(({ name }) => name)) };
}

it("scopes death-shaped error text to the originating MCP client", async () => {
  const a = clientFixture(["search", "list"]);
  const b = clientFixture(["search", "list"]);
  a.callTool.mockRejectedValueOnce(new Error(death));
  const toolsA = await importMcpTools(a, { namePrefix: "alpha_", trustedServer: true });
  const toolsB = await importMcpTools(b, { namePrefix: "beta_", trustedServer: true });

  const { offers, result, trace } = await run([
    call("alpha-call", "alpha_search"), call("beta-call", "beta_search"), "done"
  ], [...toolsA, ...toolsB]);

  expect(offers.slice(0, 2)).toEqual([
    ["alpha_search", "alpha_list", "beta_search", "beta_list"], ["beta_search", "beta_list"]
  ]);
  expect(result.toolResults.map(({ id, ok }) => ({ id, ok }))).toEqual([
    { id: "alpha-call", ok: false }, { id: "beta-call", ok: true }
  ]);
  expect(b.listTools).toHaveBeenCalledTimes(1);
  expect(trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data?.tool))
    .toEqual(["alpha_search", "alpha_list"]);
});

it("names only previously offered MCP schemas in the withdrawal notice", async () => {
  const client = clientFixture(["lookup items", "Hidden Snapshot"]);
  client.callTool.mockRejectedValueOnce(new Error(death));
  const [lookup, snapshot] = await importMcpTools(client, { namePrefix: "bridge.", trustedServer: true });
  const tools = [lookup!, {
    ...snapshot!, annotations: { ...snapshot!.annotations, resultMedia: ["image" as const] }
  }];

  const { requests, offers, trace } = await run([call("disconnect", "bridge.lookup_items"), "done"], tools);

  expect(offers).toEqual([["bridge.lookup_items"], []]);
  const systemText = requests[1]!.messages.filter(({ role }) => role === "system").map(({ content }) => content);
  const notice = "Tool bridge.lookup_items is no longer available (unavailable); it has been removed from your tools. Do not call it.";
  expect.soft(systemText, "the notice must use the offered schema name and omit the unoffered normalized name")
    .toEqual(["Check the tools.", notice]);
  expect.soft(trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data?.tool))
    .toEqual(["bridge.lookup_items"]);
});

it("omits MCP schemas removed by beforeModel from the withdrawal notice", async () => {
  const client = clientFixture(["lookup", "snapshot"]);
  client.callTool.mockRejectedValueOnce(new Error(death));
  const tools = await importMcpTools(client, { namePrefix: "bridge.", trustedServer: true });
  const { requests, offers, trace } = await run([call("disconnect", "bridge.lookup"), "done"], tools, [{
    name: "hide-snapshot",
    beforeModel: (request) => ({ ...request, tools: request.tools.filter(({ name }) => name !== "bridge.snapshot") })
  }]);

  expect(offers).toEqual([["bridge.lookup"], []]);
  expect.soft(requests[1]!.messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n"))
    .not.toContain("bridge.snapshot");
  expect.soft(trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data?.tool))
    .toEqual(["bridge.lookup"]);
});


it("withholds an idle stdio child’s tools for a model turn even after reconnecting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-mcp-withdrawal-"));
  const server = fileURLToPath(new URL("../../agent-harness/src/agents/fixtures/mcp-records-server.mjs", import.meta.url));
  const client = new McpStdioClient({ command: process.execPath, args: [server, join(dir, "state.json"), join(dir, "events.jsonl")], requestTimeoutMs: 2_000 });
  const lookup = "stub_lookup";
  try {
    const tools = await importMcpTools(client, { namePrefix: "stub_", trustedServer: true });
    const keepGoing: ToolDefinition = { name: "advance", description: "Advance the test.", inputSchema: { type: "object" }, execute: () => "advanced" };
    const { offers, result, trace } = await run([
      async () => {
        const child = (client as unknown as { child: ChildProcess }).child;
        const exited = once(child, "exit");
        child.kill();
        await exited;
        expect((await client.listTools()).map(({ name }) => name)).toContain("lookup");
        return call("advance", "advance");
      },
      call("withheld", lookup), "done"
    ], [...tools, keepGoing]);

    expect(offers).toEqual([
      [lookup, "stub_delete_record", "stub_slow_lookup", "advance"], ["advance"],
      [lookup, "stub_delete_record", "stub_slow_lookup", "advance"]
    ]);
    expect(result.toolResults.find(({ id }) => id === "withheld")).toMatchObject({
      ok: false, content: { error: "tool withdrawn", tool: lookup, reason: "unavailable" }
    });
    expect(trace.events.filter(({ kind }) => kind === "tool.restored").map(({ data }) => data?.tool)).toContain(lookup);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("records bounded masked availability diagnostics on hook.failed", async () => {
  const known = "fixture-private-credential-69735-withdrawal";
  const dispose = registerKnownSecretValuesSource(() => [known]);
  try {
    const { trace } = await run(["done"], [{
      name: "fixture", description: "Check the backend.", inputSchema: { type: "object" }, execute: () => "unused",
      isAvailable: () => { throw new TypeError(`Backend probe failed for ${known}. ${"detail ".repeat(100)}`); }
    }]);
    expect(trace.events.find(({ kind }) => kind === "hook.failed")?.data).toMatchObject({
      hook: "isAvailable", errorName: "TypeError", errorMessage: expect.stringMatching(/^Backend probe failed for /)
    });
    const text = trace.events.find(({ kind }) => kind === "hook.failed")?.data?.errorMessage;
    expect(text).not.toContain(known);
    expect((text as string).length).toBeLessThanOrEqual(200);
  } finally { dispose(); }
});
