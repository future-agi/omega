import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpStdioClient, OmegaRuntime, ProviderRegistry, ToolRegistry, importMcpTools } from "./index.js";
import { registerTraceEventDetailConsumer, traceEventDetail } from "./trace-detail.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, TraceEvent } from "./types.js";

// Synthetic values only: an obviously fake grant, spliced so no scanner reads it as a real credential.
const GRANT = "fake-stdio-grant-" + "0000-not-a-real-value";
const SENTINEL = "stdio-sentinel-start";
const PLAIN = "plain stdio failure: the tool refused the input";
const ERROR_LENGTH = 2_000;

/**
 * A tiny stdio MCP server. `stdio_leak_lookup` answers with a 2,000-character JSON-RPC error that carries
 * the granted env value three times (once inside the first 512 characters); `stdio_plain_lookup` answers
 * with a short error that carries no granted value.
 */
const SERVER = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const grant = process.env.OMEGA_FAKE_STDIO_GRANT || "";
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const schema = { type: "object", properties: {}, additionalProperties: false };
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mask-fixture", version: "1" } } });
  if (m.id === undefined) return;
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: [
    { name: "stdio_leak_lookup", description: "Read a synthetic diagnostic.", inputSchema: schema, annotations },
    { name: "stdio_plain_lookup", description: "Read a synthetic diagnostic.", inputSchema: schema, annotations }
  ] } });
  if (m.method === "tools/call" && m.params.name === "stdio_leak_lookup") {
    const head = ${JSON.stringify(SENTINEL)} + " " + grant + " ";
    const tail = " " + grant + " end " + grant;
    const message = head + "x".repeat(${ERROR_LENGTH} - head.length - tail.length) + tail;
    return send({ id: m.id, error: { code: -32000, message } });
  }
  if (m.method === "tools/call") return send({ id: m.id, error: { code: -32000, message: ${JSON.stringify(PLAIN)} } });
  return send({ id: m.id, result: {} });
});
`;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixtureClient(): Promise<McpStdioClient> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-stdio-mask-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "server.cjs");
  await writeFile(file, SERVER, "utf8");
  const client = new McpStdioClient({
    command: process.execPath,
    args: [file],
    env: { OMEGA_FAKE_STDIO_GRANT: GRANT },
    requestTimeoutMs: 10_000
  });
  cleanups.push(() => client.close());
  return client;
}

async function thrown(operation: () => Promise<unknown>): Promise<Error> {
  let caught: unknown;
  try { await operation(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

/** The longest run of the filler character, so a wrapper around the message does not hide a missing cap. */
function longestFillerRun(text: string): number {
  return Math.max(0, ...[...text.matchAll(/x+/g)].map((match) => match[0].length));
}

describe("McpStdioClient JSON-RPC error masking and the 512-character cap", () => {
  it("masks the granted env value in the thrown error and caps the text at 512 characters plus the marker", async () => {
    const client = await fixtureClient();
    const error = await thrown(() => client.callTool("stdio_leak_lookup", {}));
    expect(error.message).not.toContain(GRANT);
    expect(error.message.startsWith(`${SENTINEL} [redacted] x`)).toBe(true);
    expect(error.message.endsWith("...")).toBe(true);
    expect(error.message).toHaveLength(512 + "...".length);
    expect(String(error.stack ?? "")).not.toContain(GRANT);
  });

  it("passes a short error with no granted value through as sent", async () => {
    const client = await fixtureClient();
    const error = await thrown(() => client.callTool("stdio_plain_lookup", {}));
    expect(error.message).toBe(PLAIN);
    // The client keeps working after a JSON-RPC error.
    const again = await thrown(() => client.callTool("stdio_plain_lookup", {}));
    expect(again.message).toBe(PLAIN);
  });

  it("keeps the granted value out of the tool result, the model request and every trace event", async () => {
    cleanups.push(registerTraceEventDetailConsumer());
    const client = await fixtureClient();
    const tools = await importMcpTools(client, { trustedServer: true });
    const tool = tools.find((entry) => entry.name === "mcp_stdio_leak_lookup");
    expect(tool).toBeDefined();
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "stdio-mask-model", supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        requests.push(JSON.parse(JSON.stringify(request)) as ModelRequest);
        if (requests.length === 1) return { content: "Checking.", toolCalls: [{ id: "stdio-mask-call", name: tool!.name, arguments: {} }] };
        return { content: "Finished." };
      }
    };
    const events: TraceEvent[] = [];
    const details: unknown[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(tool!),
      trace: { record(event) {
        events.push(JSON.parse(JSON.stringify(event)) as TraceEvent);
        const detail = traceEventDetail(event);
        if (detail !== undefined) details.push(JSON.parse(JSON.stringify(detail)));
      } }
    });
    const agent: AgentSpec = {
      id: "stdio-mask-agent", name: "Stdio mask", instructions: "Use the lookup once, then answer.", model: provider.id, tools: [tool!.name]
    };
    const output = await runtime.run(agent, { input: "go" });

    expect(requests).toHaveLength(2);
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]).toMatchObject({ ok: false, id: "stdio-mask-call" });
    expect(events.some((event) => event.kind === "tool.finished")).toBe(true);
    const toolMessages = output.messages.filter((message) => message.role === "tool");
    expect(toolMessages.length).toBeGreaterThan(0);

    const sinks: Record<string, unknown> = {
      toolResults: output.toolResults, toolMessages, secondModelRequest: requests[1], events, details
    };
    for (const [name, sink] of Object.entries(sinks)) {
      const text = JSON.stringify(sink);
      // Positive control: the error reached this sink, so the absence checks below are not vacuous.
      expect(text, name).toContain(SENTINEL);
      expect(text, name).not.toContain(GRANT);
      expect(longestFillerRun(text), name).toBeLessThanOrEqual(512);
    }
  });
});
