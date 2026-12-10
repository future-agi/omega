/**
 * The CLI surfaces of the tool forge, `omega chat --forge-tools` and `omega code-worker` (its default organs build
 * the forge): a code writer reply with nothing to test fails the forge, and what the model is told says so.
 *
 * Before, the forge's model-backed writer turned an unparseable or empty reply into an identity stub with no tests,
 * the forge adopted any code with no tests, and `forge_tool` answered "Forged + adopted ... (test-gated, passed in 1
 * round)". Now `forge_tool` answers `ok: false` with the error's name (ForgeCodegenUnparseableError or
 * ForgeNoTestsError) and the forge's reason, nothing is offered on the next turn, and nothing is saved. The writer is
 * a scripted provider (no model call): an unparseable reply, an empty reply, code with no tests, and a well-formed
 * reply with a passing test (the control).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand
} from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createChatOmegaRuntime } from "./chat/omega-runtime.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";

const ADD = "function add_numbers(input) { return input.a + input.b; }";
const REPLIES = {
  unparseable: "Sorry, I can't write that tool.",
  empty: "",
  noTests: JSON.stringify({ code: ADD, description: "Adds two numbers.", tests: [], inputSchema: { a: { type: "number" }, b: { type: "number" } } }),
  wellFormed: JSON.stringify({
    code: ADD,
    description: "Adds two numbers.",
    tests: [{ name: "adds", input: { a: 2, b: 3 }, assertion: "equals", expected: 5 }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};
const FAILS: [string, string, string, string][] = [
  ["an unparseable reply", REPLIES.unparseable, "ForgeCodegenUnparseableError", "the code writer's reply was not a JSON object"],
  ["an empty reply", REPLIES.empty, "ForgeCodegenUnparseableError", "the code writer's reply was empty"],
  ["a reply with code and no tests", REPLIES.noTests, "ForgeNoTestsError", "carried no test the forge could run"]
];
const isCodegenRequest = (request: ModelRequest): boolean =>
  (request.messages as readonly Message[]).some((m) => JSON.stringify(m.content).includes("tool-forging codegen engine"));

describe("omega chat --forge-tools: forge_tool reports a reply with nothing to test as a failure", () => {
  const forgeToolResult = async (reply: string) => {
    const writer: ModelProvider = {
      id: "chat-writer",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        return { content: isCodegenRequest(request) ? reply : "ok" };
      }
    };
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: ["--forge-tools"],
      provider: writer,
      model: writer.id,
      tools: [],
      memory: new InMemoryMemoryStore(),
      approveTool: () => ({ approved: true }),
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: false,
      io: {}
    });
    const forgeTool = runtime.app.runtime.tools.get("forge_tool");
    expect(forgeTool).toBeDefined();
    return (await forgeTool!.execute({ capability: "add_numbers", reason: "need math" }, {} as never)) as Record<string, unknown>;
  };

  it.each(FAILS)("%s: ok false, the error name and the reason; never test-gated or passed", async (_label, reply, errorName, words) => {
    const out = await forgeToolResult(reply);
    expect(out).toMatchObject({ ok: false, adopted: false, error: errorName });
    expect(String(out["message"])).toMatch(/^forge_tool failed: /);
    expect(String(out["message"])).toContain(words);
    expect(out["hint"]).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/test-gated|passed in|Forged \+ adopted/);
  }, 60_000);

  it("control: a well-formed reply whose test passes is adopted, with the test-gated hint", async () => {
    const out = await forgeToolResult(REPLIES.wellFormed);
    expect(out).toMatchObject({ ok: true, adopted: true });
    expect(String(out["hint"])).toContain("(test-gated, passed in 1 round)");
  }, 60_000);
});

/** Records commands; nothing runs and nothing leaves the process. */
class RecordingSandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly commands: SandboxRunCommand[] = [];
  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }
  async readFile(): Promise<string> { return ""; }
  async writeFile(): Promise<void> {}
  async listFiles(): Promise<string[]> { return []; }
  async beginExecutedVerificationAttempt() {
    return { sandbox: new RecordingSandbox(), workspaceRoot: "/workspace", dispose: async () => {} };
  }
}

