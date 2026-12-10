// Local datasets over the real HTTP routes, in one process, on the Studio fixture project's `router`: the
// real runner (through the module's own app.runWorkflow), Studio's SQLite dev store, the dataset files
// beside it, and the browser-safe client. The only fake is the model: `route` uses a function model
// (scripted, deterministic) that answers {"route":"fast"} after 1.5 s.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioDatasetFile } from "./store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_datasets_test_token_0000000000000000";
/** The manifest env value the fixture gives `nested` (omega.studio.json). */
const FIXTURE_SECRET = "studio-fixture-value-for-execution-only";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(memory = false): Promise<{ api: StudioClient; store: StudioDevStore; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-datasets-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: memory ? ":memory:" : path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: TOKEN }), store, dir };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

describe("Local datasets on router (scripted, deterministic function model)", () => {
  it("Keep as a test on the route step: the row is the turn (the input it was started with and its answer), kept from that step, in the .jsonl file beside the store", async () => {
    const { api, store } = await serve();
    const run = await api.run({ entry: "router", input: { question: "Which lane?" } });
    expect(run.status).toBe("succeeded");
    const step = run.steps.find((item) => item.nodeId === "route")!;
    const added = await api.addDatasetRow("routes", { step: { runId: run.id, nodeId: "route", superstep: step.superstep } });
    expect(added.rows).toBe(1);
    // Verdict S1-r9 #2: a test runs the whole agent, so the row holds what the turn was given, never the step's own
    // input (the route agent's prompt), and the turn's answer as the reference.
    expect(added.row.input).toEqual({ question: "Which lane?" });
    expect(added.row.output).toEqual(run.output);
    expect(added.row.source).toEqual({ runId: run.id, nodeId: "route", superstep: step.superstep, entryId: "router" });
    // The same input as core's stored record holds it.
    const record = await store.runs.get(run.id);
    expect(added.row.input).toEqual(record!.input.input);
    // One line in .omega/studio-style datasets/routes.jsonl beside the store, equal to the row.
    const file = studioDatasetFile(store, "routes")!;
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ ...added.row }]);
    const fetched = await api.dataset("routes");
    expect(fetched).toEqual({
      protocol: "studio-datasets/1",
      name: "routes",
      location: expect.stringMatching(/^datasets\/scopes\/[^/]+\/routes\.jsonl$/),
      rows: [added.row]
    });
    expect(fetched.location).not.toMatch(/^\//);
    const listed = await api.datasets();
    expect(listed.location).not.toMatch(/^\//);
    expect(listed.datasets).toEqual([{ name: "routes", rows: 1, updatedAt: expect.any(String), entries: ["router"] }]);
    // Without a superstep, the node's newest step: the same turn, kept from its last step, whose own input (the route
    // agent's record) is not what the test gives the agent.
    const final = run.steps.find((item) => item.nodeId === "final")!;
    const newest = await api.addDatasetRow("routes", { step: { runId: run.id, nodeId: "final" } });
    expect(newest.row.input).toEqual({ question: "Which lane?" });
    expect(final.input).not.toEqual({ question: "Which lane?" });
    expect(newest.row.source).toMatchObject({ nodeId: "final", superstep: run.steps.find((item) => item.nodeId === "final")!.superstep });
  });

  it("a test kept from a step runs: the experiment gives the agent the turn's input, and the run passes as the original did", async () => {
    const { api } = await serve();
    const run = await api.run({ entry: "router", input: { question: "Which lane?" } });
    await api.addDatasetRow("kept", { step: { runId: run.id, nodeId: "route" } });
    const started = await api.startExperiment({ dataset: "kept", entry: "router", evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] });
    let experiment = await api.experiment(started.id);
    for (let tries = 0; experiment.status === "running" && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      experiment = await api.experiment(started.id);
    }
    expect(experiment.status).toBe("completed");
    expect(experiment.results[0]).toMatchObject({ status: "scored", runStatus: "succeeded", passed: true });
    const rerun = await api.getRun(experiment.results[0]!.runId!);
    const said = (value: unknown) => (value as { content: string }).content;
    expect(said(rerun.output)).toBe(said(run.output));
  });

  it("rows by hand, removal, deletion, and every refusal names what is wrong", async () => {
    const { api, store } = await serve();
    const first = await api.addDatasetRow("hand", { input: { question: "a" }, output: "x" });
    const second = await api.addDatasetRow("hand", { input: { question: "b" } });
    expect(second.row).toMatchObject({ input: { question: "b" }, output: null, source: null });
    expect((await api.deleteDatasetRow("hand", first.row.id)).rows).toBe(1);
    expect((await api.dataset("hand")).rows.map((row) => row.id)).toEqual([second.row.id]);
    expect((await refusal(api.deleteDatasetRow("hand", "no-such-row"))).status).toBe(404);
    expect((await refusal(api.dataset("no-such"))).code).toBe("dataset_not_found");
    expect((await refusal(api.dataset("../etc"))).status).toBe(400);
    expect((await refusal(api.addDatasetRow("bad.name", { input: 1 }))).status).toBe(400);
    const missing = await refusal(api.addDatasetRow("hand", { step: { runId: "no-such-run", nodeId: "route" } }));
    expect(missing.status).toBe(404);
    const run = await api.run({ entry: "router", input: { question: "c" } });
    const noStep = await refusal(api.addDatasetRow("hand", { step: { runId: run.id, nodeId: "slow" } }));
    expect(noStep).toMatchObject({ status: 422, code: "invalid_dataset", details: { path: "$.step" } });
    // A hand edit that breaks a line is a 409 naming the line, never skipped; the list still answers.
    const file = studioDatasetFile(store, "hand")!;
    writeFileSync(file, `${readFileSync(file, "utf8")}{"input": 1, "extra": true}\n`);
    const broken = await refusal(api.dataset("hand"));
    expect(broken).toMatchObject({ status: 409, code: "invalid_dataset", details: { dataset: "hand", line: 2 } });
    expect((await api.datasets()).datasets).toEqual([{ name: "hand", rows: 2, updatedAt: expect.any(String), entries: [] }]);
    // A hand-written line without an id or time is read as line-<n>.
    writeFileSync(file, '{"input": {"question": "d"}, "output": "y"}\n');
    expect((await api.dataset("hand")).rows).toEqual([{ id: "line-1", input: { question: "d" }, output: "y", source: null, createdAt: null }]);
    expect(await api.deleteDataset("hand")).toEqual({ protocol: "studio-datasets/1", dataset: "hand", rows: 1 });
    expect(existsSync(file)).toBe(false);
    expect((await refusal(api.deleteDataset("hand"))).status).toBe(404);
  });

  it("a step that echoes a manifest env value is written redacted: the file holds the row as the API shows it, never the value", async () => {
    // `nested` (no model): its echo_env tool returns STUDIO_FIXTURE_VAR, whose manifest value is the secret.
    const { api, store } = await serve();
    const run = await api.run({ entry: "nested", input: { question: "leak?" } });
    expect(run.status).toBe("succeeded");
    for (const nodeId of ["research", "final"]) await api.addDatasetRow("leak", { step: { runId: run.id, nodeId } });
    // A row written by hand that holds the value (as a key and inside text) is written redacted too.
    await api.addDatasetRow("leak", { input: { [FIXTURE_SECRET]: `say "${FIXTURE_SECRET}"` }, output: [FIXTURE_SECRET] });
    const file = studioDatasetFile(store, "leak")!;
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(FIXTURE_SECRET);
    // One in each kept row (the turn's answer holds the tool's value once; both rows keep that turn), three in the hand row.
    expect(text.split("[redacted]").length - 1).toBe(5);
    const fileRows = text.trim().split("\n").map((line) => JSON.parse(line));
    const shown = (await api.dataset("leak")).rows;
    expect(fileRows.map(({ id, input, output }) => ({ id, input, output }))).toEqual(shown.map(({ id, input, output }) => ({ id, input, output })));
    expect(fileRows[2]).toMatchObject({ input: { "[redacted]": 'say "[redacted]"' }, output: ["[redacted]"] });
    // Both kept rows are the turn: its input, and its real answer with only the value replaced.
    expect(fileRows.slice(0, 2).map((row) => row.input)).toEqual([{ question: "leak?" }, { question: "leak?" }]);
    expect(JSON.stringify(fileRows[0].output)).toContain("[redacted]");
    expect(fileRows[1].output).toEqual(fileRows[0].output);
  });

  it("a dev store in memory keeps its datasets in memory: nothing is written", async () => {
    const { api, dir } = await serve(true);
    await api.addDatasetRow("kept", { input: 1, output: 2 });
    expect((await api.datasets()).location).toBeNull();
    expect((await api.dataset("kept")).location).toBeNull();
    expect(existsSync(path.join(dir, "datasets"))).toBe(false);
  });
});
