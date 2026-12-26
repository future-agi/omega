// A long run that an earlier release went on with: its record has the checkpoints that release could see, and the run index the
// others (runs/completed-checkpoints.ts). The view, and the attempt that goes on after an approval, have them all.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  InMemoryTraceSink,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  workflowLoopEdge,
  type AgentWorkflowCheckpoint,
  type WorkflowRunRecord,
} from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { completedCheckpoints } from "./completed-checkpoints.js";

const checkpoint = (at: number) => ({ id: `c${at}` }) as AgentWorkflowCheckpoint;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("the checkpoints a record leaves to the run index", () => {
  it("are those between its own, and nothing a prune removed", () => {
    const checkpoints = [1, 2, 3, 4].map((at) => checkpoint(at)),
      [first, second, , last] = checkpoints;
    expect(
      completedCheckpoints([first!, last!, checkpoint(5)], [...checkpoints, checkpoint(5)]),
    ).toEqual([...checkpoints, checkpoint(5)]);
    expect(completedCheckpoints([last!], checkpoints)).toBeUndefined();
    expect(completedCheckpoints([second!, last!], checkpoints)).toBeUndefined();
    expect(completedCheckpoints([first!, last!], checkpoints.slice(0, 3))).toBeUndefined();
    expect(completedCheckpoints([first!, last!, checkpoint(5)], checkpoints)).toBeUndefined();
    expect(completedCheckpoints(checkpoints, checkpoints)).toBeUndefined();
  });

  it("are there again in the view, and after an approval", async () => {
    let done = 0;
    const page = tool({
      name: "page",
      description: "Read a page.",
      inputSchema: { type: "object", additionalProperties: true } as const,
      execute: async () => ({ rows: "r".repeat(60_000), done: (done += 1) >= 8 }),
    });
    const definition = defineWorkflow({
      id: "crawl",
      name: "Crawl",
      steps: [
        inputStep("in"),
        toolStep("fetch", page, { input: {} }),
        approvalStep("gate", { approvalId: "release", reason: "Look first." }),
        outputStep("out"),
      ],
      edges: [
        workflowEdge("in", "fetch"),
        workflowLoopEdge("fetch", "fetch", {
          id: "again",
          until: { path: "output.content.done", equals: true },
          maxPasses: 100,
        }),
        workflowEdge("fetch", "gate", { kind: "fallback" }),
        workflowEdge("gate", "out"),
      ],
    });
    const dir = mkdtempSync(path.join(tmpdir(), "omega-earlier-release-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const server = await startStudioServer({
      devStore,
      fixture: {
        workflow: definition.workflow,
        app: createOmega({ tools: [page], trace: new InMemoryTraceSink() }) as never,
        definition: definition as never,
      },
    });
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => devStore.close(),
      () => server.close(),
    );
    const client = new StudioClient({ baseUrl: server.url, token: server.token });

    const waiting = await client.run({ input: "go" }),
      all = waiting.checkpoints.map((item) => item.id);
    expect(waiting.status).toBe("waiting");
    expect(all.length).toBeGreaterThan(8);
    const db = devStore.sqlite,
      rows = () =>
        Number(
          db
            .prepare("SELECT COUNT(*) AS n FROM studio_run_checkpoints WHERE run_id = ?")
            .get(waiting.id)?.n,
        );
    expect(rows()).toBe(all.length - 1);
    // The earlier release began with the first and the fifth checkpoint, and added the rest to its row and its record.
    const kept = <T extends { readonly id: string }>(list: readonly T[]) =>
      list.filter((item) => item.id === all[0] || all.indexOf(item.id) >= 4);
    const record = JSON.parse(
      String(
        db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(waiting.id)!
          .payload_json,
      ),
    ) as WorkflowRunRecord;
    const cut = kept(record.run.checkpoints);
    db.prepare(
      "UPDATE omega_workflow_runs SET payload_json = ?, checkpoint_count = ? WHERE id = ?",
    ).run(
      JSON.stringify({ ...record, run: { ...record.run, checkpoints: cut } }),
      cut.length,
      waiting.id,
    );
    db.prepare("UPDATE studio_runs SET checkpoints_json = ? WHERE id = ?").run(
      JSON.stringify(cut),
      waiting.id,
    );
    db.prepare("DELETE FROM studio_run_checkpoints WHERE run_id = ? AND seq >= 4").run(waiting.id);

    expect((await client.getRun(waiting.id)).checkpoints.map((item) => item.id)).toEqual(all);
    const after = await client.resume(waiting.id, {
      checkpointId: all.at(-1)!,
      approval: { nodeId: "gate", approved: true },
    });
    expect(after.status).toBe("succeeded");
    expect(after.checkpoints.map((item) => item.id).slice(0, all.length)).toEqual(all);
    expect(after.checkpoints.length).toBeGreaterThan(all.length);
    expect((await client.getRun(waiting.id)).checkpoints.map((item) => item.id)).toEqual(
      after.checkpoints.map((item) => item.id),
    );
  }, 60_000);
});
