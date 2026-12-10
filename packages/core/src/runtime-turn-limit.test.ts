import { describe, expect, it } from "vitest";
import { agent, createOmega, defineTool, InMemoryTraceSink, OmegaRunLimitExceededError } from "./index.js";
import type { ModelProvider, ModelRequest, ModelResponse, OmegaRuntimeOptions } from "./index.js";
import { isWorkflowRunLimitError } from "./workflow-run-limit-error.js";

// Deterministic fixture: keep asking for a distinct tool call until tools are forbidden.
// The extra option is structural so BASE collects the tests and fails assertions, not imports.
type LimitOptions = Partial<OmegaRuntimeOptions> & { readonly onTurnLimit?: "finalize" | "error" };
function fixture(options: LimitOptions = {}, reply?: (request: ModelRequest, call: number) => ModelResponse) {
  const requests: ModelRequest[] = [];
  const executed: number[] = [];
  const trace = new InMemoryTraceSink();
  const provider: ModelProvider = {
    id: "turn-limit-fixture", supports: ["text"],
    async generate(request) {
      requests.push(request);
      if (requests.length > 8) throw new Error("Fixture request ceiling exceeded");
      if (reply) return reply(request, requests.length);
      return request.toolChoice === "none" ? { content: "Final answer." } : {
        content: "",
        toolCalls: [{ id: `read-${requests.length}`, name: "read_step", arguments: { step: requests.length } }]
      };
    }
  };
  const tool = defineTool({
    name: "read_step", description: "Read the requested step.",
    inputSchema: { type: "object", properties: { step: { type: "number" } }, required: ["step"] },
    execute(input) { executed.push(Number(input.step)); return { step: Number(input.step) }; }
  });
  const app = createOmega({
    ...options, providers: [provider], tools: [tool], trace, autoTracing: false,
    agents: [agent({ id: "reader", name: "Reader", instructions: "Read steps.", model: provider.id, tools: [tool], sandbox: { mode: "none" } })],
    defaultAgent: "reader"
  });
  return { app, requests, executed, trace };
}

describe("numeric turn limit terminal reason", () => {
  it.each(["default", "finalize"] as const)("marks forced finalization at maxTurns 2 (%s)", async (policy) => {
    const { app, requests, executed } = fixture({ maxTurns: 2, ...(policy === "finalize" ? { onTurnLimit: policy } : {}) });
    const result = await app.run("Read indefinitely.");
    expect(result).toHaveProperty("stopReason", "turn_limit");
    expect(result.content).toBe("Final answer.");
    expect(executed).toEqual([1, 2]);
    expect(requests).toHaveLength(3);
    expect(requests.map((request) => request.toolChoice ?? null)).toEqual([null, null, "none"]);
  });

  it("throws OMEGA_TURN_LIMIT without a forced finalization call", async () => {
    const { app, requests, executed, trace } = fixture({ maxTurns: 2, onTurnLimit: "error" });
    const error: unknown = await app.run("Read indefinitely.").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ code: "OMEGA_TURN_LIMIT", limit: 2, attempted: 3, turn: 2 });
    expect((error as { readonly toolName?: unknown }).toolName).toBeUndefined();
    expect(String(error)).toContain("maxTurns");
    expect(isWorkflowRunLimitError(error)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.toolChoice !== "none")).toBe(true);
    expect(executed).toEqual([1, 2]);
    expect((await trace.list()).find((event) => event.kind === "run.failed")?.data).toMatchObject({
      errorClass: "OmegaRunLimitExceededError", errorCode: "OMEGA_TURN_LIMIT"
    });
  });

  it("leaves stopReason absent when the model answers under the limit", async () => {
    const { app, requests } = fixture({ maxTurns: 2, onTurnLimit: "error" }, () => ({ content: "Done early." }));
    const result = await app.run("Answer now.");
    expect(result.content).toBe("Done early.");
    expect(result).not.toHaveProperty("stopReason");
    expect(requests).toHaveLength(1);
  });

  it("does not label an ordinary answer on the last allowed turn", async () => {
    const { app, requests } = fixture({ maxTurns: 2, onTurnLimit: "error" }, (_request, call) => call === 1
      ? { content: "", toolCalls: [{ id: "first", name: "read_step", arguments: { step: 1 } }] }
      : { content: "Done on turn two." });
    const result = await app.run("Read once.");
    expect(result.content).toBe("Done on turn two.");
    expect(result).not.toHaveProperty("stopReason");
    expect(requests).toHaveLength(2);
  });

  it.each(["finalize", "error"] as const)("applies the numeric boundary to a cut tool turn (%s)", async (onTurnLimit) => {
    const { app, requests, executed } = fixture({ maxTurns: 2, onTurnLimit }, (request, call) => request.toolChoice === "none"
      ? { content: "Recovered answer." }
      : { content: "", raw: { finishReason: "length" }, toolCalls: [{ id: `cut-${call}`, name: "read_step", arguments: { step: call } }] });
    if (onTurnLimit === "error") {
      await expect(app.run("Read indefinitely.")).rejects.toMatchObject({ code: "OMEGA_TURN_LIMIT" });
      expect(requests).toHaveLength(2);
    } else {
      await expect(app.run("Read indefinitely.")).resolves.toMatchObject({ content: "Recovered answer.", stopReason: "turn_limit" });
      expect(requests).toHaveLength(3);
    }
    expect(executed).toEqual([]);
  });

  it("does not attribute a tool budget finalization to the simultaneous turn boundary", async () => {
    const { app, requests } = fixture({ maxTurns: 2, onTurnLimit: "error" });
    const result = await app.run("Read indefinitely.", { maxToolCalls: 2 });
    expect(result.content).toBe("Final answer.");
    expect(result).not.toHaveProperty("stopReason");
    expect(requests).toHaveLength(3);
    expect(requests[2]?.toolChoice).toBe("none");
  });

  it("does not attribute empty-response recovery to the turn boundary", async () => {
    const { app, requests } = fixture({ maxTurns: 1, onTurnLimit: "error" }, (_request, call) => ({ content: call === 1 ? "" : "Recovered answer." }));
    const result = await app.run("Answer now.");
    expect(result.content).toBe("Recovered answer.");
    expect(result).not.toHaveProperty("stopReason");
    expect(requests).toHaveLength(2);
    expect(requests[1]?.toolChoice).toBe("none");
  });

  it("ignores the numeric boundary when turns are unbounded", async () => {
    const { app, requests } = fixture({ maxTurns: 1, unboundedTurns: true, onTurnLimit: "error" }, (_request, call) => call < 3
      ? { content: "", toolCalls: [{ id: `read-${call}`, name: "read_step", arguments: { step: call } }] }
      : { content: "Finished without a cap." });
    const result = await app.run("Read twice.");
    expect(result.content).toBe("Finished without a cap.");
    expect(result).not.toHaveProperty("stopReason");
    expect(requests).toHaveLength(3);
    expect(requests.every((request) => request.toolChoice !== "none")).toBe(true);
  });
});
