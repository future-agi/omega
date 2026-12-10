// An experiment row's run on a run store URL: the row links its run (entry id, no thread) in Postgres,
// where the run itself is, and not in the local SQLite file. Two cases: a row run that starts at once, over serve's
// real HTTP routes, and a row run that waits queued under a run limit of 1, over Studio's server on a Postgres-backed
// dev store. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverStudioProject, loadStudioProject, openStudioRunStoreUrl, startStudioServer, StudioDevStore } from "@omega/studio";
import { StudioClient, type StudioExperiment } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-row-run-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

const storePath = () => path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);

async function serve(): Promise<StudioClient> {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: storePath(), runStoreUrl: url! } as AgentServerOptions);
  cleanups.push(() => handle.close());
  return new StudioClient({ baseUrl: handle.url, token });
}

/** Studio's server on a dev store whose run path is on Postgres (as serve wires it), under a run limit. */
async function serveLimited(maxConcurrentRuns: number): Promise<{ api: StudioClient; store: StudioDevStore }> {
  const token = mintServeToken();
  const external = await openStudioRunStoreUrl(url!);
  const store = await StudioDevStore.open({
    location: storePath(), runs: external.runs,
    runStore: {
      index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
      writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, close: () => external.close()
    }
  });
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const server = await startStudioServer({ project, devStore: store, token, maxConcurrentRuns });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token }), store };
}

async function finished(api: StudioClient, id: string): Promise<StudioExperiment> {
  let experiment = await api.experiment(id);
  for (const deadline = Date.now() + 30_000; experiment.status === "running" && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    experiment = await api.experiment(id);
  }
  return experiment;
}

async function linkInPostgres(runId: string) {
  const opened = await openStudioRunStoreUrl(url!);
  try { return await opened.store.threads.linkOf(runId); } finally { await opened.close(); }
}

describe.skipIf(url === undefined || url === "")("experiment row runs on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a row run started at once on a URL is linked to its entry in Postgres", async () => {
    const a = await serve();
    await a.addDatasetRow("pg-rows", { input: { name: "Ada" } } as never);
    const started = await a.startExperiment({ dataset: "pg-rows", entry: "greet", preset: null } as never);
    const experiment = await finished(a, started.id);
    expect(experiment).toMatchObject({ status: "completed", total: 1, done: 1 });
    const runId = experiment.results[0]!.runId!;
    expect(await linkInPostgres(runId)).toMatchObject({ runId, threadId: null, entryId: "greet" });
    expect(await a.getRun(runId)).toMatchObject({ status: "succeeded", entryId: "greet", threadId: null });
  }, 60_000);

  it("a row run queued under a run limit on a URL is linked to its entry in Postgres", async () => {
    const { api, store } = await serveLimited(1);
    await api.addDatasetRow("pg-queued", { input: { name: "Ada" } } as never);
    const plain = await api.run({ entry: "wait", input: { ms: 1500 } }, { background: true });
    expect(plain.status).toBe("running");
    const started = await api.startExperiment({ dataset: "pg-queued", entry: "greet", preset: null } as never);
    let queued = false;
    let experiment: StudioExperiment = started;
    for (const deadline = Date.now() + 30_000; experiment.status === "running" && Date.now() < deadline;) {
      experiment = await api.experiment(started.id);
      const runId = experiment.results[0]?.runId ?? null;
      if (runId !== null && (await store.runStore.index.get(runId))?.status === "queued") queued = true;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(experiment).toMatchObject({ status: "completed", total: 1, done: 1 });
    expect(queued).toBe(true);
    const runId = experiment.results[0]!.runId!;
    expect(await linkInPostgres(runId)).toMatchObject({ runId, threadId: null, entryId: "greet" });
  }, 60_000);
});
