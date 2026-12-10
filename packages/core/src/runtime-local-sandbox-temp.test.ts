import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  SANDBOX_TEMP_DIRECTORY_PREFIX,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type AgentWorkflow,
  type LocalSandboxPolicy,
  type ModelProvider,
  type ModelResponse,
  type Sandbox
} from "./index.js";

// A local sandbox the runtime builds from the spec (no `sandboxFactory`) is created for one run and
// held by nothing after it, so the runtime disposes it, which deletes its private temp directory (the
// default). A sandbox the caller injects stays the caller's to dispose unless `disposeSandboxAfterRun`
// is set. So by default a later turn, or a later workflow step, no longer finds a temp file an earlier
// one left; with tempDirectory: "shared" (the opt-out) nothing is deleted and it still does.
//
// Every scratch directory here is made under one root of this file's own in the repository's
// .omega/tmp (git ignores it), not in the OS temp directory, and each test points the host's TMPDIR at
// one of them (`hostTemp`). On macOS and Linux, where os.tmpdir() reads TMPDIR, shared temp files and
// the private directories land in it, so these tests create nothing in the developer's temp directory.
// On Linux the private policies carry an XDG_RUNTIME_DIR, so a user with no /run/user/<uid> does not
// have the directory withheld (sandbox-temp-directory.test.ts covers that rule).

const SCRATCH_BASE = fileURLToPath(new URL("../../../.omega/tmp/", import.meta.url));
let fileRoot = "";
const roots: string[] = [];
const savedTmpdir = { set: false, value: undefined as string | undefined };
let hostTemp = "";
let linuxRuntimeEnv: Record<string, string> = {};
beforeAll(async () => {
  await mkdir(SCRATCH_BASE, { recursive: true });
  fileRoot = await mkdtemp(path.join(SCRATCH_BASE, "omega-runtime-temp-"));
});
afterAll(async () => {
  if (fileRoot !== "") await rm(fileRoot, { recursive: true, force: true });
});
beforeEach(async () => {
  hostTemp = await scratchHostTemp();
  linuxRuntimeEnv = process.platform === "linux" ? { XDG_RUNTIME_DIR: await scratchRoot("runtime") } : {};
});
afterEach(async () => {
  if (savedTmpdir.set) {
    if (savedTmpdir.value === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir.value;
    savedTmpdir.set = false;
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratchRoot(label: string): Promise<string> {
  const root = await mkdtemp(path.join(fileRoot, `${label}-`));
  roots.push(root);
  return root;
}

/** Points the host's TMPDIR at a scratch directory for this test, so shared temp files land there. */
async function scratchHostTemp(): Promise<string> {
  const directory = await scratchRoot("host");
  if (!savedTmpdir.set) Object.assign(savedTmpdir, { set: true, value: process.env.TMPDIR });
  process.env.TMPDIR = directory;
  return directory;
}

/** A local policy with a private temp directory, named explicitly (with, on Linux, an XDG_RUNTIME_DIR). */
function privateLocalPolicy(root: string): LocalSandboxPolicy {
  return { mode: "local", root, tempDirectory: "private", ...(Object.keys(linuxRuntimeEnv).length > 0 ? { env: linuxRuntimeEnv } : {}) };
}

/** A local policy that names no tempDirectory, so it gets the default (with, on Linux, an XDG_RUNTIME_DIR). */
function defaultLocalPolicy(root: string): LocalSandboxPolicy {
  return { mode: "local", root, ...(Object.keys(linuxRuntimeEnv).length > 0 ? { env: linuxRuntimeEnv } : {}) };
}

class ProbeOnceProvider implements ModelProvider {
  readonly id = "temp-probe";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    return this.turn === 1
      ? { content: "Probing.", toolCalls: [{ id: "probe", name: "temp_probe", arguments: {} }] }
      : { content: "Done." };
  }
}

/** A runtime whose one tool records the TMPDIR a sandbox command sees. */
function probeRuntime(seen: string[], options: { readonly sandboxFactory?: () => Sandbox } = {}): OmegaRuntime {
  const probe = defineTool({
    name: "temp_probe",
    description: "Prints the temp directory a sandbox command sees.",
    inputSchema: { type: "object", properties: {} },
    async execute(_, context) {
      const result = await context.sandbox.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.env.TMPDIR ?? '')"]
      });
      seen.push(result.stdout);
      return { ok: result.exitCode === 0 };
    }
  });
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new ProbeOnceProvider()),
    tools: new ToolRegistry().register(probe),
    ...(options.sandboxFactory !== undefined ? { sandboxFactory: options.sandboxFactory } : {})
  });
}

