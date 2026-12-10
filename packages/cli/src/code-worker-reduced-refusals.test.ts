/**
 * `omega code-worker chat` names every call it refused and went on past (lead ruling 120, Q2).
 *
 * Nobody can answer `omega code-worker`, in any directory. In a REDUCED directory its command, network and forge tools
 * stop the run (code-worker-openworld-reduced.test.ts); any other call whose own policy asks is refused, the model reads
 * the reason, and the run goes on. Such a run used to end with `status: "succeeded"` and nothing that named the refusal.
 * Now its run record (`--json` and `--out`) lists each refusal in `refused` (the tool, its call id, the reason the
 * model read), its status is `completed_with_refusals`, and its text output names the refused calls. It still exits 0:
 * the run finished, without them.
 *
 * Its own tools never ask in a reduced directory (`terminal.exec` stops the run; the file tools run unasked), so these
 * cases make `terminal.write_file` ask, as a tool whose own policy asks would: the bench's tool registry is wrapped so that
 * one tool declares `approval: { mode: "always" }`. Everything else is the real command, the real runtime and the real
 * approval handler. The sandbox only records, and the provider is scripted: nothing reaches the network or a model.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ToolRegistry,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand
} from "@omega/core";
import { codeWorkerCommand } from "./code-worker-command.js";
import { recordDirectoryTrustDecision, type DirectoryTrustDecision } from "./chat/directory-trust.js";

vi.mock("@omega/bench", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/bench")>();
  return {
    ...actual,
    registerTerminalTools: (...args: Parameters<typeof actual.registerTerminalTools>) => {
      const registry = new ToolRegistry();
      for (const tool of actual.registerTerminalTools(undefined, args[1]).list()) {
        registry.register(tool.name === "terminal.write_file"
          ? { ...tool, annotations: { ...tool.annotations, approval: { mode: "always", reason: "Fixture: this write asks first." } } }
          : tool);
      }
      return registry;
    }
  };
});

const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
  vi.stubEnv("OMEGA_CODE_WORKER_MIND_DIR", "");
  const home = mkdtempSync(path.join(tmpdir(), "omega-cw-refusals-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const undo of cleanup.splice(0)) undo();
});

/** Records every command and file write; nothing runs. */
class RecordingSandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly commands: SandboxRunCommand[] = [];
  readonly writes: string[] = [];
  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }
  async readFile(): Promise<string> {
    return "notes\n";
  }
  async writeFile(filePath: string): Promise<void> {
    this.writes.push(filePath);
  }
  async listFiles(): Promise<string[]> {
    return ["notes.txt"];
  }
  /** `--alpha-parity` verifies its answer in a disposable attempt; this one records into the same lists. */
  async beginExecutedVerificationAttempt() {
    return { sandbox: this, workspaceRoot: "/workspace", dispose: async () => {} };
  }
}

/** Reads the notes, then (with `write`) writes a summary, then answers. */
class SummaryProvider implements ModelProvider {
  readonly id = "cw-refusals";
  readonly supports = ["text"] as const;
  private step = 0;
  constructor(private readonly write: boolean) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = request.messages.map((message) => JSON.stringify(message.content)).join("\n");
    if (request.tools.length === 0 || request.toolChoice === "none") {
      if (text.includes("verification-contract extractor")) return { content: '{"deliverables":[],"statedCheck":null,"properties":[],"sizeLimits":[]}' };
      if (text.includes("ADVERSARIAL VERIFIER") || request.agent.id === "harness-skeptic") return { content: "VERDICT: CORRECT" };
      return { content: "done" };
    }
    this.step += 1;
    if (this.step === 1) return { content: "", toolCalls: [{ id: "read-1", name: "terminal.read_file", arguments: { path: "notes.txt" } }] };
    if (this.step === 2 && this.write) {
      return { content: "", toolCalls: [{ id: "write-1", name: "terminal.write_file", arguments: { path: "summary.txt", content: "summary\n" } }] };
    }
    return { content: "Summarised the notes." };
  }
}

async function codeWorker(input: { readonly decision: DirectoryTrustDecision | undefined; readonly write: boolean; readonly json: boolean; readonly args?: readonly string[] }) {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-cw-refusals-ws-"));
  cleanup.push(() => rmSync(workspace, { recursive: true, force: true }));
  if (input.decision !== undefined) recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: input.decision, sessionId: "ceremony", env: process.env });
  const sandbox = new RecordingSandbox();
  const stdout: string[] = [];
  const exitCode = await codeWorkerCommand([
    "chat", "--task", "Summarise the notes.", "--sandbox-root", workspace, ...(input.args ?? ["--minimal"]), ...(input.json ? ["--json"] : [])
  ], {
    provider: new SummaryProvider(input.write),
    cwd: workspace,
    env: process.env,
    sandboxFactory: () => sandbox,
    sandboxKind: "local",
    stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
  });
  return { exitCode, out: stdout.join(""), sandbox };
}

const REFUSED_LINE =
  "Refused, and did not run: terminal.write_file. Nobody can answer omega code-worker, so the run went on without them; each refusal's reason is in its tool result.";

describe("omega code-worker chat: a run that goes on past a refusal names it, and never says a plain succeeded", () => {
  it.each([["the default run (--minimal)", ["--minimal"]], ["--alpha-parity", ["--alpha-parity"]]] as const)(
    "%s, REDUCED directory, --json: status completed_with_refusals, and refused lists the write with its call id and reason",
    async (_label, args) => {
      const run = await codeWorker({ decision: "reduced", write: true, json: true, args });
      expect(run.exitCode).toBe(0);
      const response = JSON.parse(run.out) as Record<string, unknown>;
      expect(response.status).toBe("completed_with_refusals");
      expect(response.refused).toEqual([
        { tool: "terminal.write_file", callId: "write-1", reason: expect.stringContaining("this directory is running REDUCED (directory trust)") }
      ]);
      expect(run.sandbox.writes).toEqual([]);
    },
    120_000
  );

  it("text output names the refused call", async () => {
    const run = await codeWorker({ decision: "reduced", write: true, json: false });
    expect(run.exitCode).toBe(0);
    expect(run.out.split("\n")).toContain(REFUSED_LINE);
  }, 120_000);

  // Expected change (undecided directories are reduced): this case ran with no decision to reach the runtime's own
  // no-handler refusal; an undecided directory takes the reduced path, so a trusted directory is the one that does.
  it("in any directory: nobody can answer omega code-worker anywhere, so a trusted directory's refusal is listed too", async () => {
    const run = await codeWorker({ decision: "trusted", write: true, json: true });
    const response = JSON.parse(run.out) as Record<string, unknown>;
    expect(response.status).toBe("completed_with_refusals");
    expect(response.refused).toEqual([{ tool: "terminal.write_file", callId: "write-1", reason: "Tool approval is required, but no approval handler is configured." }]);
  }, 120_000);

  it("control: a run with no refusal says succeeded and lists nothing, and its text has no refused line", async () => {
    const run = await codeWorker({ decision: "reduced", write: false, json: true });
    const response = JSON.parse(run.out) as Record<string, unknown>;
    expect(response.status).toBe("succeeded");
    expect(response).not.toHaveProperty("refused");
    const text = await codeWorker({ decision: "reduced", write: false, json: false });
    expect(text.out).not.toContain("Refused, and did not run");
  }, 120_000);
});
