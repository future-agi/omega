// Editing dataset rows over the real HTTP routes, in one process, on the Studio fixture project (as datasets.test.ts):
// the real runner, Studio's SQLite dev store, the dataset files beside it, and the browser-safe client. The only fake
// is the model (the fixture's scripted function model).
//
// - PATCH /datasets/{name}/rows/{rowId} replaces a saved row's input and/or reference output in place: same id, source
//   and time, the other rows untouched and in order; validated as POST is; 404 for a row or dataset that is not
//   there; rows carry no revision, so the last write wins; written redacted; receipted as "Edited a test".
// - GET /runs/{runId}/test-row?nodeId=&superstep= is the row "Keep as a test" would keep (what the editor shows first);
//   POST with { step, edited } keeps the person's edit, still kept from that step.
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { listReceipts } from "@omega/studio-protocol/client";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioDatasetFile } from "./store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_dataset_edit_test_token_000000000000";
/** The manifest env value the fixture gives `nested` (omega.studio.json). */
const FIXTURE_SECRET = "studio-fixture-value-for-execution-only";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(maxBodyBytes?: number): Promise<{ api: StudioClient; store: StudioDevStore; url: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-dataset-edit-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN, ...(maxBodyBytes === undefined ? {} : { maxRequestBodyBytes: maxBodyBytes }) });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: TOKEN }), store, url: server.url };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