async function agentWithLocalSandbox(): Promise<{ readonly agent: AgentSpec; readonly root: string }> {
  const root = await scratchRoot("root");
  // `createSandbox(agent.sandbox)` hands the spec's block to LocalSandbox whole, so tempDirectory reaches it.
  const sandbox = privateLocalPolicy(root);
  return {
    root,
    agent: {
      id: "agent_temp_probe",
      name: "Temp Probe Agent",
      instructions: "Probe the temp directory.",
      model: "temp-probe",
      tools: ["temp_probe"],
      sandbox
    }
  };
}

/** Answers each run with one `temp_note` call carrying the next action, then "Done.". */
class TurnScriptProvider implements ModelProvider {
  readonly id = "temp-turns";
  readonly supports = ["text"] as const;
  private calls = 0;

  constructor(private readonly actions: readonly string[]) {}

  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls % 2 === 0) return { content: "Done." };
    const action = this.actions[(this.calls - 1) / 2]!;
    return { content: action, toolCalls: [{ id: `note-${this.calls}`, name: "temp_note", arguments: { action } }] };
  }
}

const NOTE = "require('path').join(require('os').tmpdir(), 'omega-turn-note.txt')";

describe("OmegaRuntime and a local sandbox's private temp directory", () => {
  it("disposes a local sandbox it built from the spec, so its temp directory is gone after the run", async () => {
    const seen: string[] = [];
    const { agent } = await agentWithLocalSandbox();
    const output = await probeRuntime(seen).run(agent, { input: "probe" });
    expect(output.toolResults.map((result) => result.ok)).toEqual([true]);
    expect(seen).toHaveLength(1);
    expect(path.basename(seen[0]!).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(existsSync(seen[0]!)).toBe(false);
  });

  it("leaves a sandbox from sandboxFactory alone when disposeSandboxAfterRun is not set, and reuses it across runs", async () => {
    const seen: string[] = [];
    const { agent, root } = await agentWithLocalSandbox();
    const sandbox = new LocalSandbox(privateLocalPolicy(root));
    await probeRuntime(seen, { sandboxFactory: () => sandbox }).run(agent, { input: "probe" });
    await probeRuntime(seen, { sandboxFactory: () => sandbox }).run(agent, { input: "probe again" });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(sandbox.describeTempDirectory().path);
    expect(seen[1]).toBe(seen[0]);
    expect(existsSync(seen[0]!)).toBe(true);
    await sandbox.dispose();
    expect(existsSync(seen[0]!)).toBe(false);
  });

  it("loses a spec sandbox's temp file between turns by default, because each run disposes its private directory", async () => {
    const seen = await twoTurns(await scratchRoot("turns"));
    expect(path.basename(seen[0]!).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(path.dirname(seen[0]!)).toBe(hostTemp);
    expect(existsSync(seen[0]!)).toBe(false);
    expect(seen[1]).toMatch(/^exit 1: .*ENOENT/s);
  });

  it('keeps a temp file from one turn to the next on a spec sandbox with tempDirectory: "shared"', async () => {
    const seen = await twoTurns(await scratchRoot("turns-shared"), "shared");
    expect(seen).toEqual([hostTemp, "from turn 1"]);
  });

  it("loses a private spec sandbox's temp file between turns, because each run disposes its sandbox", async () => {
    const seen = await twoTurns(await scratchRoot("turns-private"), "private");
    expect(path.basename(seen[0]!).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(existsSync(seen[0]!)).toBe(false);
    expect(seen[1]).toMatch(/^exit 1: .*ENOENT/s);
  });

  it("breaks a workflow tool node's temp handoff by default: each node's sandbox is private and disposed after the node", async () => {
    const run = await handoffWorkflow(await scratchRoot("workflow-default"));
    expect(run.status).toBe("failed");
    const written = run.steps.find((step) => step.nodeId === "write")?.toolResult?.content as { readonly path: string };
    expect(path.basename(path.dirname(path.dirname(written.path))).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(run.steps.find((step) => step.nodeId === "read")?.error).toMatch(/ENOENT/);
  });

  it('lets a workflow tool node read a temp file the previous node left, with a "shared" sandboxFactory and disposeSandboxAfterRun', async () => {
    // A workflow normalizes a tool node's sandbox to the portable fields, so the opt-out goes through sandboxFactory.
    const root = await scratchRoot("workflow");
    const run = await handoffWorkflow(root, () => new LocalSandbox({ mode: "local", root, tempDirectory: "shared" }));
    expect(run.status).toBe("succeeded");
    const written = run.steps.find((step) => step.nodeId === "write")?.toolResult?.content as { readonly path: string };
    expect(path.dirname(path.dirname(written.path))).toBe(hostTemp);
    expect(run.steps.find((step) => step.nodeId === "read")?.toolResult?.content).toEqual({ text: "from node 1" });
    // Each node's sandbox was disposed, and none made a directory of its own.
    expect((await readdir(hostTemp)).filter((name) => name.startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX))).toEqual([]);
  });

  it("breaks that handoff when each node's sandbox is private and disposed after the node", async () => {
    const root = await scratchRoot("workflow-private");
    const run = await handoffWorkflow(root, () => new LocalSandbox(privateLocalPolicy(root)));
    expect(run.status).toBe("failed");
    const written = run.steps.find((step) => step.nodeId === "write")?.toolResult?.content as { readonly path: string };
    expect(path.basename(path.dirname(path.dirname(written.path))).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
    expect(run.steps.find((step) => step.nodeId === "read")?.error).toMatch(/ENOENT/);
  });
});

/** Two runs of one agent whose spec sandbox writes a temp note in the first run and reads it in the second. */
async function twoTurns(root: string, tempDirectory?: "private" | "shared"): Promise<string[]> {
  const seen: string[] = [];
  const note = defineTool({
    name: "temp_note",
    description: "Writes a note in the temp directory, or reads it back.",
    inputSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
    async execute(input, context) {
      const write = (input as { action: string }).action === "write";
      const result = await context.sandbox.run({
        command: process.execPath,
        args: ["-e", write
          ? `require('fs').writeFileSync(${NOTE}, 'from turn 1'); process.stdout.write(process.env.TMPDIR ?? '')`
          : `process.stdout.write(require('fs').readFileSync(${NOTE}, 'utf8'))`]
      });
      seen.push(result.exitCode === 0 ? result.stdout : `exit ${result.exitCode}: ${result.stderr}`);
      return { ok: result.exitCode === 0 };
    }
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new TurnScriptProvider(["write", "read"])),
    tools: new ToolRegistry().register(note)
  });
  const sandbox: LocalSandboxPolicy = tempDirectory === "private"
    ? privateLocalPolicy(root)
    : tempDirectory === "shared" ? { mode: "local", root, tempDirectory: "shared" } : defaultLocalPolicy(root);
  const agent: AgentSpec = {
    id: "agent_temp_turns",
    name: "Temp Turns Agent",
    instructions: "Write a note, then read it.",
    model: "temp-turns",
    tools: ["temp_note"],
    sandbox
  };
  // Each run builds its own sandbox from the spec and disposes it at the end.
  await runtime.run(agent, { input: "turn 1" });
  await runtime.run(agent, { input: "turn 2" });
  return seen;
}

/**
 * A workflow whose first tool node writes a file under a new temp directory and hands its path to the
 * second, which reads it; the runtime disposes each node's sandbox after the node.
 */
async function handoffWorkflow(root: string, sandboxFactory?: () => Sandbox) {
  const handoff = defineTool({
    name: "temp_handoff",
    description: "Writes a file under a new temp directory and returns its path, or reads a path.",
    inputSchema: { type: "object", properties: { action: { type: "string" }, path: { type: "string" } }, required: ["action"] },
    async execute(input, context) {
      const { action, path: file } = input as { readonly action: string; readonly path?: string };
      const result = await context.sandbox.run({
        command: process.execPath,
        args: action === "write"
          ? ["-e", "const p = require('path'); const fs = require('fs'); const d = fs.mkdtempSync(p.join(require('os').tmpdir(), 'handoff-')); const f = p.join(d, 'out.txt'); fs.writeFileSync(f, 'from node 1'); process.stdout.write(f)"]
          : ["-e", "process.stdout.write(require('fs').readFileSync(process.argv[1], 'utf8'))", file ?? ""]
      });
      if (result.exitCode !== 0) throw new Error(result.stderr);
      return action === "write" ? { path: result.stdout } : { text: result.stdout };
    }
  });
  const workflow: AgentWorkflow = {
    id: "temp_handoff_flow",
    name: "Temp handoff",
    entryNodeIds: ["write"],
    nodes: [
      { id: "write", kind: "tool", config: { tool: "temp_handoff", arguments: { action: "write" } } },
      { id: "read", kind: "tool", config: { tool: "temp_handoff", arguments: { action: "read", path: "{{nodes.write.content.path}}" } } },
      { id: "final", kind: "output" }
    ],
    edges: [
      { id: "write-read", source: "write", target: "read" },
      { id: "read-final", source: "read", target: "final" }
    ],
    // On Linux an XDG_RUNTIME_DIR, so a user with no /run/user/<uid> does not have the default directory withheld.
    metadata: { toolSandbox: { mode: "local", root, ...(Object.keys(linuxRuntimeEnv).length > 0 ? { env: linuxRuntimeEnv } : {}) } }
  };
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: new ToolRegistry().register(handoff),
      disposeSandboxAfterRun: true,
      ...(sandboxFactory !== undefined ? { sandboxFactory } : {})
    })
  });
  return runner.run(workflow, { input: "go" });
}
