// A decision whose Studio process ended right after it was taken: the claim it left on the run, and the question it held, do not
// refuse every later answer. The claim of a process that may still be there is left alone, so a run never goes on twice.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  WORKFLOW_RUN_CLAIM_METADATA_KEY,
  workflowRunClaimId,
  type AgentWorkflow,
  type JsonObject,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { listInterrupts, resolveInterrupt, StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer, StudioDevStore } from "../index.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const workflow: AgentWorkflow = {
  id: "flow",
  name: "Flow",
  entryNodeIds: ["input"],
  outputNodeId: "answer",
  nodes: [
    { id: "input", kind: "input" },
    { id: "review", kind: "approval", config: { approvalId: "review" } },
    { id: "answer", kind: "agent", config: { agentId: "agent" } },
  ],
  edges: [
    { id: "one", source: "input", target: "review" },
    { id: "two", source: "review", target: "answer" },
  ],
};
/** The id of a process that ran and is gone. */
const gonePid = () => spawnSync(process.execPath, ["-e", ""]).pid;

async function waitingRun() {
  const root = await mkdtemp(path.join(tmpdir(), "studio-gone-claim-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const model = functionModel({ id: "answers", respond: () => "completed" });
  const app = createOmega({
    agents: [{ id: "agent", name: "Agent", instructions: "Answer", model: model.id, tools: [] }],
    providers: [model],
    autoTracing: false,
  });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ fixture: { workflow, app }, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const run = await client.run({ input: "go" });
  expect(run.status).toBe("waiting");
  const ask = (await listInterrupts(client, { runId: run.id })).interrupts[0]!;
  return {
    client,
    model,
    devStore,
    run,
    ask,
    /** What a decision had written when its process ended: core's claim, and the held row. */
    async leftBehind(claim: JsonObject, heldAt?: string): Promise<void> {
      await devStore.runs.saveIf!(run.id, (record) => ({
        ...record!,
        metadata: {
          ...record!.metadata,
          [WORKFLOW_RUN_CLAIM_METADATA_KEY]: {
            claimId: "claim_left",
            claimedAt: "2026-01-01T00:00:00.000Z",
            ownerHost: hostname(),
            source: "omega-studio",
            ...claim,
          },
        },
      }));
      if (heldAt !== undefined)
        devStore.sqlite
          .prepare(
            "UPDATE studio_interrupts SET status = 'resolving', claim_id = 'receipt_left', updated_at = ? WHERE id = ?",
          )
          .run(heldAt, ask.id);
    },
  };
}

describe("a decision whose process ended before the run took it", () => {
  it("can be made again, once, though its question was held", async () => {
    const page = await waitingRun();
    await page.leftBehind({ ownerPid: gonePid() }, "2026-01-01T00:00:00.000Z");
    const decided = await resolveInterrupt(page.client, page.ask.id, {
      decision: "approve",
      reason: "Checked.",
    });
    expect(decided.interrupt).toMatchObject({
      status: "resolved",
      resolution: { decision: "approve", reason: "Checked." },
    });
    expect((await page.client.getRun(page.run.id)).status).toBe("succeeded");
    expect(page.model.calls).toBe(1);
    await expect(
      resolveInterrupt(page.client, page.ask.id, { decision: "reject" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(page.model.calls).toBe(1);
  }, 30_000);

  it("can be made again after a start that got the same process id", async () => {
    const page = await waitingRun();
    await page.leftBehind({ ownerPid: process.pid });
    expect(
      (await resolveInterrupt(page.client, page.ask.id, { decision: "approve" })).interrupt.status,
    ).toBe("resolved");
    expect(page.model.calls).toBe(1);
  }, 30_000);

  it.each<[string, () => JsonObject]>([
    ["a process that runs", () => ({ ownerPid: process.ppid })],
    ["this process", () => ({ ownerPid: process.pid, claimedAt: new Date().toISOString() })],
    ["another machine", () => ({ ownerPid: gonePid(), ownerHost: "elsewhere" })],
    ["another program", () => ({ ownerPid: gonePid(), source: "my-own-worker" })],
  ])(
    "is refused as before while the run is claimed by %s",
    async (_who, claim) => {
      const page = await waitingRun();
      await page.leftBehind(claim());
      await expect(
        resolveInterrupt(page.client, page.ask.id, { decision: "approve" }),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("already being resumed"),
      });
      expect(workflowRunClaimId(await page.devStore.runs.get(page.run.id))).toBe("claim_left");
      expect(page.model.calls).toBe(0);
    },
    30_000,
  );

  it("is refused, and not tried for ever, where nothing says who holds its question", async () => {
    const page = await waitingRun();
    await page.leftBehind({ ownerPid: gonePid() }, "2026-01-01T00:00:00.000Z");
    page.devStore.sqlite
      .prepare("UPDATE studio_interrupts SET claim_id = NULL WHERE id = ?")
      .run(page.ask.id);
    await expect(
      resolveInterrupt(page.client, page.ask.id, { decision: "approve" }),
    ).rejects.toMatchObject({ code: "idempotency_in_flight" });
  }, 30_000);

  it("is refused for a moment while another decision may still be on its way", async () => {
    const page = await waitingRun();
    await page.leftBehind({ ownerPid: gonePid() }, new Date().toISOString());
    await expect(
      resolveInterrupt(page.client, page.ask.id, { decision: "approve" }),
    ).rejects.toMatchObject({ code: "idempotency_in_flight" });
    expect(page.model.calls).toBe(0);
  }, 30_000);
});