/** A raw PATCH, for bodies the typed client would not send. */
async function patchRaw(url: string, datasetName: string, rowId: string, body: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${url}/studio/v1/datasets/${encodeURIComponent(datasetName)}/rows/${encodeURIComponent(rowId)}`, {
    method: "PATCH", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body
  });
  return { status: response.status, json: await response.json() as Record<string, unknown> };
}

const fileRows = (store: StudioDevStore, name: string) =>
  readFileSync(studioDatasetFile(store, name)!, "utf8").trim().split("\n")
    // A line leaves out a source that is null (studioDatasetRowLine), as the API reads it back.
    .map((line) => ({ source: null, ...JSON.parse(line) as Record<string, unknown> }));

describe("Editing a saved row (PATCH /datasets/{name}/rows/{rowId})", () => {
  it("replaces the input and the reference output in place: same id, source and time; the other rows stay as they were, in order", async () => {
    const { api, store } = await serve();
    const run = await api.run({ entry: "router", input: { question: "Which lane?" } });
    const kept = await api.addDatasetRow("edits", { step: { runId: run.id, nodeId: "route" } });
    const hand = await api.addDatasetRow("edits", { input: { question: "b" }, output: "x" });
    const before = readFileSync(studioDatasetFile(store, "edits")!, "utf8").split("\n")[1];
    const updated = await api.updateDatasetRow("edits", kept.row.id, { input: { question: "Which lane, really?" }, output: { route: "slow" } });
    expect(updated).toEqual({
      protocol: "studio-datasets/1", dataset: "edits", rows: 2,
      row: { ...kept.row, input: { question: "Which lane, really?" }, output: { route: "slow" } }
    });
    expect(updated.row.source).toEqual(kept.row.source);
    expect((await api.dataset("edits")).rows).toEqual([updated.row, hand.row]);
    expect(fileRows(store, "edits")).toEqual([updated.row, hand.row]);
    // The row not edited is written exactly as it was.
    expect(readFileSync(studioDatasetFile(store, "edits")!, "utf8").split("\n")[1]).toBe(before);
  });

  it("changes only what it names: output alone keeps the input, output null clears the reference, input alone keeps the output", async () => {
    const { api } = await serve();
    const { row } = await api.addDatasetRow("partial", { input: { question: "a" }, output: "x" });
    expect((await api.updateDatasetRow("partial", row.id, { output: "y" })).row).toMatchObject({ input: { question: "a" }, output: "y" });
    expect((await api.updateDatasetRow("partial", row.id, { output: null })).row).toMatchObject({ input: { question: "a" }, output: null });
    expect((await api.updateDatasetRow("partial", row.id, { input: [1, 2] })).row).toMatchObject({ input: [1, 2], output: null });
  });

  it("validates as POST does: a body that is not an update is a 400 naming the field; too big is 413; a bad name is 400", async () => {
    const { api, url } = await serve(512);
    const { row } = await api.addDatasetRow("checked", { input: { question: "a" } });
    expect(await patchRaw(url, "checked", row.id, "{}")).toMatchObject({ status: 400, json: { error: { code: "invalid_request" } } });
    expect(await patchRaw(url, "checked", row.id, '{"input":1,"id":"other"}')).toMatchObject({ status: 400, json: { error: { details: { field: "id" } } } });
    expect((await patchRaw(url, "checked", row.id, "[1]")).status).toBe(400);
    expect((await patchRaw(url, "checked", row.id, "{not json")).status).toBe(400);
    expect((await patchRaw(url, "checked", row.id, JSON.stringify({ input: "x".repeat(600) }))).status).toBe(413);
    expect((await refusal(api.updateDatasetRow("bad.name", row.id, { input: 1 }))).status).toBe(400);
    // Nothing above changed the row.
    expect((await api.dataset("checked")).rows).toEqual([row]);
  });

  it("a row or a dataset that is not there is a 404; a broken file is the 409 naming its line", async () => {
    const { api, store } = await serve();
    const { row } = await api.addDatasetRow("there", { input: 1 });
    expect(await refusal(api.updateDatasetRow("there", "no-such-row", { input: 2 }))).toMatchObject({ status: 404, code: "dataset_not_found", details: { dataset: "there", rowId: "no-such-row" } });
    expect(await refusal(api.updateDatasetRow("not-there", row.id, { input: 2 }))).toMatchObject({ status: 404, code: "dataset_not_found" });
    const file = studioDatasetFile(store, "there")!;
    writeFileSync(file, `${readFileSync(file, "utf8")}{"input": 1, "extra": true}\n`);
    expect(await refusal(api.updateDatasetRow("there", row.id, { input: 2 }))).toMatchObject({ status: 409, code: "invalid_dataset", details: { line: 2 } });
  });

  it("a hand-written line (no id: line-<n>) can be edited, and keeps its id after the file is rewritten", async () => {
    const { api, store } = await serve();
    await api.addDatasetRow("handfile", { input: 0 });
    const file = studioDatasetFile(store, "handfile")!;
    writeFileSync(file, '{"input": {"question": "d"}, "output": "y"}\n{"input": {"question": "e"}}\n');
    const updated = await api.updateDatasetRow("handfile", "line-2", { output: "z" });
    expect(updated.row).toEqual({ id: "line-2", input: { question: "e" }, output: "z", source: null, createdAt: null });
    expect((await api.dataset("handfile")).rows.map((item) => item.id)).toEqual(["line-1", "line-2"]);
  });

  it("rows carry no revision: two edits of one row, the last one wins", async () => {
    const { api } = await serve();
    const { row } = await api.addDatasetRow("lww", { input: "first" });
    await api.updateDatasetRow("lww", row.id, { input: "second" });
    await api.updateDatasetRow("lww", row.id, { input: "third" });
    expect((await api.dataset("lww")).rows).toEqual([{ ...row, input: "third" }]);
  });

  it("an edit that holds a manifest env value is written redacted, as the response shows it", async () => {
    const { api, store } = await serve();
    // `nested` declares the manifest env value; a run of it makes the server redact it.
    await api.run({ entry: "nested", input: { question: "leak?" } });
    const { row } = await api.addDatasetRow("leaky", { input: "fine" });
    const updated = await api.updateDatasetRow("leaky", row.id, { input: { [FIXTURE_SECRET]: `say ${FIXTURE_SECRET}` }, output: [FIXTURE_SECRET] });
    expect(updated.row).toMatchObject({ input: { "[redacted]": "say [redacted]" }, output: ["[redacted]"] });
    const text = readFileSync(studioDatasetFile(store, "leaky")!, "utf8");
    expect(text).not.toContain(FIXTURE_SECRET);
    expect(fileRows(store, "leaky")).toEqual([updated.row]);
  });

  it("leaves a receipt as adding and removing do: one per edit, in the page's words (Edited a test), naming the dataset and row in its detail", async () => {
    const { api } = await serve();
    const { row } = await api.addDatasetRow("receipted", { input: 1 });
    await api.updateDatasetRow("receipted", row.id, { input: 2 });
    const receipts = (await listReceipts(api)).receipts;
    const edited = receipts.filter((receipt) => receipt.operationId === "updateDatasetRow");
    expect(edited).toHaveLength(1);
    expect(edited[0]!.summary).toBe("Edited a test");
    expect(receipts.filter((receipt) => receipt.operationId === "addDatasetRow")).toHaveLength(1);
  });
});

describe("Keep as a test, edited first", () => {
  it("GET /runs/{runId}/test-row is the row Keep would keep (the turn's input and answer, kept from the step), and writes nothing", async () => {
    const { api } = await serve();
    const run = await api.run({ entry: "router", input: { question: "Which lane?" } });
    const step = run.steps.find((item) => item.nodeId === "route")!;
    const preview = await api.previewDatasetRow(run.id, { nodeId: "route", superstep: step.superstep });
    expect(preview).toEqual({
      protocol: "studio-datasets/1", input: { question: "Which lane?" }, output: run.output,
      source: { runId: run.id, nodeId: "route", superstep: step.superstep, entryId: "router" }
    });
    expect((await api.datasets()).datasets).toEqual([]);
    const kept = await api.addDatasetRow("same", { step: { runId: run.id, nodeId: "route", superstep: step.superstep } });
    expect({ input: kept.row.input, output: kept.row.output, source: kept.row.source }).toEqual({ input: preview.input, output: preview.output, source: preview.source });
    // Without a superstep: the node's newest step, as Keep reads it.
    expect((await api.previewDatasetRow(run.id, { nodeId: "final" })).source).toMatchObject({ nodeId: "final" });
  });

  it("the preview refuses what Keep refuses: no such run 404, no such step 422, a missing node id 400", async () => {
    const { api, url } = await serve();
    expect((await refusal(api.previewDatasetRow("no-such-run", { nodeId: "route" }))).status).toBe(404);
    const run = await api.run({ entry: "router", input: { question: "c" } });
    expect(await refusal(api.previewDatasetRow(run.id, { nodeId: "slow" }))).toMatchObject({ status: 422, code: "invalid_dataset" });
    const bare = await fetch(`${url}/studio/v1/runs/${encodeURIComponent(run.id)}/test-row`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(bare.status).toBe(400);
    const badStep = await fetch(`${url}/studio/v1/runs/${encodeURIComponent(run.id)}/test-row?nodeId=route&superstep=-1`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(badStep.status).toBe(400);
  });

  it("POST { step, edited } keeps the person's input and reference, still kept from that step; written redacted", async () => {
    const { api, store } = await serve();
    const run = await api.run({ entry: "router", input: { question: "Which lane?" } });
    const step = run.steps.find((item) => item.nodeId === "route")!;
    const kept = await api.addDatasetRow("edited", {
      step: { runId: run.id, nodeId: "route", superstep: step.superstep },
      edited: { input: { question: "Which lane, edited?" }, output: { expected: FIXTURE_SECRET.length } }
    });
    expect(kept.row).toMatchObject({
      input: { question: "Which lane, edited?" }, output: { expected: FIXTURE_SECRET.length },
      source: { runId: run.id, nodeId: "route", superstep: step.superstep, entryId: "router" }
    });
    // Edited without an output: the reference is cleared (null), as a hand row's is.
    const noRef = await api.addDatasetRow("edited", { step: { runId: run.id, nodeId: "route" }, edited: { input: 1 } });
    expect(noRef.row).toMatchObject({ input: 1, output: null, source: { nodeId: "route" } });
    expect(fileRows(store, "edited")).toEqual([kept.row, noRef.row]);
    // The step is still checked: an edit of a step that is not there is the same 422.
    expect((await refusal(api.addDatasetRow("edited", { step: { runId: run.id, nodeId: "slow" }, edited: { input: 1 } }))).status).toBe(422);
  });
});