/** Calls forge_tool, then answers. A codegen request gets `reply`; organ side requests get a benign reply. */
class ForgeThenAnswerProvider implements ModelProvider {
  readonly id = "cw-forge";
  readonly supports = ["text"] as const;
  readonly offered: string[][] = [];
  forgeToolMessage = "";
  codegenRequests = 0;
  constructor(private readonly reply: string) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = (request.messages as readonly Message[]).map((m) => JSON.stringify(m.content)).join("\n");
    if (request.tools.length === 0 || request.toolChoice === "none") {
      if (text.includes("verification-contract extractor")) return { content: '{"deliverables":[],"statedCheck":null,"properties":[],"sizeLimits":[]}' };
      if (text.includes("ADVERSARIAL VERIFIER") || request.agent.id === "harness-skeptic") return { content: "VERDICT: CORRECT" };
      if (isCodegenRequest(request)) {
        this.codegenRequests += 1;
        return { content: this.reply };
      }
      return { content: request.toolChoice === "none" ? "done" : "{}" };
    }
    this.offered.push(request.tools.map((tool) => String(tool.name)).sort());
    const tools = (request.messages as readonly Message[]).filter((m) => m.role === "tool");
    if (tools.length === 0) return { content: "", toolCalls: [{ id: "forge-1", name: "forge_tool", arguments: { capability: "add_numbers", reason: "no adder tool" } }] };
    this.forgeToolMessage = tools.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    return { content: "done" };
  }
}

describe("omega code-worker chat (default organs, the forge on): a reply with nothing to test fails the forge", () => {
  const cleanup: (() => void)[] = [];
  beforeEach(() => {
    // Hermetic: no embedder, and no mind directory, forged-tool store or governed flag from this host.
    vi.stubEnv("OMEGA_OFFLINE", "1");
    vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
    vi.stubEnv("OMEGA_CODE_WORKER_MIND_DIR", "");
    vi.stubEnv("OMEGA_FORGED_TOOL_STORE", "");
    vi.stubEnv("OMEGA_FORGE_GOVERNED", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const undo of cleanup.splice(0)) undo();
  });

  const codeWorkerTurn = async (reply: string, options: { trusted?: boolean } = {}) => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-cw-forge-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-cw-forge-ws-"));
    cleanup.push(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    });
    // The operator trusted this workspace: an undecided directory runs reduced, and code-worker builds no forge there.
    if (options.trusted !== false) recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });
    const provider = new ForgeThenAnswerProvider(reply);
    const agent: AgentSpec = { id: "omega-code-worker", name: "Omega Code Worker", instructions: "Use terminal tools.", model: provider.id, tools: ["terminal.read_file", "terminal.exec"] };
    await runCodeWorkerChatRuntime({
      args: [],
      task: "Add 2 and 3 with a tool.",
      sandboxRoot: workspace,
      provider,
      agent,
      env: { ...process.env, OMEGA_HOME: home },
      sandboxFactory: () => new RecordingSandbox(),
      sandboxKind: "local"
    });
    return provider;
  };

  it.each(FAILS)("%s: the tool result is ok false with the error name and the reason; no forged tool is offered next", async (_label, reply, errorName, words) => {
    const provider = await codeWorkerTurn(reply);
    expect(provider.offered[0]).toContain("forge_tool");
    expect(provider.codegenRequests).toBe(1);
    expect(provider.forgeToolMessage).toContain('"ok":false');
    expect(provider.forgeToolMessage).toContain(`"error":"${errorName}"`);
    expect(provider.forgeToolMessage).toContain(words);
    expect(provider.forgeToolMessage).not.toMatch(/test-gated|passed in|Forged \+ adopted/);
    expect(provider.offered[1]).not.toContain("add_numbers");
  }, 120_000);

  it("control: a well-formed reply is adopted and add_numbers is offered on the next turn", async () => {
    const provider = await codeWorkerTurn(REPLIES.wellFormed);
    expect(provider.forgeToolMessage).toContain('"adopted":true');
    expect(provider.forgeToolMessage).toContain("test-gated, passed in 1 round");
    expect(provider.offered[1]).toContain("add_numbers");
  }, 120_000);

  it("an undecided workspace runs reduced: forge_tool is not offered, no codegen request is made, and stderr says the forge is off", async () => {
    const stderr: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    cleanup.push(() => write.mockRestore());
    const provider = await codeWorkerTurn(REPLIES.wellFormed, { trusted: false });
    expect(provider.offered[0]).not.toContain("forge_tool");
    expect(provider.codegenRequests).toBe(0);
    expect(provider.forgeToolMessage).toContain("runtime tool allowlist denied");
    expect(provider.forgeToolMessage).not.toContain('"adopted":true');
    expect(provider.offered.flat()).not.toContain("add_numbers");
    expect(stderr.join("")).toContain("omega code-worker: this directory is running REDUCED (directory trust)");
    expect(stderr.join("")).toContain("the tool forge is off, since a forged tool can read files and reach the network");
  }, 120_000);
});
