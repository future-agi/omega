import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const NAME = "support-set";
const ROW = { id: "r1", input: { q: "hi" }, output: "hello", source: null, createdAt: "2026-11-19T00:00:00.000Z" };
const LIST = { protocol: "studio-datasets/1", location: "/tmp/datasets", datasets: [{ name: NAME, rows: 1, updatedAt: null, entries: ["main"] }] };
const DATASET = { protocol: "studio-datasets/1", name: NAME, location: null, rows: [ROW] };
const ADDED = { protocol: "studio-datasets/1", dataset: NAME, row: ROW, rows: 1 };
const DELETED = { protocol: "studio-datasets/1", dataset: NAME, rows: 1 };
const ROW_DELETED = { protocol: "studio-datasets/1", dataset: NAME, rowId: "r1", rows: 0 };
const PREVIEW = { protocol: "studio-datasets/1", input: "hi", output: "hello", source: { runId: "run 1", nodeId: "agent", superstep: 2, entryId: null } };

// Structural surface so the contracts compile before the namespace exists.
interface Options { signal?: AbortSignal | undefined }
interface Datasets {
  list(options?: Options): Promise<unknown>;
  get(name: unknown, options?: Options): Promise<unknown>;
  delete(name: unknown, options?: Options): Promise<unknown>;
  addRow(name: unknown, body: unknown, options?: Options): Promise<unknown>;
  updateRow(name: unknown, rowId: unknown, body: unknown, options?: Options): Promise<unknown>;
  deleteRow(name: unknown, rowId: unknown, options?: Options): Promise<unknown>;
}
interface Runs { testRow(runId: unknown, options?: unknown): Promise<unknown> }

function recorder(value: unknown = {}, status = 200) {
  const calls: { url: string; method: string; headers: Headers; body: unknown; init?: RequestInit }[] = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, ...(init === undefined ? {} : { init }) });
    return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  } });
  const surface = client as unknown as { datasets: Datasets; runs: Runs };
  return { calls, datasets: surface.datasets, runs: surface.runs };
}

const STEP_BODY = { step: { runId: "run-1", nodeId: "agent", superstep: 2 }, edited: { input: "hi", output: null } };
const HAND_BODY = { input: { q: "hi" }, output: "hello" };
const SPECIAL = "a b/?#é";
const SPECIAL_ENCODED = "a%20b%2F%3F%23%C3%A9";

type Case = [string, (d: Datasets, r: Runs, signal: AbortSignal) => Promise<unknown>, string, string, unknown, unknown, number];
const operations: Case[] = [
  ["list", (d, _r, signal) => d.list({ signal }), "GET", "/studio/v1/datasets", undefined, LIST, 200],
  ["get", (d, _r, signal) => d.get(NAME, { signal }), "GET", `/studio/v1/datasets/${NAME}`, undefined, DATASET, 200],
  ["delete", (d, _r, signal) => d.delete(NAME, { signal }), "DELETE", `/studio/v1/datasets/${NAME}`, undefined, DELETED, 200],
  ["addRow step", (d, _r, signal) => d.addRow(NAME, STEP_BODY, { signal }), "POST", `/studio/v1/datasets/${NAME}/rows`, STEP_BODY, ADDED, 201],
  ["addRow hand", (d, _r, signal) => d.addRow(NAME, HAND_BODY, { signal }), "POST", `/studio/v1/datasets/${NAME}/rows`, HAND_BODY, ADDED, 201],
  ["updateRow", (d, _r, signal) => d.updateRow(NAME, SPECIAL, { output: null }, { signal }), "PATCH",
    `/studio/v1/datasets/${NAME}/rows/${SPECIAL_ENCODED}`, { output: null }, ADDED, 200],
  ["deleteRow", (d, _r, signal) => d.deleteRow(NAME, SPECIAL, { signal }), "DELETE",
    `/studio/v1/datasets/${NAME}/rows/${SPECIAL_ENCODED}`, undefined, ROW_DELETED, 200],
  ["testRow", (_d, r, signal) => r.testRow("run 1", { nodeId: "agent x", superstep: 0, signal }), "GET",
    "/studio/v1/runs/run%201/test-row?nodeId=agent+x&superstep=0", undefined, PREVIEW, 200]
];

