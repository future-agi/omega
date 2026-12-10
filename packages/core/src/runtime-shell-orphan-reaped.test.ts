// A command that leaves a background process holding its pipes (`sleep 300 & echo $!`) returns when its shell exits,
// and the background process keeps running for the rest of the run. When the run ends, the runtime disposes the local
// sandbox it built, which kills that process and records one `shell.orphan_reaped` event with its pid and its command
// name, and no arguments.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse
} from "./index.js";

const SCRATCH_BASE = fileURLToPath(new URL("../../../.omega/tmp/", import.meta.url));
let root = "";
beforeAll(async () => {
  await mkdir(SCRATCH_BASE, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH_BASE, "omega-orphan-reap-"));
});
afterAll(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
});

const MARKER = "300.613";

class BackgroundOnceProvider implements ModelProvider {
  readonly id = "orphan-probe";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    return this.turn === 1
      ? { content: "Starting.", toolCalls: [{ id: "bg", name: "background_sleep", arguments: {} }] }
      : { content: "Done." };
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("run end reaps a background process a shell command left running", () => {
  it("records one shell.orphan_reaped event with the pid and the command name, and the process is gone", async () => {
    const pids: number[] = [];
    const aliveAfterCall: boolean[] = [];
    const tool = defineTool({
      name: "background_sleep",
      description: "Starts a background sleep and prints its pid.",
      inputSchema: { type: "object", properties: {} },
      async execute(_, context) {
        const result = await context.sandbox.run({ command: "sh", args: ["-c", `sleep ${MARKER} & echo $!`], timeoutMs: 60_000 });
        const pid = Number(result.stdout.trim());
        pids.push(pid);
        aliveAfterCall.push(alive(pid));
        return { ok: result.exitCode === 0, pid };
      }
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new BackgroundOnceProvider()),
      tools: new ToolRegistry().register(tool),
      trace
    });
    const agent: AgentSpec = {
      id: "agent_orphan_probe",
      name: "Orphan Probe Agent",
      instructions: "Start a background sleep.",
      model: "orphan-probe",
      tools: ["background_sleep"],
      sandbox: { mode: "local", root }
    } as AgentSpec;
    const started = Date.now();
    try {
      const output = await runtime.run(agent, { input: "go" });
      expect(output.content).toBe("Done.");
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(pids).toHaveLength(1);
      expect(aliveAfterCall).toEqual([true]);
      const reaped = trace.events.filter((event) => event.kind === "shell.orphan_reaped");
      expect(reaped).toHaveLength(1);
      expect(reaped[0]!.data).toMatchObject({ pid: pids[0], command: "sleep" });
      expect(JSON.stringify(reaped[0]!.data)).not.toContain(MARKER);
      for (let waited = 0; waited < 2_000 && alive(pids[0]!); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(alive(pids[0]!)).toBe(false);
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 20_000);

  it("records no event when the run's commands leave nothing running", async () => {
    const tool = defineTool({
      name: "background_sleep",
      description: "Runs a plain command.",
      inputSchema: { type: "object", properties: {} },
      async execute(_, context) {
        const result = await context.sandbox.run({ command: "sh", args: ["-c", "echo plain"], timeoutMs: 60_000 });
        return { ok: result.exitCode === 0 };
      }
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new BackgroundOnceProvider()), tools: new ToolRegistry().register(tool), trace });
    const agent = { id: "agent_plain_probe", name: "Plain Probe Agent", instructions: "Run a command.", model: "orphan-probe", tools: ["background_sleep"], sandbox: { mode: "local", root } } as AgentSpec;
    await runtime.run(agent, { input: "go" });
    expect(trace.events.filter((event) => event.kind === "shell.orphan_reaped")).toHaveLength(0);
  }, 20_000);

  it("reaps a background process that let go of the pipes, so the call settled on close", async () => {
    const pids: number[] = [];
    const tool = defineTool({
      name: "background_sleep",
      description: "Starts a background sleep with its output sent elsewhere and prints its pid.",
      inputSchema: { type: "object", properties: {} },
      async execute(_, context) {
        const result = await context.sandbox.run({ command: "sh", args: ["-c", `sleep ${MARKER} >/dev/null 2>&1 & echo $!`], timeoutMs: 60_000 });
        pids.push(Number(result.stdout.trim()));
        return { ok: result.exitCode === 0 };
      }
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new BackgroundOnceProvider()), tools: new ToolRegistry().register(tool), trace });
    const agent = { id: "agent_redirect_probe", name: "Redirect Probe Agent", instructions: "Start a background sleep.", model: "orphan-probe", tools: ["background_sleep"], sandbox: { mode: "local", root } } as AgentSpec;
    try {
      await runtime.run(agent, { input: "go" });
      const reaped = trace.events.filter((event) => event.kind === "shell.orphan_reaped");
      expect(reaped).toHaveLength(1);
      expect(reaped[0]!.data).toMatchObject({ pid: pids[0], command: "sleep" });
      for (let waited = 0; waited < 2_000 && alive(pids[0]!); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(alive(pids[0]!)).toBe(false);
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 20_000);
});
