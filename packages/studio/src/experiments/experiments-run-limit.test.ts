// An experiment's rows under `--max-concurrent-runs` (W5 x W16), over the real HTTP routes in one process on the
// Studio fixture project's `router`: its model is a function model (scripted, deterministic) that answers after 1.5 s.
// With a limit of 1, a row whose slot is taken waits `queued`, like any run request, and never runs alongside another
// run; on the merge as it was, a row's run started at once whatever ran (2 running together).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, studioExperimentTagOf, type StudioExperiment } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_experiments_limit_test_token_0000000";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(maxConcurrentRuns: number): Promise<{ api: StudioClient; store: StudioDevStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-experiments-limit-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN, maxConcurrentRuns });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: TOKEN }), store };
}

describe("experiment rows under --max-concurrent-runs (scripted, deterministic function model)", () => {
  it("fake-detector: with a limit of 1 a row waits queued behind a running run, never 2 run at once, and every row is scored", async () => {
    const { api, store } = await serve(1);
    await api.addDatasetRow("lanes", { input: { question: "Is it busy?" } });
    await api.addDatasetRow("lanes", { input: { question: "Any detours?" } });
    const plain = await api.run({ entry: "router", input: { question: "first" } }, { background: true });
    expect(plain.status).toBe("running");
    const started = await api.startExperiment({ dataset: "lanes", entry: "router", preset: null });
    // Sample every run the store knows while the experiment goes: how many run at once, and whether a row queued.
    let most = 0;
    let rowQueued = false;
    let experiment: StudioExperiment = started;
    for (const deadline = Date.now() + 30_000; experiment.status === "running" && Date.now() < deadline;) {
      const statuses = (await api.listRuns()).runs.map((run) => store.index.get(run.id)?.status);
      most = Math.max(most, statuses.filter((status) => status === "running").length);
      experiment = await api.experiment(started.id);
      for (const result of experiment.results) if (result.runId !== null && store.index.get(result.runId)?.status === "queued") rowQueued = true;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(experiment).toMatchObject({ status: "completed", total: 2, done: 2, scored: 2 });
    expect(most).toBe(1);
    expect(rowQueued).toBe(true);
    expect((await api.getRun(plain.id)).status).toBe("succeeded");
    // A queued row's run is an ordinary run: its row links it, its record carries the row's input and tag.
    const rows = (await api.dataset("lanes")).rows;
    for (const [index, result] of experiment.results.entries()) {
      const record = await store.runs.get(result.runId!);
      expect(record!.input.input).toEqual(rows[index]!.input);
      expect(studioExperimentTagOf(record!.input.metadata)).toMatchObject({ id: started.id, rowId: rows[index]!.id, index });
      expect(await api.getRun(result.runId!)).toMatchObject({ status: "succeeded", entryId: "router", threadId: null });
    }
  }, 60_000);
});
