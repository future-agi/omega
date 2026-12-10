import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agent, agentStep, approvalStep, createOmega, defineWorkflow, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { StudioRunView } from "@omega/studio-protocol";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const NOTE = "Use the draft reconciliation figures.";
const WITHHELD = "reviewer note withheld";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("seeds the next turn with stored node values while withholding the note from run views", async () => {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-thread-state-review", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const observed: unknown[] = [];
  const model = functionModel({ id: "read-seed", respond: ({ metadata }) => {
    const seed = metadata?.threadState as { values: { review: { response: string } } };
    observed.push(seed.values.review.response);
    return `Applied: ${seed.values.review.response}`;
  } });
  const reader = agent({ id: "reader", name: "Reader", model: model.id, instructions: "Read the prior review.", memory: false });
  const flow = defineWorkflow({ id: "seed-review", name: "Seed review",
    steps: [inputStep("input"), approvalStep("review", { approvalId: "review", reason: "Review the draft." }), agentStep("read", reader), outputStep("reviewed")],
    edges: [workflowEdge("input", "review", { condition: { path: "output.pass", equals: "review" } }),
      workflowEdge("input", "read", { condition: { path: "output.pass", equals: "read" } }),
      workflowEdge("review", "reviewed", { condition: { path: "output.approved", equals: false } })] });
  const app = createOmega({ providers: [model], autoTracing: false });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  cleanups.push(async () => { devStore.close(); });
  const server = await startStudioServer({ devStore, contentLane: "off", project: { root, source: "manifest", name: "Review", secretValues: [], entries: [
    { id: "seed-review", kind: "workflow", label: "Review", source: { module: "review.ts", export: "review" },
      body: { workflow: flow.workflow, agents: [], tools: [], fixture: { workflow: flow.workflow, definition: flow, app } } }
  ] } });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "seed-review" });
  const waiting = await client.runOnThread(thread.id, { input: { pass: "review" } });
  expect(waiting.status).toBe("waiting");
  const { interrupts: [row] } = await listInterrupts(client, { runId: waiting.id });
  const resolved = await resolveInterrupt(client, row!.id, { decision: "respond", response: NOTE });
  expect(resolved.run?.checkpoints.at(-1)?.state.nodes).toMatchObject({ review: { response: WITHHELD } });

  const next = await client.send<StudioRunView>("POST", `/studio/v1/threads/${thread.id}/runs`, { input: { pass: "read" }, fromThreadState: true });
  expect(next.status).toBe("succeeded");
  expect(observed).toEqual([NOTE]);
  for (const view of [next, await client.getRun(next.id), await client.send("GET", `/studio/v1/runs/${next.id}/trace-tree`)]) {
    expect(JSON.stringify(view)).toContain(`Applied: ${WITHHELD}`);
    expect(JSON.stringify(view)).not.toContain(NOTE);
  }
});
