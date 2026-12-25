import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { LocalSandbox } from "./sandbox.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, Message, ModelProvider, ToolApprovalDecision } from "./types.js";

// The contract verifier checks a finished run with its own shell commands, which a person may have to approve. When
// the person runs another command than the one it asked for, its verdict must rest on the command that ran.

async function probed(decision: ToolApprovalDecision, proposed = "echo first") {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-verifier-edit-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const seen: Message[][] = [];
  const provider: ModelProvider = {
    id: "stub",
    supports: ["text"],
    async generate(request) {
      if (request.agent.id !== "omega-contract-verifier") {
        const answered = request.messages.some((message) => message.role === "tool");
        return answered
          ? { content: "Done." }
          : {
              content: "",
              toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "a.txt" } }],
            };
      }
      seen.push([...request.messages]);
      return seen.length === 1
        ? {
            content: "",
            toolCalls: [{ id: "check-1", name: "verify_shell", arguments: { command: proposed } }],
          }
        : { content: "CONTRACT_VERDICT: PASS" };
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register({
      name: "file_write",
      description: "Write a file.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: () => ({ ok: true }),
    }),
    approveTool: (request) => (request.toolName === "shell" ? decision : { approved: true }),
    maxTurns: 6,
  });
  await runtime.run(
    {
      id: "worker",
      name: "Worker",
      instructions: "Work.",
      model: "stub",
      tools: ["file_write"],
      sandbox: { mode: "local" },
    },
    { input: "Write a.txt." },
    {
      sandbox: new LocalSandbox(dir),
      contractVerifier: {
        provider,
        workspaceRoot: dir,
        allowShellProbes: true,
        maxTurns: 4,
        timeoutMs: 20_000,
      },
    },
  );
  const messages = seen[1]!;
  return {
    asked: messages.find((message) => message.toolCalls !== undefined)!.toolCalls![0]!,
    answer: JSON.parse(
      String(messages.find((message) => message.role === "tool")!.content),
    ) as JsonObject,
  };
}

describe("a verifier command a person changed before it ran", () => {
  it("is answered with the command that ran and its output", async () => {
    const { asked, answer } = await probed({
      approved: true,
      reason: "This one is enough.",
      arguments: { command: "echo second" },
    });
    expect(asked).toMatchObject({ id: "check-1", arguments: { command: "echo first" } });
    expect(answer).toMatchObject({
      approval: "edited",
      reason: "This one is enough.",
      arguments: { command: "echo second", cwd: "." },
      result: { ok: true, exitCode: 0 },
    });
    expect(String((answer["result"] as JsonObject)["stdout"]).trim()).toBe("second");
  });

  it("never sends the provider a key this process holds, typed by the person or not", async () => {
    const held = ["held", "value", "for", "the", "verifier"].join("-");
    vi.stubEnv("VERIFIER_TEST_API_KEY", held);
    onTestFinished(() => void vi.unstubAllEnvs());
    const plain = await probed({ approved: true }, `echo ${held}`);
    const { answer } = await probed({ approved: true, arguments: { command: `echo ${held}` } });
    expect(String(plain.answer["stdout"]).trim()).toBe("[redacted]");
    expect(answer).toMatchObject({ approval: "edited", arguments: { command: "echo [redacted]" } });
    expect(JSON.stringify(answer)).not.toContain(held);
  });

  it("is answered as before when it was approved as it is", async () => {
    const { answer } = await probed({ approved: true });
    expect(Object.keys(answer)).toEqual(["ok", "exitCode", "stdout", "stderr"]);
    expect(String(answer["stdout"]).trim()).toBe("first");
  });
});
