// Bulk dataset rows (POST /datasets/{name}/rows:bulk, JSONL or CSV) and a row's split, over the real HTTP routes:
// all or nothing, per-line errors that never echo a value, the body cap, the row limits, receipts and Idempotency-Key as
// for the other dataset writes, and the manifest env values written redacted.
import { readFileSync, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol";
import { listReceipts } from "@omega/studio-protocol/client";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioDatasets, studioDatasetFile } from "./store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_datasets_bulk_test_token_00000000000";
const FIXTURE_SECRET = "studio-fixture-value-for-execution-only";
const JSONL = "application/x-ndjson";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-bulk-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: TOKEN });
  const post = async (name: string, body: string, contentType: string | null = JSONL, headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}/studio/v1/datasets/${name}/rows:bulk`, {
      method: "POST", body, headers: { authorization: `Bearer ${TOKEN}`, ...(contentType === null ? {} : { "content-type": contentType }), ...headers }
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: (text === "" ? undefined : JSON.parse(text)) as Record<string, any> };
  };
  return { api, store, post };
}
const lines = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const fileOf = (store: StudioDevStore, name: string) => studioDatasetFile(store, name)!;

describe("Bulk dataset rows", () => {
  it("JSONL: every line is a row, made the dataset when new, written in order with ids, times and splits", async () => {
    const { api, store, post } = await serve();
    const result = await post("bulk-a", lines([{ input: { q: "one" }, output: "a", split: "train" }, { input: { q: "two" } }, { input: "three", split: "test" }]));
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ protocol: "studio-datasets/1", dataset: "bulk-a", rows: 3, replayed: false });
    expect(result.body.added.map((row: { input: unknown; output: unknown; split?: string }) => [row.input, row.output, row.split])).toEqual([
      [{ q: "one" }, "a", "train"], [{ q: "two" }, null, undefined], ["three", null, "test"]
    ]);
    const shown = (await api.dataset("bulk-a")).rows;
    expect(shown.map((row) => row.id)).toEqual(result.body.added.map((row: { id: string }) => row.id));
    expect(new Set(shown.map((row) => row.id)).size).toBe(3);
    expect(shown.every((row) => typeof row.createdAt === "string")).toBe(true);
    expect(readFileSync(fileOf(store, "bulk-a"), "utf8").trim().split("\n")).toHaveLength(3);
    // Appended to an existing dataset: the others are not rewritten.
    const more = await post("bulk-a", lines([{ input: 4 }]));
    expect(more.body.rows).toBe(4);
  });

  it("CSV: a header row, input and reference columns as JSON cells", async () => {
    const { api, post } = await serve();
    const csv = 'input,reference,split\n"{""q"":""x,y""}","""yes""",dev\n"[1,2]",,\n';
    const result = await post("bulk-csv", csv, "text/csv");
    expect(result.status).toBe(201);
    const rows = (await api.dataset("bulk-csv")).rows;
    expect(rows.map((row) => [row.input, row.output, row.split])).toEqual([[{ q: "x,y" }, "yes", "dev"], [[1, 2], null, undefined]]);
  });

  it("is all or nothing: a bad line refuses the request with every bad line's number and reason, and writes nothing, never echoing a value", async () => {
    const { api, store, post } = await serve();
    const secret = "sk-live-do-not-echo";
    const bad = `{"input":1}\n{"input":"${secret}" nope\n{"input":2,"split":"bad split"}\n{"output":"${secret}"}\n`;
    const result = await post("bulk-bad", bad);
    expect(result.status).toBe(422);
    expect(result.body.error.code).toBe("invalid_rows");
    expect(result.body.error.details.errors.map((item: { line: number }) => item.line)).toEqual([2, 3, 4]);
    expect(result.body.error.details.errors.every((item: { reason: string }) => typeof item.reason === "string" && item.reason !== "")).toBe(true);
    expect(JSON.stringify(result.body)).not.toContain(secret);
    expect(existsSync(fileOf(store, "bulk-bad"))).toBe(false);
    expect((await api.datasets()).datasets).toEqual([]);
    // Onto an existing dataset the existing rows stay and nothing is appended.
    await api.addDatasetRow("bulk-keep", { input: "first" });
    expect((await post("bulk-keep", bad)).status).toBe(422);
    expect((await api.dataset("bulk-keep")).rows).toHaveLength(1);
  });

  it("limits: 1 to 1000 rows, the body cap (413), a content type it reads (415), a dataset name (400), a dataset's own row limit (409)", async () => {
    const { api, post } = await serve();
    expect((await post("limits", "")).status).toBe(422);
    expect((await post("limits", lines(Array.from({ length: 1001 }, (_, index) => ({ input: index }))))).status).toBe(422);
    expect((await post("limits", lines(Array.from({ length: 1000 }, (_, index) => ({ input: index }))))).status).toBe(201);
    expect((await api.dataset("limits")).rows).toHaveLength(1000);
    expect((await post("limits", `{"input":"${"x".repeat(250_000)}"}\n`)).status).toBe(413);
    expect((await post("limits", lines([{ input: 1 }]), "application/pdf")).status).toBe(415);
    expect((await post("limits", lines([{ input: 1 }]), null)).status).toBe(415);
    expect((await post("bad.name", lines([{ input: 1 }]))).status).toBe(400);
    for (let batch = 0; batch < 8; batch += 1) expect((await post("limits", lines(Array.from({ length: 1000 }, (_, index) => ({ input: index }))))).status).toBe(201);
    const full = await post("limits", lines([{ input: "one too many" }, { input: "and another" }]));
    expect(full.status).toBe(201);
    const over = await post("limits", lines(Array.from({ length: 1000 }, (_, index) => ({ input: index }))));
    expect([over.status, over.body.error.code]).toEqual([409, "invalid_dataset"]);
    expect((await api.dataset("limits")).rows).toHaveLength(9002);
  }, 60_000);

  it("returns a pending outcome during receipt append and replays the original acknowledgement without adding rows", async () => {
    const { api, post, store } = await serve();
    const name = "keyed";
    const body = lines([{ input: "a" }, { input: "b" }]);
    const headers = { "idempotency-key": `bulk-${name}` };
    let entered!: () => void;
    let release!: () => void;
    const appendEntered = new Promise<void>((resolve) => { entered = resolve; });
    const appendReleased = new Promise<void>((resolve) => { release = resolve; });
    const append = StudioReceiptLog.prototype.append;
    const appendReceipt = vi.spyOn(StudioReceiptLog.prototype, "append").mockImplementationOnce(async function (this: StudioReceiptLog, ...args) {
      entered();
      await appendReleased;
      return append.apply(this, args);
    });
    const firstResponse = post(name, body, JSONL, headers);
    try {
      await Promise.race([appendEntered, firstResponse.then(({ status }) => { throw new Error(`Request finished before receipt append (${status})`); })]);
      const pending = await post(name, body, JSONL, headers);
      expect(pending.status).toBe(409);
      expect((await api.dataset(name)).rows.map((row) => row.input)).toEqual(["a", "b"]);
      expect(pending.body.error).toEqual({
        code: "idempotency_in_flight",
        message: "A dataset batch with this Idempotency-Key is still in flight. Wait, then replay with the same upload ID, dataset, rows, row order, and batch size.",
        details: { header: "idempotency-key", retryable: true }
      });
    } finally {
      release();
      try { await firstResponse; } finally { appendReceipt.mockRestore(); }
    }
    const first = await firstResponse;
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);
    expect(first.headers.has("idempotent-replayed")).toBe(false);
    const receiptId = first.headers.get("studio-receipt-id");
    expect(receiptId).toBeTruthy();
    const checkReplay = async () => {
      const replay = await post(name, body, JSONL, headers);
      expect(replay.status).toBe(first.status);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(replay.headers.get("studio-receipt-id")).toBe(receiptId);
      expect(replay.body).toEqual({ ...first.body, replayed: true });
    };
    await checkReplay();
    const different = await post(name, lines([{ input: "a modified row" }]), JSONL, headers);
    expect(different.status).toBe(422);
    expect(different.body.error).toEqual({
      code: "idempotency_conflict",
      message: "This Idempotency-Key was used for a different dataset batch. Restore the saved dataset, rows, row order, and batch size, then replay with the same upload ID. A new upload ID appends a second copy of rows already stored.",
      details: { header: "idempotency-key" }
    });
    store.sqlite.prepare("UPDATE studio_write_keys SET body_json = json_remove(body_json, '$.replayed') WHERE key = ?").run(headers["idempotency-key"]);
    const extra = await api.addDatasetRow(name, { input: "c" });
    await checkReplay();
    expect((await api.dataset(name)).rows).toEqual([...first.body.added, extra.row]);
    await post(name, "{nope\n");
    const receipts = (await listReceipts(api)).receipts.filter((receipt) => receipt.operationId === "addDatasetRows");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ id: receiptId, summary: "Added tests" });
  });

  it("does not append a keyed batch again if its receipt fails after storage", async () => {
    const { api, post } = await serve();
    const body = lines([{ input: "one" }, { input: "two" }]);
    const headers = { "idempotency-key": "receipt-write-case" };
    const appendReceipt = vi.spyOn(StudioReceiptLog.prototype, "append")
      .mockRejectedValueOnce(new Error("receipt append unavailable"));
    try {
      expect((await post("receipt-error", body, JSONL, headers)).status).toBe(500);
    } finally {
      appendReceipt.mockRestore();
    }
    const stored = (await api.dataset("receipt-error")).rows;
    expect(stored.map((row) => row.input)).toEqual(["one", "two"]);
    const retry = await post("receipt-error", body, JSONL, headers);
    expect((await api.dataset("receipt-error")).rows).toEqual(stored);
    expect([retry.status, retry.body.error?.code]).toEqual([409, "idempotency_in_flight"]);
  });

  it("retains a keyed batch if the store fails after appending but before the route can acknowledge it", async () => {
    const { api, post } = await serve();
    const body = lines([{ input: "one" }, { input: "two" }]);
    const headers = { "idempotency-key": "post-append-case" };
    const addMany = StudioDatasets.prototype.addMany;
    const storeWrite = vi.spyOn(StudioDatasets.prototype, "addMany").mockImplementationOnce(function (this: StudioDatasets, ...args) {
      addMany.apply(this, args);
      throw new Error("dataset lock cleanup unavailable");
    });
    try {
      expect((await post("append-error", body, JSONL, headers)).status).toBe(500);
    } finally {
      storeWrite.mockRestore();
    }
    const stored = (await api.dataset("append-error")).rows;
    expect(stored.map((row) => row.input)).toEqual(["one", "two"]);
    const retry = await post("append-error", body, JSONL, headers);
    expect((await api.dataset("append-error")).rows).toEqual(stored);
    expect([retry.status, retry.body.error?.code]).toEqual([409, "idempotency_in_flight"]);
  });

  it("returns the dataset location on both a fresh and replayed acknowledgement with a masked name", async () => {
    const { post } = await serve();
    const name = `dataset-${FIXTURE_SECRET}`;
    const body = lines([{ input: "example" }]);
    const headers = { "idempotency-key": "masked-name-case" };
    const first = await post(name, body, JSONL, headers);
    const replay = await post(name, body, JSONL, headers);
    expect([first.status, replay.status]).toEqual([201, 201]);
    expect(first.body.dataset).toBe("dataset-[redacted]");
    expect(replay.body).toEqual({ ...first.body, replayed: true });
    expect(first.headers.get("location") === `/studio/v1/datasets/${name}`).toBe(true);
    expect(replay.headers.get("location") === first.headers.get("location")).toBe(true);
  });

  it("writes manifest env values redacted, as every dataset write does", async () => {
    const { store, post } = await serve();
    const result = await post("redacted", lines([{ input: { [FIXTURE_SECRET]: `say ${FIXTURE_SECRET}` }, output: [FIXTURE_SECRET] }]));
    expect(result.status).toBe(201);
    expect(JSON.stringify(result.body)).not.toContain(FIXTURE_SECRET);
    expect(readFileSync(fileOf(store, "redacted"), "utf8")).not.toContain(FIXTURE_SECRET);
  });
});

describe("A row's split", () => {
  it("is set when a row is added, edited with PATCH (a split alone is a change), cleared with null, and kept in the file", async () => {
    const { api, store } = await serve();
    const added = await api.send<{ row: { id: string; split?: string } }>("POST", "/studio/v1/datasets/splits/rows", { input: 1, split: "train" });
    expect(added.row.split).toBe("train");
    const patched = await api.send<{ row: { split?: string; input: unknown } }>("PATCH", `/studio/v1/datasets/splits/rows/${added.row.id}`, { split: "test" });
    expect(patched.row).toMatchObject({ split: "test", input: 1 });
    expect(JSON.parse(readFileSync(fileOf(store, "splits"), "utf8"))).toMatchObject({ id: added.row.id, split: "test" });
    const cleared = await api.send<{ row: Record<string, unknown> }>("PATCH", `/studio/v1/datasets/splits/rows/${added.row.id}`, { split: null });
    expect(Object.hasOwn(cleared.row, "split") && cleared.row.split !== undefined && cleared.row.split !== null).toBe(false);
    const refused = await api.send("PATCH", `/studio/v1/datasets/splits/rows/${added.row.id}`, { split: "no good" }).then(() => undefined, (error: { status: number }) => error);
    expect(refused).toMatchObject({ status: 400 });
  });
});
