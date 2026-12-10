import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { agent, createOmega, runAgent, tool, type ModelProvider, type ModelRequest, type ModelResponse } from "./index.js";

/**
 * `completionContract` (runtime-completion-contract.ts) reaches the runtime from the app surface:
 * `app.run`, `app.runJson`, `session.run`, `runAgent({ run })` and every routed handoff hop. Before it
 * was a forwarded key, `app.run(input, { completionContract })` read the options object as the input
 * and the input as an agent id (`Unknown agent`), and any recognised option beside it dropped it.
 */
function scripted(id: string, script: readonly ModelResponse[]): ModelProvider & { readonly requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id,
    supports: ["text"],
    requests,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push({ ...request, messages: [...request.messages] });
      return script[Math.min(requests.length - 1, script.length - 1)]!;
    }
  };
}

const writeFile = tool({
  name: "write_file",
  description: "Write a text file in the workspace.",
  inputSchema: { path: "string", content: "string" },
  execute: async ({ path, content }: { path: string; content: string }, context) => {
    await context.sandbox.writeFile(path, content);
    return { written: path };
  }
});

/** Ends early, is sent back, writes `report.md`, then answers. */
function writesAfterOneContinuation(id: string): ModelProvider & { readonly requests: ModelRequest[] } {
  return scripted(id, [
    { content: "Done." },
    { content: "", toolCalls: [{ id: `${id}-w1`, name: "write_file", arguments: { path: "report.md", content: "# Report\n" } }] },
    { content: "Wrote report.md." }
  ]);
}

const CONTRACT = { requiredOutputs: ["report.md"] } as const;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-app-completion-contract-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writer(model: ModelProvider, extra: Record<string, unknown> = {}) {
  return agent({
    id: "writer",
    name: "Writer",
    instructions: "Write the files the task asks for.",
    model: model.id,
    tools: [writeFile],
    sandbox: { mode: "local", root },
    ...extra
  });
}

function expectSentBackOnce(model: { readonly requests: ModelRequest[] }, receipt: unknown): void {
  expect(model.requests).toHaveLength(3);
  expect(model.requests[1]!.messages.at(-1)).toMatchObject({ role: "user", metadata: { runtimeContinuation: "completion_contract" } });
  expect(readFileSync(join(root, "report.md"), "utf8")).toBe("# Report\n");
  expect(receipt).toMatchObject({ status: "met", continuations: 1, missingOutputs: [] });
}

describe("completionContract on the app surface", () => {
  it("app.run(input, { completionContract }) runs the default agent under the contract", async () => {
    const model = writesAfterOneContinuation("app-run");
    const app = createOmega({ providers: [model], agents: [writer(model)] });
    const output = await app.run("Write report.md.", { completionContract: CONTRACT });
    expect(output.content).toBe("Wrote report.md.");
    expectSentBackOnce(model, output.metadata?.completionContract);
  });

  it("app.run(agentId, input, { completionContract, sessionId }) keeps the contract beside other options", async () => {
    const model = writesAfterOneContinuation("app-run-agent");
    const app = createOmega({ providers: [model], agents: [writer(model)] });
    const output = await app.run("writer", "Write report.md.", { completionContract: CONTRACT, sessionId: "s1" });
    expectSentBackOnce(model, output.metadata?.completionContract);
  });

  it("session.run and runAgent({ run }) forward it", async () => {
    const sessionModel = writesAfterOneContinuation("session-run");
    const session = createOmega({ providers: [sessionModel], agents: [writer(sessionModel)] }).session({ id: "s2" });
    const sessionOutput = await session.run("Write report.md.", { completionContract: CONTRACT });
    expectSentBackOnce(sessionModel, sessionOutput.metadata?.completionContract);

    rmSync(join(root, "report.md"));
    const oneShot = writesAfterOneContinuation("run-agent");
    const output = await runAgent(writer(oneShot), "Write report.md.", {
      providers: [oneShot],
      run: { completionContract: CONTRACT }
    });
    expectSentBackOnce(oneShot, output.metadata?.completionContract);
  });

  it("app.runJson forwards it with the output contract", async () => {
    const model = scripted("run-json", [
      { content: "{\"ok\":true}" },
      { content: "", toolCalls: [{ id: "j-w1", name: "write_file", arguments: { path: "report.md", content: "# Report\n" } }] },
      { content: "{\"ok\":true}" }
    ]);
    const app = createOmega({ providers: [model], agents: [writer(model)] });
    const result = await app.runJson("Write report.md, then answer {\"ok\": true}.", {
      output: { schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } },
      completionContract: CONTRACT
    });
    expect(result.value).toEqual({ ok: true });
    expectSentBackOnce(model, result.run.metadata?.completionContract);
  });

  it("a routed handoff hop runs under the contract; the hop that hands off is not sent back", async () => {
    const first = scripted("first-hop", [{ content: "Handing off.", handoff: { toAgentId: "second", reason: "Write it." } }]);
    const second = writesAfterOneContinuation("second-hop");
    const app = createOmega({
      providers: [first, second],
      tools: [writeFile],
      agents: [
        { id: "first", name: "First", instructions: "Route.", model: first.id, handoffs: ["second"], sandbox: { mode: "local", root } },
        { id: "second", name: "Second", instructions: "Write.", model: second.id, tools: ["write_file"], sandbox: { mode: "local", root } } // F-L07-04: next to another agent, tools are named
      ],
      defaultAgent: "first"
    });
    const output = await app.run("Write report.md.", { maxHandoffs: 1, completionContract: CONTRACT });
    expect(output.metadata?.handoffChain).toEqual(["first", "second"]);
    expect(first.requests).toHaveLength(1);
    expectSentBackOnce(second, output.metadata?.completionContract);
  });
});
