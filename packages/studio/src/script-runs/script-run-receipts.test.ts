// The two orchestration-script run writes leave a receipt in the audit trail in plain words, and a keyed retry of a write
// answers with the first answer. The tables are made on the first request, not when the store opens.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { STUDIO_RECEIPT_HEADER, withStudioToken, type StudioReceiptList } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const RUN_ID = "osr-abcdefghijklmnop";
const ROOT = "/studio/v1/script-runs";
const record = { kind: "orchestration-script", threadId: null, sessionId: "session-1", status: "running", startedAt: "2026-11-29T10:00:00.000Z", title: "fan out" };
const approval = { kind: "script.approval", approver: "auto", decision: "approved", at: "2026-11-29T10:00:00.500Z", scriptSha256: "c".repeat(64), bytes: 10, lines: 1 };

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-script-run-receipts-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(async () => { await server.close(); store.close(); });
  const call = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => fetch(server.url + route, withStudioToken(server.token, {
    method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  return { store, call };
}
const tables = (store: StudioDevStore) => store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'studio_script_run%' ORDER BY name").all()
  .map((row) => row.name);

describe("orchestration-script run writes in the audit trail", () => {
  it("receipts the record and the event in plain words, naming the run and no script fact beyond the status", async () => {
    const f = await serve();
    expect(tables(f.store)).toEqual([]);
    const put = await f.call("PUT", `${ROOT}/${RUN_ID}`, record);
    expect(put.status).toBe(200);
    expect(tables(f.store)).toEqual(["studio_script_run_events", "studio_script_runs"]);
    const post = await f.call("POST", `${ROOT}/${RUN_ID}/events`, approval);
    expect(post.status).toBe(201);
    const ids = [put.headers.get(STUDIO_RECEIPT_HEADER), post.headers.get(STUDIO_RECEIPT_HEADER)];
    expect(ids.every((id) => typeof id === "string" && id !== "")).toBe(true);
    const list = await (await f.call("GET", "/studio/v1/receipts")).json() as StudioReceiptList;
    const mine = list.receipts.filter((receipt) => ids.includes(receipt.id));
    expect(mine.map((receipt) => [receipt.operationId, receipt.summary]).sort()).toEqual([
      ["appendScriptRunEvent", "Added an event to an orchestration script run"],
      ["recordScriptRun", "Recorded an orchestration script run"]
    ]);
    expect(mine.every((receipt) => receipt.runId === RUN_ID && receipt.threadId === null)).toBe(true);
    expect(JSON.stringify(mine)).not.toMatch(/fan out|scriptSha256|c{64}/);
  }, 30_000);

  it("answers a keyed retry of a record with the first answer and stores the run once", async () => {
    const f = await serve();
    const first = await f.call("PUT", `${ROOT}/${RUN_ID}`, record, { "idempotency-key": "script-run-key-1" });
    expect(first.status).toBe(200);
    const again = await f.call("PUT", `${ROOT}/${RUN_ID}`, record, { "idempotency-key": "script-run-key-1" });
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await again.json()).toEqual(await first.json());
    expect(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_script_runs").get()).toEqual({ n: 1 });
  }, 30_000);
});