describe("datasets", () => {
  it.each(operations)("%s sends one exact request and returns the complete JSON", async (_name, operation, method, path, body, answer, status) => {
    const { calls, datasets, runs } = recorder(answer, status);
    const signal = new AbortController().signal;
    expect(await operation(datasets, runs, signal)).toEqual(answer);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.url, call.method, call.body]).toEqual([`${BASE}${path}`, method, body]);
    expect(Object.fromEntries(call.headers)).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }) });
    expect(call.init?.signal).toBe(signal);
    expect(call.init?.credentials).toBe("omit");
    expect(call.init?.redirect).toBe("manual");
  });

  it("testRow leaves superstep off the query when it is not given", async () => {
    const { calls, runs } = recorder(PREVIEW);
    await runs.testRow("run-1", { nodeId: "agent" });
    expect(calls[0]!.url).toBe(`${BASE}/studio/v1/runs/run-1/test-row?nodeId=agent`);
  });

  it("addRow sends the body as given, including an edited step with no output", async () => {
    const { calls, datasets } = recorder(ADDED, 201);
    const body = { step: { runId: "run-1", nodeId: "agent" }, edited: { input: [1, 2] } };
    await datasets.addRow(NAME, body);
    expect(calls[0]!.body).toEqual(body);
  });

  it("updateRow accepts an input, an output or both", async () => {
    const { calls, datasets } = recorder(ADDED);
    await datasets.updateRow(NAME, "r1", { input: { a: 1 } });
    await datasets.updateRow(NAME, "r1", { input: 1, output: "x" });
    expect(calls.map((call) => call.body)).toEqual([{ input: { a: 1 } }, { input: 1, output: "x" }]);
  });

  it("reads each option once and ignores inherited fields", async () => {
    const { calls, datasets, runs } = recorder(PREVIEW);
    let reads = 0;
    const options = { get nodeId() { reads += 1; return "agent"; } };
    await runs.testRow("run-1", options);
    expect(reads).toBe(1);
    await expect(Promise.resolve().then(() => runs.testRow("run-1", Object.create({ nodeId: "agent" })))).rejects.toMatchObject({ code: "invalid_request" });
    await expect(Promise.resolve().then(() => datasets.addRow(NAME, Object.create(HAND_BODY)))).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(1);
  });

  it("refuses bad names, row ids and run ids before any request", async () => {
    const { calls, datasets, runs } = recorder();
    for (const bad of [undefined, null, "", 1, true, [], {}, ".", "..", "a\uD800"]) {
      for (const run of [() => datasets.get(bad), () => datasets.delete(bad), () => datasets.addRow(bad, HAND_BODY),
        () => datasets.updateRow(bad, "r1", { input: 1 }), () => datasets.deleteRow(bad, "r1"),
        () => datasets.updateRow(NAME, bad, { input: 1 }), () => datasets.deleteRow(NAME, bad),
        () => runs.testRow(bad, { nodeId: "agent" })]) {
        await expect(Promise.resolve().then(run)).rejects.toMatchObject({ status: null, code: "invalid_request" });
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses malformed row bodies before any request", async () => {
    const { calls, datasets } = recorder();
    const badAdds: unknown[] = [undefined, null, "x", 1, [], {}, { output: 1 }, { input: 1, extra: 1 }, { step: { runId: "r", nodeId: "n" }, input: 1 },
      { step: null }, { step: {} }, { step: { runId: "r" } }, { step: { runId: "", nodeId: "n" } }, { step: { runId: "r", nodeId: "n", superstep: -1 } },
      { step: { runId: "r", nodeId: "n", superstep: 1.5 } }, { step: { runId: "r", nodeId: "n", extra: 1 } },
      { step: { runId: "r", nodeId: "n" }, edited: {} }, { step: { runId: "r", nodeId: "n" }, edited: { input: 1, extra: 1 } },
      { step: { runId: "r", nodeId: "n" }, edited: null }, { step: { runId: "r", nodeId: "n" }, other: 1 }];
    for (const body of badAdds) {
      await expect(Promise.resolve().then(() => datasets.addRow(NAME, body))).rejects.toMatchObject({ status: null, code: "invalid_request" });
    }
    for (const body of [undefined, null, "x", [], {}, { extra: 1 }, { input: 1, extra: 1 }]) {
      await expect(Promise.resolve().then(() => datasets.updateRow(NAME, "r1", body))).rejects.toMatchObject({ status: null, code: "invalid_request" });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses an input or output that cannot be sent as JSON before any request", async () => {
    const { calls, datasets } = recorder();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const unsendable: unknown[] = [undefined, () => 1, Symbol("x"), 10n, cycle];
    for (const value of unsendable) {
      const bodies: unknown[] = [{ input: value }, { input: 1, output: value }, { step: { runId: "r", nodeId: "n" }, edited: { input: value } },
        { step: { runId: "r", nodeId: "n" }, edited: { input: 1, output: value } }];
      for (const body of bodies) {
        await expect(Promise.resolve().then(() => datasets.addRow(NAME, body))).rejects.toMatchObject({ status: null, code: "invalid_request" });
      }
      for (const body of [{ input: value }, { output: value }, { input: 1, output: value }]) {
        await expect(Promise.resolve().then(() => datasets.updateRow(NAME, "r1", body))).rejects.toMatchObject({ status: null, code: "invalid_request" });
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses bad testRow options before any request", async () => {
    const { calls, runs } = recorder();
    for (const options of [undefined, null, "agent", {}, { nodeId: "" }, { nodeId: 1 }, { nodeId: "n", superstep: -1 }, { nodeId: "n", superstep: 1.5 },
      { nodeId: "n", superstep: "1" }, { nodeId: "n", superstep: Number.MAX_SAFE_INTEGER + 1 }, { nodeId: "n", signal: {} }]) {
      await expect(Promise.resolve().then(() => runs.testRow("run-1", options))).rejects.toMatchObject({ status: null, code: "invalid_request" });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses an unusable signal before any request", async () => {
    const { calls, datasets } = recorder();
    await expect(Promise.resolve().then(() => datasets.get(NAME, { signal: {} as AbortSignal }))).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });

  it.each(operations)("%s keeps the refusal status and code and sends no second request", async (_name, operation) => {
    for (const [status, code] of [[400, "invalid_request"], [404, "dataset_not_found"], [409, "invalid_dataset"], [422, "invalid_dataset"], [401, "unauthorized"]] as const) {
      const { calls, datasets, runs } = recorder({ error: { code, message: "Server refusal", details: { path: "$.step" } } }, status);
      const error: unknown = await operation(datasets, runs, new AbortController().signal).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(RemoteAgentError);
      expect(error).toMatchObject({ status, code });
      expect(calls).toHaveLength(1);
    }
  });
});
