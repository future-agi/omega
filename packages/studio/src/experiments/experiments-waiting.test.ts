// Tests that wait for a person beside tests that do not, over the real HTTP routes: a workflow (no model) that asks only when its
// input says so. A waiting row gives its place back, Stop reaches every waiting run, and a closing Studio leaves them waiting.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  approvalStep,
  createOmega,
  decisionStep,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  workflowEdge,
} from "@omega/core";
import { StudioClient, type StudioExperiment } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const definition = defineWorkflow({
  id: "asks-sometimes",
  name: "Asks sometimes",
  steps: [
    inputStep("input"),
    approvalStep("review", { approvalId: "release", reason: "Check it." }),
    decisionStep("plain", { label: "Nothing to ask" }),
    outputStep("final"),
  ],
  edges: [
    workflowEdge("input", "review", {
      kind: "branch",
      condition: { path: "output.ask", equals: true },
    }),
    workflowEdge("input", "plain", {
      kind: "branch",
      condition: { path: "output.ask", equals: false },
    }),
    workflowEdge("review", "final"),
    workflowEdge("plain", "final"),
  ],
});
const ENTRY = definition.workflow.id;

async function serve(asks: readonly boolean[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-exp-waiting-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const project: StudioProject = {
    name: "waiting-tests",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: ENTRY,
        kind: "workflow",
        label: "Asks sometimes",
        source: { module: "./flow.ts", export: "workflow" },
        body: {
          workflow: definition.workflow,
          agents: [],
          tools: [],
          fixture: {
            workflow: definition.workflow,
            app: createOmega({ trace: new InMemoryTraceSink() }),
            definition,
          },
        },
      },
    ],
  };
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await server.close();
    }
  };
  cleanups.push(() => store.close(), close);
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  for (const [index, ask] of asks.entries())
    await api.addDatasetRow("mixed", { input: { ask, index } });
  return { api, store, dir, close };
}

async function until(
  api: StudioClient,
  id: string,
  ready: (experiment: StudioExperiment) => boolean,
): Promise<StudioExperiment> {
  let last: StudioExperiment | undefined;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
    last = await api.experiment(id);
    if (ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`never reached: ${JSON.stringify(last?.results.map((item) => item.status))}`);
}
const statuses = (experiment: StudioExperiment) => experiment.results.map((item) => item.status);
const start = (api: StudioClient, more: object = {}) =>
  api.startExperiment({ dataset: "mixed", entry: ENTRY, preset: null, ...more });

describe("tests that wait for a person beside tests that do not", () => {
  it.each([1, 2])(
    "the tests behind a waiting one run with %i at once, and each waiting one is scored after its answer",
    async (concurrency) => {
      const { api } = await serve([true, false, true, false, true, false]);
      const { id } = await start(api, { concurrency });
      const open = await until(api, id, (experiment) => experiment.done === 3);
      await until(
        api,
        id,
        (experiment) =>
          statuses(experiment).join() === "waiting,scored,waiting,scored,waiting,scored",
      );
      expect(open).toMatchObject({ status: "running", scored: 3, endedAt: null });
      // Answered in another order than they stopped in; the test run ends with the last one.
      for (const index of [2, 0, 1].map((at) => at * 2)) {
        const runId = (await api.experiment(id)).results[index]!.runId!;
        const parked = await api.getRun(runId);
        expect(parked.status).toBe("waiting");
        expect((await api.experiment(id)).status).toBe("running");
        await api.resume(runId, {
          checkpointId: parked.checkpoints.at(-1)!.id,
          approval: { nodeId: "review", approved: true },
        });
        const after = await until(api, id, (item) => item.results[index]!.status !== "waiting");
        expect(after.results[index]).toMatchObject({ status: "scored", runId, passed: true });
      }
      const ended = await until(api, id, (experiment) => experiment.status !== "running");
      expect(ended).toMatchObject({ status: "completed", total: 6, done: 6, scored: 6, passed: 6 });
    },
    60_000,
  );

  it("Stop ends every waiting run, not only as many as run at once", async () => {
    const { api } = await serve([true, true, true, true]);
    const { id } = await start(api);
    const open = await until(api, id, (experiment) =>
      statuses(experiment).every((status) => status === "waiting"),
    );
    const stopped = await api.cancelExperiment(id);
    expect(stopped).toMatchObject({ status: "cancelled", scored: 0 });
    for (const { runId } of open.results)
      expect((await api.getRun(runId!)).status).toBe("cancelled");
  }, 60_000);

  it("a Studio that closes meanwhile leaves the runs waiting, and the test run reads interrupted", async () => {
    const { api, store, dir, close } = await serve([true, false, true]);
    const { id } = await start(api);
    const open = await until(
      api,
      id,
      (experiment) => statuses(experiment).join() === "waiting,scored,waiting",
    );
    await close();
    const file = path.join(dir, "studio.sqlite.sidecars", "experiments", `${id}.json`);
    const read = async () => JSON.parse(await readFile(file, "utf8")) as StudioExperiment;
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; ) {
      if ((await read()).status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const ended = await read();
    expect(ended).toMatchObject({ status: "interrupted", scored: 1 });
    expect(statuses(ended)).toEqual(["failed", "scored", "failed"]);
    expect(ended.results[2]!.error).toContain("the run can still be answered");
    for (const index of [0, 2])
      expect((await store.runs.get(open.results[index]!.runId!))!.status).toBe("waiting");
  }, 60_000);
});
