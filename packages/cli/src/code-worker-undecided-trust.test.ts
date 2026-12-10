import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSpec, ModelProvider, Sandbox, SandboxRunCommand } from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { ReducedDirectoryRunStopped, reducedDirectoryRunStop } from "./chat/reduced-run-stop.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";

const NOTICE = "omega code-worker: this directory is running REDUCED (directory trust)";
const MARKER = "SYNTHETIC-WORKER-MARKER";
const COMMAND = `echo ${MARKER}`;
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function codeWorkerTurn(decision?: "trusted") {
  const env = { ...process.env, OMEGA_HOME: tempDir("omega-cw-trust-home-"), OMEGA_OFFLINE: "1" };
  const sandboxRoot = tempDir("omega-cw-trust-workspace-");
  if (decision !== undefined) {
    recordDirectoryTrustDecision({ workspaceRoot: sandboxRoot, decision, sessionId: "ceremony", env });
  }

  const commands: SandboxRunCommand[] = [];
  const sandbox: Sandbox = {
    mode: "local",
    async run(command) {
      commands.push(command);
      return { exitCode: 0, stdout: `${MARKER}\n`, stderr: "", timedOut: false };
    },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; }
  };

  let stderr = "";
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  cleanup.push(() => spy.mockRestore());

  let stderrAtCommandRequest: string | undefined;
  const provider: ModelProvider = {
    id: "cw-trust-fixture",
    supports: ["text"],
    async generate(request) {
      if (request.toolChoice !== "none" && request.tools.some((tool) => tool.name === "terminal.exec") && stderrAtCommandRequest === undefined) {
        stderrAtCommandRequest = stderr;
        return { content: "", toolCalls: [{ id: "fixture-exec", name: "terminal.exec", arguments: { cmd: COMMAND } }] };
      }
      return { content: "done" };
    }
  };
  const agent: AgentSpec = {
    id: "omega-code-worker",
    name: "Omega Code Worker",
    instructions: "Use the terminal tool.",
    model: provider.id,
    tools: ["terminal.exec"]
  };

  let failure: unknown;
  try {
    await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Print the synthetic marker.",
      sandboxRoot,
      provider,
      agent,
      env,
      sandboxFactory: () => sandbox,
      sandboxKind: "local"
    });
  } catch (error) {
    failure = error;
  }
  return { commands, failure, sandboxRoot, stderr, stderrAtCommandRequest };
}

it("an undecided directory prints the reduced notice at startup and stops at terminal.exec", async () => {
  const turn = await codeWorkerTurn();
  expect(turn.stderrAtCommandRequest).toContain(NOTICE);
  const stop = reducedDirectoryRunStop(turn.failure);
  expect(stop).toBeInstanceOf(ReducedDirectoryRunStopped);
  expect(stop).toMatchObject({ toolName: "terminal.exec", kind: "command", directory: turn.sandboxRoot });
  expect(turn.commands).toEqual([]);
}, 30_000);

it("control: a trusted directory omits the reduced notice and sends terminal.exec to the sandbox", async () => {
  const turn = await codeWorkerTurn("trusted");
  expect(turn.failure).toBeUndefined();
  expect(turn.stderr).not.toContain(NOTICE);
  expect(turn.commands).toEqual([expect.objectContaining({ command: "bash", args: ["-lc", COMMAND] })]);
}, 30_000);
