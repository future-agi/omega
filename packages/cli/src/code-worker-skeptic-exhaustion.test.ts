import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LocalSandbox, type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { codeWorkerChatTextResponse } from "./code-worker-chat-run-receipt.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";

// Audit L06-M3 (extends L06-F05, decision D4): `omega code-worker` turns its model skeptic on by default and set no
// `exhaustion`, so once the repairs ran out a refuted answer was thrown away and the run became a failed-run
// receipt (code reading; no non-live test existed). The code worker now delivers it with its `refuted` receipt and
// prints the caveat; `--no-adversarial-verify` turns the skeptic off.

const root = mkdtempSync(path.join(tmpdir(), "omega-cw-skeptic-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Answers the task, and refutes every answer when asked as the skeptic. */
class AnswerAndRefute implements ModelProvider {
  readonly id = "cw-skeptic-fixture";
  readonly supports = ["text"] as const;
  skepticCalls = 0;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
    if (text.includes("VERDICT:")) {
      this.skepticCalls += 1;
      return { content: "VERDICT: WRONG\nFLAW: the answer omits the units" };
    }
    return { content: "The answer is 42." };
  }
}

const agent = (model: string): AgentSpec => ({ id: "cw", name: "Code worker", instructions: "Answer.", model, tools: [] });

describe("omega code-worker delivers a refuted answer with its receipt (L06-M3)", () => {
  it("returns the answer, a refuted receipt and the caveat once the repairs run out", async () => {
    const provider = new AnswerAndRefute();
    const result = await runCodeWorkerChatRuntime({
      args: ["--adversarial-verify-retries", "1"],
      task: "What is 6*7, with units?",
      sandboxRoot: root,
      provider,
      agent: agent(provider.id),
      env: {},
      sandboxFactory: () => new LocalSandbox(root)
    });
    // Initial check, one regular repair, and two continuations on refutation.
    expect(provider.skepticCalls).toBe(4);
    expect(result.output.content).toBe("The answer is 42.");
    expect(result.output.metadata?.adversarialVerification).toMatchObject({ status: "refuted", retries: 1 });
    const text = codeWorkerChatTextResponse({ artifact: {}, output: result.output, sandboxRoot: root });
    expect(text).toContain("Verification: refuted. An independent check could not confirm this: the answer omits the units");
  }, 60_000);

  it("runs no skeptic with --no-adversarial-verify (control)", async () => {
    const provider = new AnswerAndRefute();
    const result = await runCodeWorkerChatRuntime({
      args: ["--no-adversarial-verify"],
      task: "What is 6*7, with units?",
      sandboxRoot: root,
      provider,
      agent: agent(provider.id),
      env: {},
      sandboxFactory: () => new LocalSandbox(root)
    });
    expect(provider.skepticCalls).toBe(0);
    expect(result.output.content).toBe("The answer is 42.");
  }, 60_000);

  // By default each `omega code-worker repl` or `continue` turn is a saved interactive session (`codeWorkerContinue` adds
  // --save-interactive-session when no save flag is given), and a saved session builds no skeptic. A turn that runs it
  // prints the caveat: code-worker-repl-refuted-caveat.test.ts.
  it("runs no skeptic and prints no caveat in a saved interactive session, as each repl and continue turn is by default", async () => {
    const provider = new AnswerAndRefute();
    const result = await runCodeWorkerChatRuntime({
      args: ["--save-interactive-session"],
      task: "What is 6*7, with units?",
      sandboxRoot: root,
      provider,
      agent: agent(provider.id),
      env: {},
      sandboxFactory: () => new LocalSandbox(root)
    });
    expect(provider.skepticCalls).toBe(0);
    expect(result.output.content).toBe("The answer is 42.");
    expect(result.output.metadata?.adversarialVerification).toBeUndefined();
    expect(codeWorkerChatTextResponse({ artifact: {}, output: result.output, sandboxRoot: root })).not.toContain("Verification:");
  }, 60_000);
});
