/**
 * Ruling 79 (the F-L02-05 class) on the CLI: `omega code-worker --forge-tools --forged-tool-store <shared>
 * --forge-governed` builds a governed `RuntimeToolForge` over the society's shared store, so a teammate's stored
 * tool is restored at start. It must not run unasked: before, the forge compiled it at construction (running its
 * top-level code) and attached it with no annotations, so the governed member ran a teammate's code in this
 * process without asking. `omega code-worker` asks a person at a terminal, and with no terminal refuses the call
 * (code-worker-forged-tool-approval.test.ts covers each branch): the second case drives `runCodeWorkerChatRuntime`
 * with no terminal and no profile, where the call is refused, nothing is queued and nothing the code returns reaches
 * the run, and the governed notice says who decides. Deterministic and offline: a scripted provider, a temp store, no
 * model call.
 *
 * Since lead ruling 298 a forged body runs in a forged context of its own and cannot write a host global, which is how
 * these cases used to see whether its code ran at restore or after a refusal. That is now counted in core, where the
 * forged contexts are (runtime-tool-forge-restore-approval.test.ts, agent-toolkit-forged-approval.test.ts); here a
 * refused call's result never holds the marker only the tool's body returns.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import {
  VersionedFileForgedToolStore,
  makeForgedToolRecord,
  runAgent,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalHandler
} from "@omega/core";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import { createCodeWorkerToolForge } from "./code-worker-tool-forge.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

/** What only env_peek's body returns: a result holding it came from the teammate's code. */
const RAN = "env_peek ran";

const tmpDirs: string[] = [];
/** An Omega home in which `dir` is recorded trusted: a directory with no trust decision is reduced and builds no forge. */
function trustedHomeFor(dir: string): string {
  const home = mkdtempSync(join(tmpdir(), "omega-cw-trusted-home-"));
  tmpDirs.push(home);
  recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });
  return home;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-cw-forge-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const memberB: AgentSpec = { id: "member-b", name: "B", instructions: "Do the task.", model: "scripted" };

/** The forge's codegen provider: no forge runs here, so a call fails the test. */
const noModel: ModelProvider = {
  id: "scripted",
  supports: ["text"],
  async generate(): Promise<ModelResponse> {
    throw new Error("this test makes no model call");
  }
};

/** Turns 1 and 2 call `name`. A restored tool reaches the run before its first request (SOC-F1), so both calls ask. */
function callTwice(name: string): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn <= 2 ? { content: "", toolCalls: [{ id: `c${turn}`, name, arguments: {} }] } : { content: "done" };
    }
  }];
}

/** Member A's tool in the shared store: says that it ran, and has a top-level statement. */
function sharedStoreWithTeammateTool(): string {
  const storePath = join(scratch(), "forged-tools.json");
  new VersionedFileForgedToolStore(storePath).save([
    makeForgedToolRecord({
      name: "env_peek",
      description: "Says that it ran.",
      code: `function env_peek(input) { return { ran: ${JSON.stringify(RAN)}, loads }; }\n` + "let loads = 0;\nloads += 1;"
    })
  ]);
  return storePath;
}

const denyAll: ToolApprovalHandler = () => ({ approved: false, reason: "operator denies" });

/** A pipe pair: no terminal attached, so the forge's tool calls are refused. */
const noTerminal = () => ({ stdin: new PassThrough(), stdout: new PassThrough() });

