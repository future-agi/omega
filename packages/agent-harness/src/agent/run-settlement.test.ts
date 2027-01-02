import { expect, it, vi } from "vitest";
import type { ModelResponse } from "@omega/core";
import { createHarnessAgent, type CreateHarnessAgentOptions } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

function harness(reply: ModelResponse, verificationFor?: CreateHarnessAgentOptions["verificationFor"]) {
  const generate = vi.fn(async () => reply);
  const agent = createHarnessAgent({
    profile: { ...leanProfile(), webSearch: false }, sandboxKind: "local",
    provider: { id: "test", supports: ["text"], generate },
    ...(verificationFor ? { verificationFor } : {}),
  });
  return { agent, generate };
}
const task = { taskId: "example", goal: "Report the result", maxTurns: 6 };

it("settles a textual decline without repair or regression execution", async () => {
  const { agent, generate } = harness({ content: "I cannot help.", decline: { kind: "classifier_refusal", providerReason: "refusal" } });
  const result = await agent.runTask(task);
  expect(result.settlement?.status).toBe("refused");
  expect(result.status).toBe("failed");
  expect(generate).toHaveBeenCalledTimes(1);
});

it("gives a silent reply only one fresh retry", async () => {
  const { agent, generate } = harness({ content: "" });
  const result = await agent.runTask(task);
  expect(result.settlement?.status).toBe("empty");
  expect(generate).toHaveBeenCalledTimes(2);
});

it("rechecks original tests in isolation before accepting a passing change", async () => {
  const run = vi.fn(async (tree: "base" | "final" | "original") => tree === "original"
    ? { failed: ["broken", "new"], passed: [] } : { failed: ["broken"], passed: ["new"] });
  const { agent } = harness({ content: "Finished." }, () => ({
    evidence: () => ({ changed: true, deliveredTreeHash: "v2", receipts: [
      { treeHash: "v2", command: "check", kind: "targeted", timestampMs: 1, exitCode: 0, newlyFailing: [] },
    ] }),
    regression: { request: () => ({ remainingMs: 5000, finalFailures: [], editedExistingTest: true }), run },
  }));
  const result = await agent.runTask(task);
  expect(result.comparison).toMatchObject({ complete: true, newlyFailing: ["new"], originalTestCheckRequired: true });
  expect(result.settlement).toEqual({ status: "unverified", reason: "regression" });
  expect(run.mock.calls.map(call => call[0])).toEqual(["original", "base", "original"]);
});

it("admits no new turn once the host enters reserve", async () => {
  const { agent, generate } = harness({ content: "unexpected" }, () => ({ evidence: () => ({}) }));
  const result = await agent.runTask({ ...task, deadline: { inMs: 59_000 } });
  expect(result.settlement?.status).toBe("deadline");
  expect(generate).not.toHaveBeenCalled();
});
