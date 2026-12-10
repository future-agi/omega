import { describe, expect, it } from "vitest";
import { omegaAgentsCapabilities } from "./profile.js";

describe("Omega Agents approval capability wording", () => {
  it.each([
    ["default", {}],
    ["durable approvals", { durableApprovals: true }],
    ["ephemeral", { ephemeral: true }]
  ] as const)("states the exact durable-approval exception without a callback (%s)", (_name, batteries) => {
    const row = omegaAgentsCapabilities(false, batteries).find((item) => item.name === "approval callback");
    expect(row).toEqual({
      name: "approval callback",
      status: "unavailable",
      detail: "Without a callback, new write requests are denied unless durableApprovals is true for a named session: a main-agent request then suspends the session for a decision, and so does a delegated specialist's request when delegation is configured (unless delegatedApprovals is \"deny\"); a handoff target's request is still denied."
    });
  });

  it("keeps configured callbacks scoped to the exact request", () => {
    const row = omegaAgentsCapabilities(true, { durableApprovals: true }).find((item) => item.name === "approval callback");
    expect(row).toEqual({ name: "approval callback", status: "configured", detail: "Only the exact request may be approved." });
  });
});

describe("Omega Agents automatic memory capability wording", () => {
  it.each([
    [true, "Automatic memory: a new session's first turn may get up to 3 matching notes, 2,000 characters in all, as background, not instructions; often it gets none. Scope \"project\" of this workspace only. Unless memory.gate is set, every session may read and write this scope; writes also need a per-call approval. A recall searches exactly the bytes of one link-free read of the scope, so it returns only notes on disk when it reads; a write is reported stored only once it is on disk. A write whose outcome is unknown (it failed after it started, or core's tool timeout gave up on it; at the default tool timeout, at most 10 s, a write still waiting for another writer's lock times out rather than being refused) never lets the run complete, marks the session interrupted and refuses every further memory write in the run."],
    [false, "Scope \"project\" of this workspace only. A gate grant per named session decides read/write on every call; writes also need a per-call approval. A recall searches exactly the bytes of one link-free read of the scope, so it returns only notes on disk when it reads; a write is reported stored only once it is on disk. A write whose outcome is unknown (it failed after it started, or core's tool timeout gave up on it; at the default tool timeout, at most 10 s, a write still waiting for another writer's lock times out rather than being refused) never lets the run complete, marks the session interrupted and refuses every further memory write in the run."],
    [undefined, "Scope \"project\" of this workspace only. A gate grant per named session decides read/write on every call; writes also need a per-call approval. A recall searches exactly the bytes of one link-free read of the scope, so it returns only notes on disk when it reads; a write is reported stored only once it is on disk. A write whose outcome is unknown (it failed after it started, or core's tool timeout gave up on it; at the default tool timeout, at most 10 s, a write still waiting for another writer's lock times out rather than being refused) never lets the run complete, marks the session interrupted and refuses every further memory write in the run."]
  ] as const)("pins the approved long-term memory detail (autoMemory=%s)", (autoMemory, detail) => {
    const batteries = { memoryScope: "project", ...(autoMemory === undefined ? {} : { autoMemory }) };
    const row = omegaAgentsCapabilities(false, batteries).find((item) => item.name === "long-term memory");
    expect(row).toEqual({ name: "long-term memory", status: "configured", detail });
  });
});