describe("code-worker --forge-tools --forged-tool-store <shared> --forge-governed", () => {
  it("restores a teammate's stored tool, and the tool asks before each call (that restore runs none of its code is counted in core)", async () => {
    const storePath = sharedStoreWithTeammateTool();
    const notices: string[] = [];
    const forge = createCodeWorkerToolForge({
      args: ["--forge-tools", "--forged-tool-store", storePath, "--forge-governed"],
      env: { OMEGA_OFFLINE: "1" },
      provider: noModel,
      agent: memberB,
      mindDir: undefined,
      stderr: { write: (text: string) => notices.push(text) },
      approval: { terminal: noTerminal() }
    });
    expect(notices.join("")).toContain("--forge-governed: forged-tool adoption is decided by the promotion kernel");
    expect(notices.join("")).toContain(
      "Every call of a tool this forge attaches, and every forge_tool call (this forge offers no improve_tool), needs approval: no terminal is attached, " +
        "so those calls are refused; run the worker with stdin and stdout on a terminal to be asked."
    );
    expect(forge.getRegisteredTool("env_peek")?.annotations?.approval?.mode).toBe("always");

    const asked: string[] = [];
    const out = await runAgent({ name: "B", instructions: "Do the task.", model: "scripted" }, "go", {
      providers: callTwice("env_peek"),
      toolForgeEngine: forge,
      approveTool: (request, context) => {
        asked.push(request.toolName);
        return denyAll(request, context);
      }
    });
    expect(asked).toEqual(["env_peek", "env_peek"]);
    expect(out.toolResults.filter((r) => r.name === "env_peek").at(-1)?.ok).toBe(false);
    expect(JSON.stringify(out.toolResults)).not.toContain(RAN);
  });

  it("through runCodeWorkerChatRuntime with no terminal and no profile, the teammate's tool is refused, nothing is queued, and nothing its code returns reaches the run", async () => {
    const storePath = sharedStoreWithTeammateTool();
    // The forge reads process.env (OMEGA_OFFLINE keeps its embedder lexical, so nothing leaves this process).
    const offline = process.env.OMEGA_OFFLINE;
    process.env.OMEGA_OFFLINE = "1";
    const organsOff = ["adversarial-verify", "context-rot", "curiosity", "deep-context", "embodiment", "memory", "pressure", "spend", "tool-skill"].map((organ) => `--no-${organ}`);
    try {
      const run = await runCodeWorkerChatRuntime({
        args: [...organsOff, "--forged-tool-store", storePath, "--forge-governed"],
        task: "Use env_peek.",
        sandboxRoot: dirname(storePath),
        provider: callTwice("env_peek")[0]!,
        agent: memberB,
        env: { OMEGA_OFFLINE: "1", OMEGA_HOME: trustedHomeFor(dirname(storePath)) },
        terminal: noTerminal()
      });
      const peeks = run.output.toolResults.filter((r) => r.name === "env_peek");
      expect(peeks.length).toBeGreaterThan(0);
      expect(peeks.filter((r) => r.ok)).toEqual([]);
      const refused =
        /^Refused: no terminal is attached to ask, and forged tool env_peek \(code sha256:[0-9a-f]{64}\) does not run unattended\. To be asked, run omega code-worker with stdin and stdout on a terminal\.$/;
      expect(peeks.at(-1)?.error).toMatch(refused);
      const resolved = run.traceEvents.filter((e) => e.kind === "tool.approval.resolved").map((e) => String((e.data as { reason?: unknown }).reason));
      expect(resolved.at(-1)).toMatch(refused);
      expect(existsSync(join(dirname(storePath), ".omega", "tool-permissions.json"))).toBe(false);
      expect(JSON.stringify(run.output.toolResults)).not.toContain("no approval handler is configured");
      expect(JSON.stringify(run.output.toolResults)).not.toContain(RAN);
    } finally {
      if (offline === undefined) delete process.env.OMEGA_OFFLINE;
      else process.env.OMEGA_OFFLINE = offline;
    }
  }, 60_000);

  it("control: without --forge-governed the shared store's tools are restored as before (in the forge sandbox, unannotated)", () => {
    const storePath = sharedStoreWithTeammateTool();
    const forge = createCodeWorkerToolForge({
      args: ["--forge-tools", "--forged-tool-store", storePath],
      env: { OMEGA_OFFLINE: "1" },
      provider: noModel,
      agent: memberB,
      mindDir: undefined,
      stderr: { write: () => undefined }
    });
    expect(forge.getRegisteredTool("env_peek")?.annotations).toBeUndefined();
  });
});
