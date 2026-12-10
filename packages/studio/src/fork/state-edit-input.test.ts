// A fork that edits the workflow's entry input step runs with the edited input: core's planWorkflowFork and studio's fork-plan.ts withEditedInput carry it into the stored run input.
//
// Real /studio/v1 routes in process on a file-backed dev store; the docs refund workflow
// (examples/docs/orchestration/workflows/tool-interrupt-studio.ts) with its tool, no model and no provider calls.
// Edit state > Fork from here writes the `input` step's values at superstep 0 with the drawer's request shape. The
// tool step reads `{{input.order}}` (the run input), so the fork's question and its stored input must name A-2001.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowInterrupt, type AgentWorkflow } from "@omega/core";
import { StudioClient, type StudioCheckpoint, type StudioRunView, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function refundEntry(): StudioProjectEntry {
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order once a person says yes.",
    inputSchema: { order: "string", amount: "number" },
    execute: ({ order, amount }: { order: string; amount: number }) => {
      const answer = workflowInterrupt({ question: `Refund ${amount} USD for ${order}?`, order });
      return answer === "yes" ? { refunded: true, order, amount } : { refunded: false };
    }
  });
  const definition = defineWorkflow({
    id: "refund", name: "Refund with a check",
    steps: [
      inputStep(),
      toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
      outputStep("final", { inputFrom: "nodes.refund.content" })
    ]
  });
  const app = createOmega({ tools: [refundOrder], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "refund", kind: "workflow", label: "refund", source: { module: "./entries/refund.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-fork-input-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "fork-input-unit", root: dir, source: "manifest", secretValues: [], entries: [refundEntry()] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return new StudioClient({ baseUrl: server.url, token: server.token });
}

type Interrupts = { readonly interrupts: ReadonlyArray<{ readonly input?: { readonly question?: string; readonly order?: string } }> };

async function forkToA2001() {
  const client = await start();
  const thread = await client.createThread({ entryId: "refund" });
  const parent = await client.runOnThread(thread.id, { input: { order: "A-1042" } });
  const checkpoint: StudioCheckpoint | undefined = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0);
  const written = await client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/state`, {
    checkpointId: checkpoint!.id, asNode: "input", values: { order: "A-2001" }
  });
  return { client, parent, checkpoint, written };
}

const questions = async (client: StudioClient, runId: string) =>
  (await client.send<Interrupts>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).interrupts.map((item) => item.input?.question);

describe("Edit state > Fork from here on the refund workflow's input step, through the routes", () => {
  it("setup: the parent asks about A-1042 and the state write records the edited input step", async () => {
    const { client, parent, checkpoint, written } = await forkToA2001();
    expect(parent.status).toBe("waiting");
    expect(await questions(client, parent.id)).toEqual(["Refund 40 USD for A-1042?"]);
    expect(checkpoint).toBeDefined();
    expect(written.run.id).not.toBe(parent.id);
    expect(written.run.checkpoints.at(-1)?.state.nodes).toMatchObject({ input: { order: "A-2001" } });
  }, 30_000);

  it("the fork's stored run input is A-2001", async () => {
    const { client, written } = await forkToA2001();
    const stored = await client.send<StudioRunView>("GET", `/studio/v1/runs/${encodeURIComponent(written.run.id)}?include=request`);
    expect(stored.request).toBeDefined();
    expect(stored.request?.input).toEqual({ order: "A-2001" });
  }, 30_000);

  it("Continue on the fork asks about A-2001, not the parent's A-1042", async () => {
    const { client, written } = await forkToA2001();
    const continued = await client.continueRun(written.run.id);
    expect(continued.status).toBe("waiting");
    expect(await questions(client, continued.id)).toEqual(["Refund 40 USD for A-2001?"]);
  }, 30_000);
});
