// A wait step that needs a credential says so on its waiting state, so a host can tell it from a question
// (A2A v1.0.1 §4.1.3 TASK_STATE_AUTH_REQUIRED, §7.6 in-task authorization).
import { describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, waitStep, type JsonObject } from "./index.js";

const flow = (config?: JsonObject) => defineWorkflow({
  name: "Calendar",
  steps: [
    inputStep(),
    waitStep("login", { reason: "Sign in to the calendar", ...(config === undefined ? {} : { config }) }),
    outputStep("final", { inputFrom: "nodes.login" })
  ]
});
const waiting = async (config?: JsonObject) => {
  const run = await createOmega().runWorkflow(flow(config), "hello");
  expect(run.status).toBe("waiting");
  return run.steps.find((step) => step.nodeId === "login" && step.status === "waiting")!.waiting!;
};

describe("waitStep config.authRequired", () => {
  it("records authRequired: true on the waiting state when the step's config sets it", async () => {
    expect(await waiting({ authRequired: true })).toMatchObject({ kind: "wait", reason: "Sign in to the calendar", authRequired: true });
  });

  it("CONTROL: a plain wait, or a value other than true, records no authRequired", async () => {
    expect(await waiting()).not.toHaveProperty("authRequired");
    expect(await waiting({ authRequired: "yes" })).not.toHaveProperty("authRequired");
  });
});
