import { expect, it, vi } from "vitest";
import { agent, createOmega, createHierarchicalSwarm, createLedgerOrchestrator } from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

it.each([
  ["hierarchical", false], ["hierarchical", { maxContinuations: 0 }],
  ["ledger", false], ["ledger", { maxContinuations: 0 }]
] as const)("%s forwards actionFollowThrough %j to each director and worker run", async (kind, policy) => {
  const hierarchical = kind === "hierarchical";
  const progress = { requestSatisfied: false, inLoop: false, progressMade: true, nextSpeaker: "worker", instruction: "Review." };
  const decisions = hierarchical ? [{ orders: [{ workerId: "worker", instruction: "Review." }] }, { done: true, answer: "Complete." }]
    : [{ facts: ["A fact"], plan: ["Review"] }, progress, { ...progress, requestSatisfied: true }];
  const director = scriptedModel({ id: "director", turns: [...decisions.map((d) => JSON.stringify(d)), "Complete."] });
  const worker = scriptedModel({ id: "worker", turns: ["Reviewed."] });
  const app = createOmega({ providers: [director, worker], agents: [director, worker].map(({ id }) => agent({ id, model: id, instructions: "Review." })) });
  const run = vi.spyOn(app, "run"), json = vi.spyOn(app, "runJson");
  const runner = hierarchical ? createHierarchicalSwarm({ app, director: "director", workers: ["worker"], maxLoops: 1 })
    : createLedgerOrchestrator({ app, orchestrator: "director", team: ["worker"], maxTurns: 2, maxStalls: 1 });
  await runner.run("Review.", { actionFollowThrough: policy });
  expect(run.mock.calls).toHaveLength(hierarchical ? 1 : 2);
  expect(json.mock.calls).toHaveLength(hierarchical ? 2 : 3);
  for (const args of [...run.mock.calls, ...json.mock.calls]) expect(args[2]).toMatchObject({ actionFollowThrough: policy });
});

it.each([false, { maxContinuations: 0 }] as const)("keeps session policy %j unless the call overrides it", async policy => {
  const model = scriptedModel({ id: "worker", turns: ["First.", "Second."] });
  const app = createOmega({ providers: [model], agents: [agent({ id: "worker", model: model.id, instructions: "Review." })] });
  const session = app.session({ agentId: "worker", actionFollowThrough: policy });
  const run = vi.spyOn(app, "run");
  await session.run("Review.");
  await session.run("Review.", { actionFollowThrough: { maxContinuations: 1 } });
  expect(run.mock.calls.map(args => args[2]?.actionFollowThrough)).toEqual([policy, { maxContinuations: 1 }]);
});
