import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeDefaultTraceEgress,
  createTrajectDB,
  createTrajectDBTraceSink,
  defineTool,
  flushDefaultTrajectDbEgress,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  resolveDefaultTraceSinkDetail,
  teeWithDefaultTraceEgress,
  ToolRegistry,
  TrajectClient,
  type AgentSpec,
  type ModelProvider,
  type ToolDefinition
} from "./index.js";
import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";

interface CapturedTrajectRequests {
  readonly spans: Record<string, unknown>[];
  readonly scores: Record<string, unknown>[];
  flushes: number;
}

async function startTrajectCaptureServer(): Promise<{
  readonly baseUrl: string;
  readonly captured: CapturedTrajectRequests;
  readonly close: () => Promise<void>;
}> {
  const captured: CapturedTrajectRequests = { spans: [], scores: [], flushes: 0 };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const parsed = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (req.url === "/api/v1/spans") {
        captured.spans.push(parsed);
      } else if (req.url === "/api/v1/spans/batch" && Array.isArray(parsed["spans"])) {
        for (const span of parsed["spans"]) {
          if (span && typeof span === "object") {
            captured.spans.push(span as Record<string, unknown>);
          }
        }
      } else if (req.url === "/api/v1/scores") {
        if (Array.isArray(parsed["scores"])) {
          for (const score of parsed["scores"]) {
            if (score && typeof score === "object") {
              captured.scores.push(score as Record<string, unknown>);
            }
          }
        } else {
          captured.scores.push(parsed);
        }
      } else if (req.url === "/api/v1/admin/flush") {
        captured.flushes += 1;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    captured,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  };
}

function makeToolCallingProvider(modelId: string, toolName: string, toolArgs: Record<string, unknown>): ModelProvider {
  let turn = 0;
  return {
    id: modelId,
    supports: ["text", "tools"],
    async generate() {
      turn += 1;
      if (turn === 1) {
        return {
          content: "",
          toolCalls: [{ id: "call-traject-1", name: toolName, arguments: toolArgs }]
        };
      }
      return { content: "Completed with tool result." };
    }
  };
}

