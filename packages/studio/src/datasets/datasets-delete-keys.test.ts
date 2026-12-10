// Deleting a dataset removes the stored answers of its keyed bulk adds (studio_write_keys): a replay of such a key is refused
// (409 idempotency_conflict, not retryable) and answers none of the deleted rows, while another dataset's keyed answer replays
// as before. Both stores: the SQLite file, and a Postgres run store (the keys beside the runs) when OMEGA_TEST_POSTGRES_URL
// names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("6".repeat(64), "hex"), deployment: "test-deployment" };
const JSONL = "application/x-ndjson";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface AdminClient { connect(): Promise<void>; query(text: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
async function admin(text: string): Promise<Record<string, unknown>[]> {
  const specifier = "pg";
  const { default: pg } = await import(specifier) as { default: { Client: new (config: { connectionString: string }) => AdminClient } };
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try { return (await client.query(text)).rows; } finally { await client.end(); }
}

let serial = 0;
type Kind = "sqlite" | "postgres";

async function serve(kind: Kind) {
  serial += 1;
  const dir = await mkdtemp(path.join(tmpdir(), "studio-dataset-delete-keys-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  let store: StudioDevStore, masks: { key: Buffer; deployment: string } | undefined, schema: string | undefined;
  if (kind === "postgres") {
    schema = `omega_dataset_delete_keys_${String(process.pid)}_${String(serial)}`;
    await dropPostgresStudioRunStoreSchema(url!, schema);
    const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
    const dropped = schema;
    cleanups.push(async () => { await external.close(); await dropPostgresStudioRunStoreSchema(url!, dropped); });
    store = await StudioDevStore.open({ location, runs: external.runs, runStore: external.store });
    masks = external.masks;
  } else {
    store = await StudioDevStore.open({ location });
  }
  cleanups.push(() => store.close());
  const server: StudioServerHandle = await startStudioServer({ project, devStore: store, ...(masks === undefined ? {} : { sharedMasks: masks }) });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: string, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": JSONL }) }, ...(body === undefined ? {} : { body })
    }));
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  /** Every keyed-write row, on the SQLite file and (with a run store URL) in Postgres. */
  const stored = async (): Promise<string> => JSON.stringify([
    store.sqlite.prepare("SELECT * FROM studio_write_keys").all(),
    ...(schema === undefined ? [] : [await admin(`SELECT * FROM "${schema}".studio_write_keys`)])
  ]);
  return { call, stored };
}

const lines = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const stores: Array<[Kind, boolean]> = [["sqlite", false], ["postgres", url === undefined || url === ""]];

describe.each(stores)("datasets: a keyed bulk add replayed after its dataset was deleted (%s)", (kind, skip) => {
  it.skipIf(skip)("the replay answers 409 idempotency_conflict and none of the deleted rows; another dataset's keyed answer replays", async () => {
    const f = await serve(kind);
    const body = lines([{ input: { q: "zebra-question" }, output: "zebra-answer" }, { input: "zebra-second" }]);
    const key = { "idempotency-key": "bulk-delete-1" };
    const added = await f.call("POST", "/studio/v1/datasets/doomed/rows:bulk", body, key);
    expect(added.status, added.text).toBe(201);
    const otherBody = lines([{ input: "kept-input" }]);
    const otherKey = { "idempotency-key": "bulk-other-1" };
    const other = await f.call("POST", "/studio/v1/datasets/kept/rows:bulk", otherBody, otherKey);
    expect(other.status, other.text).toBe(201);
    expect(await f.stored()).toMatch(/zebra-question/);

    expect((await f.call("DELETE", "/studio/v1/datasets/doomed")).status).toBe(200);
    expect(await f.stored()).not.toMatch(/zebra/);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const replay = await f.call("POST", "/studio/v1/datasets/doomed/rows:bulk", body, key);
      expect(replay.status, replay.text).toBe(409);
      expect(replay.headers.get("idempotent-replayed")).toBeNull();
      const error = (JSON.parse(replay.text) as { error: { code: string; retryable?: boolean } }).error;
      expect(error.code).toBe("idempotency_conflict");
      expect(error.retryable).not.toBe(true);
      expect(replay.text).not.toMatch(/zebra/);
    }
    // Nothing was written again: the dataset stays deleted.
    expect((await f.call("GET", "/studio/v1/datasets/doomed")).status).toBe(404);

    const kept = await f.call("POST", "/studio/v1/datasets/kept/rows:bulk", otherBody, otherKey);
    expect(kept.status, kept.text).toBe(201);
    expect(kept.headers.get("idempotent-replayed")).toBe("true");
    expect(JSON.parse(kept.text)).toEqual({ ...JSON.parse(other.text), replayed: true });
  });
});
