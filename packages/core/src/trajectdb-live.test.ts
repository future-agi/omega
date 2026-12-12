import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeDefaultTraceEgress,
  createTrajectDB,
  createTrajectDBTraceSink,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  teeWithDefaultTraceEgress,
  ToolRegistry,
  TrajectClient,
  type AgentSpec,
  type ModelProvider,
  type ToolDefinition
} from "./index.js";

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate loopback port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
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
          toolCalls: [{ id: `call-${toolName}-${turn}`, name: toolName, arguments: toolArgs }]
        };
      }
      return { content: `Completed after calling ${toolName}.` };
    }
  };
}

const envBin = process.env["TRAJECTDB_BIN"];
const envUrl = process.env["TRAJECTDB_URL"];
const hasTarget = Boolean((envBin && fs.existsSync(envBin)) || (envUrl && envUrl.trim().length > 0));

describe.skipIf(!hasTarget)("OmegaRuntime -> Live TrajectDB Runtime Trace Sink E2E", () => {
  let baseUrl = envUrl?.trim() ?? "";
  let proc: ChildProcess | undefined;
  let dataDir: string | undefined;
  let client: TrajectClient;

  beforeAll(async () => {
    if (!baseUrl) {
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omega-trajectdb-runtime-live-"));
      const port = await allocatePort();
      baseUrl = `http://127.0.0.1:${port}`;
      proc = spawn(envBin!, ["serve", "--data", dataDir, "--bind", `127.0.0.1:${port}`], {
        stdio: "ignore"
      });
    }
    client = new TrajectClient({ baseUrl, maxRetries: 2, timeoutMs: 10_000 });
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const h = await client.health();
        if (h["status"] === "ok") {
          ready = true;
          break;
        }
      } catch {
        // wait for server startup
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) {
      throw new Error(`TrajectDB server did not become healthy at ${baseUrl}`);
    }
  }, 30_000);

  afterAll(async () => {
    await closeDefaultTraceEgress().catch(() => {});
    client?.close();
    if (proc) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 250));
      if (!proc.killed) proc.kill("SIGKILL");
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("persists real TOOL and AGENT spans from OmegaRuntime.run into live TrajectDB and queries them back", async () => {
    const agentId = `live-runtime-agent-${Date.now()}`;
    const db = createTrajectDB({ remoteClient: client });
    const sink = createTrajectDBTraceSink(db, { agentId, surface: "harness" });

    const readNoteTool: ToolDefinition = {
      name: "read_note",
      description: "Reads a note by name",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      async execute(args) {
        return { text: `note:${String((args as Record<string, unknown>)["name"] ?? "")}` };
      }
    };
    const provider = makeToolCallingProvider("openrouter/openai/gpt-4o-mini", "read_note", { name: "live.txt" });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(readNoteTool),
      trace: sink
    });
    const spec: AgentSpec = {
      id: agentId,
      name: "Live Runtime Agent",
      model: provider.id,
      instructions: "Call read_note then summarize.",
      tools: ["read_note"],
      skills: [],
      handoffs: [],
      memory: false
    };

    const result = await runtime.run(spec, { input: "Read live.txt" });
    expect(result.content).toBe("Completed after calling read_note.");

    await db.flushRemote(true);
    expect(db.remoteSyncErrorCount).toBe(0);

    const rows = await client.query(
      `SELECT trace_id, span_id, kind, name, tool_name, agent_name, status FROM spans WHERE agent_name = '${agentId}'`
    );
    expect(rows.rows.length).toBeGreaterThanOrEqual(2);

    const kinds = new Set(rows.rows.map((r) => String(r["kind"] ?? "")));
    expect(kinds.has("TOOL")).toBe(true);
    expect(kinds.has("AGENT")).toBe(true);

    const toolRow = rows.rows.find((r) => r["kind"] === "TOOL");
    expect(toolRow?.["tool_name"]).toBe("read_note");
    expect(toolRow?.["status"]).toBe("OK");
  }, 30_000);

  it("tees OMEGA_TRAJECTDB_URL through teeWithDefaultTraceEgress and persists spans into live TrajectDB", async () => {
    const agentId = `live-tee-agent-${Date.now()}`;
    const local = new InMemoryTraceSink();
    const teed = teeWithDefaultTraceEgress(local, { OMEGA_TRAJECTDB_URL: baseUrl });

    const echoTool: ToolDefinition = {
      name: "echo_live",
      description: "Echoes input value",
      inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      async execute(args) {
        return { echoed: (args as Record<string, unknown>)["value"] };
      }
    };
    const provider = makeToolCallingProvider("openrouter/openai/gpt-4o-mini", "echo_live", { value: "pong" });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(echoTool),
      trace: teed
    });
    const spec: AgentSpec = {
      id: agentId,
      name: "Live Tee Agent",
      model: provider.id,
      instructions: "Call echo_live then answer.",
      tools: ["echo_live"],
      skills: [],
      handoffs: [],
      memory: false
    };

    const result = await runtime.run(spec, { input: "Echo pong" });
    expect(result.content).toBe("Completed after calling echo_live.");
    expect(local.events.length).toBeGreaterThan(0);

    await closeDefaultTraceEgress();
    await client.flush();

    const rows = await client.query(
      `SELECT kind, tool_name, agent_name, status FROM spans WHERE tool_name = 'echo_live'`
    );
    expect(rows.rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.rows[0]?.["kind"]).toBe("TOOL");
    expect(rows.rows[0]?.["status"]).toBe("OK");
  }, 30_000);
});