describe("OmegaRuntime -> TrajectDB trace sink integration", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await closeDefaultTraceEgress();
  });

  it("records tool.finished and run.finished spans from a real OmegaRuntime tool run", async () => {
    const trajectServer = await startTrajectCaptureServer();
    const client = new TrajectClient({ baseUrl: trajectServer.baseUrl, maxRetries: 0 });
    try {
      const db = createTrajectDB({ remoteClient: client });
      const sink = createTrajectDBTraceSink(db, { agentId: "traject-tool-agent", surface: "harness" });
      const readNoteTool: ToolDefinition = {
        name: "read_note",
        description: "Reads a note by name",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        async execute(args) {
          return { text: `content:${String((args as Record<string, unknown>)["name"] ?? "")}` };
        }
      };
      const provider = makeToolCallingProvider("openrouter/openai/gpt-4o-mini", "read_note", { name: "hello.txt" });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(readNoteTool),
        trace: sink
      });
      const spec: AgentSpec = {
        id: "traject-tool-agent",
        name: "Traject Tool Agent",
        model: provider.id,
        instructions: "Call read_note then reply.",
        tools: ["read_note"],
        skills: [],
        handoffs: [],
        memory: false
      };

      const result = await runtime.run(spec, { input: "Read hello.txt" });
      expect(result.content).toBe("Completed with tool result.");
      await db.flushRemote(true);

      expect(db.remoteSyncErrorCount).toBe(0);
      expect(trajectServer.captured.flushes).toBe(1);
      expect(trajectServer.captured.spans.length).toBe(2);

      const toolSpan = trajectServer.captured.spans.find((s) => s["tool_name"] === "read_note");
      expect(toolSpan).toBeDefined();
      expect(toolSpan?.["agent_name"]).toBe("traject-tool-agent");
      expect(toolSpan?.["kind"]).toBe("TOOL");
      expect(toolSpan?.["status"]).toBe("OK");
      expect(toolSpan?.["model"]).toBe("openrouter/openai/gpt-4o-mini");

      const runSpan = trajectServer.captured.spans.find((s) => s["kind"] === "AGENT");
      expect(runSpan).toBeDefined();
      expect(runSpan?.["agent_name"]).toBe("traject-tool-agent");
      expect(runSpan?.["name"]).toBe("traject-tool-agent.run");
      expect(runSpan?.["status"]).toBe("OK");

      expect(trajectServer.captured.scores.length).toBe(1);
      expect(trajectServer.captured.scores[0]?.["name"]).toBe("omega.step_reward");
      expect(trajectServer.captured.scores[0]?.["value"]).toBe(1);
    } finally {
      client.close();
      await trajectServer.close();
    }
  });

  it("tees OMEGA_TRAJECTDB_URL through teeWithDefaultTraceEgress and flushes on closeDefaultTraceEgress", async () => {
    const trajectServer = await startTrajectCaptureServer();
    try {
      const env = { OMEGA_TRAJECTDB_URL: trajectServer.baseUrl };
      const local = new InMemoryTraceSink();
      const teed = teeWithDefaultTraceEgress(local, env);
      const echoTool: ToolDefinition = {
        name: "echo_value",
        description: "Echoes a value",
        inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
        async execute(args) {
          return { echoed: (args as Record<string, unknown>)["value"] };
        }
      };
      const provider = makeToolCallingProvider("openrouter/openai/gpt-4o-mini", "echo_value", { value: "trajectdb" });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(echoTool),
        trace: teed
      });
      const spec: AgentSpec = {
        id: "cli-run-agent",
        name: "CLI Run Agent",
        model: provider.id,
        instructions: "Echo and reply.",
        tools: ["echo_value"],
        skills: [],
        handoffs: [],
        memory: false
      };

      const result = await runtime.run(spec, { input: "Echo trajectdb" });
      await closeDefaultTraceEgress();

      expect(trajectServer.captured.spans.length).toBe(2);
      expect(trajectServer.captured.spans.some((s) => s["tool_name"] === "echo_value" && s["status"] === "OK")).toBe(true);
      expect(trajectServer.captured.spans.some((s) => s["kind"] === "AGENT" && s["status"] === "OK")).toBe(true);
      expect(trajectServer.captured.flushes).toBe(1);

      const localEvents = await local.list(result.traceId);
      expect(localEvents.some((e) => e.kind === "tool.finished")).toBe(true);
      expect(localEvents.some((e) => e.kind === "run.finished")).toBe(true);
    } finally {
      await trajectServer.close();
    }
  });

  it("writes a run-level AGENT span even for 0-tool runs (e.g. omega init greeter + omega run)", async () => {
    const trajectServer = await startTrajectCaptureServer();
    try {
      const env = { OMEGA_TRAJECTDB_URL: trajectServer.baseUrl };
      const detail = resolveDefaultTraceSinkDetail(env);
      expect(detail.trajectdb).toBe(true);
      const provider: ModelProvider = {
        id: "openrouter/openai/gpt-4o-mini",
        supports: ["text"],
        async generate() {
          return { content: "Bonjour!" };
        }
      };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        trace: detail.sink
      });
      const spec: AgentSpec = {
        id: "greeter",
        name: "Greeter",
        model: provider.id,
        instructions: "Greet warmly.",
        tools: [],
        skills: [],
        handoffs: [],
        memory: false
      };

      const result = await runtime.run(spec, { input: "Say hello in French." });
      expect(result.content).toBe("Bonjour!");
      await closeDefaultTraceEgress();

      expect(trajectServer.captured.spans.length).toBe(1);
      expect(trajectServer.captured.spans[0]?.["kind"]).toBe("AGENT");
      expect(trajectServer.captured.spans[0]?.["agent_name"]).toBe("greeter");
      expect(trajectServer.captured.spans[0]?.["status"]).toBe("OK");
    } finally {
      await trajectServer.close();
    }
  });

  it("records ERROR status when a tool fails and respects OMEGA_TRACE_EXPORT_MODE=off", async () => {
    const trajectServer = await startTrajectCaptureServer();
    const client = new TrajectClient({ baseUrl: trajectServer.baseUrl, maxRetries: 0 });
    try {
      const db = createTrajectDB({ remoteClient: client });
      const sink = createTrajectDBTraceSink(db, { agentId: "failing-tool-agent" });
      const failingTool: ToolDefinition = {
        name: "failing_step",
        description: "Always fails",
        inputSchema: { type: "object", properties: {} },
        async execute() {
          throw new Error("disk write refused");
        }
      };
      const provider = makeToolCallingProvider("openrouter/openai/gpt-4o-mini", "failing_step", {});
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(failingTool),
        trace: sink
      });
      const spec: AgentSpec = {
        id: "failing-tool-agent",
        name: "Failing Tool Agent",
        model: provider.id,
        instructions: "Call failing_step then reply.",
        tools: ["failing_step"],
        skills: [],
        handoffs: [],
        memory: false
      };

      await runtime.run(spec, { input: "Run failing_step" });
      await db.flushRemote(true);

      const errSpan = trajectServer.captured.spans.find((s) => s["tool_name"] === "failing_step");
      expect(errSpan).toBeDefined();
      expect(errSpan?.["status"]).toBe("ERROR");

      vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", "off");
      const offDetail = resolveDefaultTraceSinkDetail({ OMEGA_TRAJECTDB_URL: trajectServer.baseUrl });
      expect(offDetail.trajectdb).toBeUndefined();
    } finally {
      client.close();
      await trajectServer.close();
    }
  });

  it("flushes multi-tool live HTTP runs via flushDefaultTrajectDbEgress and classifies error:null vs tool.error/run.aborted accurately", async () => {
    const trajectServer = await startTrajectCaptureServer();
    try {
      const env = { OMEGA_TRAJECTDB_URL: trajectServer.baseUrl };
      const detail = resolveDefaultTraceSinkDetail(env);
      expect(detail.trajectdb).toBe(true);

      let turn = 0;
      const provider: ModelProvider = {
        id: "openrouter/openai/gpt-4o-mini",
        supports: ["text", "tools"],
        async generate() {
          turn += 1;
          if (turn === 1) {
            return {
              content: "",
              toolCalls: [
                { id: "c-1", name: "lookup_item", arguments: { id: "a" } },
                { id: "c-2", name: "save_item", arguments: { id: "a", value: "ok" } }
              ]
            };
          }
          return { content: "All two tools finished." };
        }
      };

      const lookupTool: ToolDefinition = {
        name: "lookup_item",
        description: "Lookup",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        async execute() {
          return { found: true };
        }
      };
      const saveTool: ToolDefinition = {
        name: "save_item",
        description: "Save",
        inputSchema: { type: "object", properties: { id: { type: "string" }, value: { type: "string" } } },
        async execute() {
          return { saved: true };
        }
      };

      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(lookupTool).register(saveTool),
        trace: detail.sink
      });
      const spec: AgentSpec = {
        id: "multi-tool-agent",
        name: "Multi Tool Agent",
        model: provider.id,
        instructions: "Run tools and finish.",
        tools: ["lookup_item", "save_item"],
        skills: [],
        handoffs: [],
        memory: false
      };

      const result = await runtime.run(spec, { input: "Lookup and save" });
      expect(result.content).toBe("All two tools finished.");

      // Explicit mid-process flush keeps the memoized egress alive and persists all 3 spans (2 tools + 1 AGENT).
      await flushDefaultTrajectDbEgress(true);
      expect(trajectServer.captured.flushes).toBe(1);
      expect(trajectServer.captured.spans.length).toBe(3);
      expect(trajectServer.captured.spans.some((s) => s["tool_name"] === "lookup_item" && s["status"] === "OK")).toBe(true);
      expect(trajectServer.captured.spans.some((s) => s["tool_name"] === "save_item" && s["status"] === "OK")).toBe(true);
      expect(trajectServer.captured.spans.some((s) => s["kind"] === "AGENT" && s["status"] === "OK")).toBe(true);

      // Direct sink lifecycle checks: error: null stays OK, isError/tool.error/run.aborted become ERROR.
      const client = new TrajectClient({ baseUrl: trajectServer.baseUrl, maxRetries: 0 });
      try {
        const db = createTrajectDB({ remoteClient: client });
        const sink = createTrajectDBTraceSink(db, { agentId: "lifecycle-agent" });
        const ts = new Date().toISOString();
        sink.record({ traceId: "tr-life", runId: "run-life", timestamp: ts, kind: "tool.finished", data: { name: "ok_null_err", ok: true, error: null } });
        sink.record({ traceId: "tr-life", runId: "run-life", timestamp: ts, kind: "tool.finished", data: { name: "flag_is_err", isError: true } });
        sink.record({ traceId: "tr-life", runId: "run-life", timestamp: ts, kind: "tool.error", data: { name: "explicit_tool_err", error: { message: "boom" } } });
        sink.record({ traceId: "tr-life", runId: "run-life", timestamp: ts, kind: "run.aborted", data: { reason: "timeout" } });
        await db.flushRemote(true);

        const okNull = trajectServer.captured.spans.find((s) => s["tool_name"] === "ok_null_err");
        const flagErr = trajectServer.captured.spans.find((s) => s["tool_name"] === "flag_is_err");
        const explicitErr = trajectServer.captured.spans.find((s) => s["tool_name"] === "explicit_tool_err");
        const abortedRun = trajectServer.captured.spans.find((s) => s["agent_name"] === "lifecycle-agent" && s["kind"] === "AGENT");
        expect(okNull?.["status"]).toBe("OK");
        expect(flagErr?.["status"]).toBe("ERROR");
        expect(explicitErr?.["status"]).toBe("ERROR");
        expect(abortedRun?.["status"]).toBe("ERROR");
      } finally {
        client.close();
      }
    } finally {
      await trajectServer.close();
    }
  });

  it("records a tool span for tool.repeat_suppressed events so span count matches reported tool calls + 1", async () => {
    const trajectServer = await startTrajectCaptureServer();
    const client = new TrajectClient({ baseUrl: trajectServer.baseUrl, maxRetries: 0 });
    try {
      const db = createTrajectDB({ remoteClient: client });
      const sink = createTrajectDBTraceSink(db, { agentId: "repeat-agent" });
      const ts = new Date().toISOString();
      sink.record({ traceId: "tr-rep", runId: "run-rep", timestamp: ts, kind: "tool.finished", data: { name: "find_files", callId: "c1", ok: true } });
      sink.record({ traceId: "tr-rep", runId: "run-rep", timestamp: ts, kind: "tool.repeat_suppressed", data: { name: "find_files", callId: "c2", priorCallId: "c1" } });
      sink.record({ traceId: "tr-rep", runId: "run-rep", timestamp: ts, kind: "run.finished", data: { status: "completed" } });
      await db.flushRemote(true);

      const toolSpans = trajectServer.captured.spans.filter((s) => s["tool_name"] === "find_files");
      const agentSpans = trajectServer.captured.spans.filter((s) => s["kind"] === "AGENT" && s["agent_name"] === "repeat-agent");
      expect(toolSpans.length).toBe(2);
      expect(toolSpans.every((s) => s["status"] === "OK")).toBe(true);
      expect(agentSpans.length).toBe(1);
    } finally {
      client.close();
      await trajectServer.close();
    }
  });

  it("records one tool span for a repeated call that ran again before it was answered with the short answer", async () => {
    const trajectServer = await startTrajectCaptureServer();
    const client = new TrajectClient({ baseUrl: trajectServer.baseUrl, maxRetries: 0 });
    try {
      const db = createTrajectDB({ remoteClient: client });
      const trace = createTrajectDBTraceSink(db, { agentId: "look-agent" });
      let turns = 0;
      const provider: ModelProvider = {
        id: "look-model",
        supports: ["text"],
        async generate() {
          turns += 1;
          return turns > 3 ? { content: "Done." } : { content: "", toolCalls: [{ id: `c${turns}`, name: "state_status", arguments: { of: "x" } }] };
        }
      };
      const tool = defineTool({
        name: "state_status",
        description: "The state.",
        inputSchema: { type: "object", properties: { of: { type: "string" } }, additionalProperties: false },
        annotations: withBuiltInToolIdentity("state_status", { readOnly: true, repeatPolicy: "reuse-until-mutation" }),
        execute: () => ({ state: "on" })
      });
      const output = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(tool), trace }).run(
        { id: "look-agent", name: "Look", instructions: "Look.", model: provider.id, tools: ["state_status"] },
        { input: "Look." }
      );
      expect(output.toolResults.map((result) => result.metadata?.repeatSuppressed === true)).toEqual([false, true, true]);
      await db.flushRemote(true);
      expect(trajectServer.captured.spans.filter((s) => s["tool_name"] === "state_status").length).toBe(3);
    } finally {
      client.close();
      await trajectServer.close();
    }
  });
});
