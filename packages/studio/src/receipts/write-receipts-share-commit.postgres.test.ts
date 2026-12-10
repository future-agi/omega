// A keyed share on a Postgres run store URL whose key cannot be kept: the share table is local SQLite, so a share made inside the
// key's run store transaction outlived a refused COMMIT (a live share whose token nobody received, and a retry refused 409
// share_exists). The write goes through receipted() on the real store, the real controls and a real audit file; its route is a
// synthetic shareRun over the real share store (studioRunShares). Runs only when OMEGA_TEST_POSTGRES_URL names a database; the
// URL is never printed.
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createId } from "@omega/core";
import { STUDIO_RUN_SHARE_PROTOCOL, STUDIO_RUN_SHARE_URL_PREFIX, StudioProtocolError } from "@omega/studio-protocol";
import { openStudioControls, type StudioControls } from "../interrupts/controls.js";
import { openPostgresPool, type PostgresPool } from "../runs/postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { newShareToken, shareTokenHash, studioRunShares } from "../shares/share-store.js";
import { StudioDevStore } from "../store/dev-store.js";
import { receipted } from "./write-receipts.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("5".repeat(64), "hex"), deployment: "test-deployment" };
const RUN = "run-share-commit";

/** As shares/routes.ts share(): one live share per run, its token shown once, in the 201 answer. */
const shareRoute = (devStore: StudioDevStore): StudioRoute => ({
  method: "POST", path: "/studio/v1/runs/{runId}/share", group: "api", operationId: "shareRun",
  handle: async (context: StudioRouteContext) => {
    const now = new Date(), token = newShareToken();
    const row = { id: createId("share"), runId: RUN, threadId: null, tokenSha256: shareTokenHash(token), createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), actor: "local", snapshot: "{}" };
    if (studioRunShares(devStore).create(row, false) === "exists") throw new StudioProtocolError("share_exists", "This run already has a live share link.", 409);
    context.reply.json(201, { protocol: STUDIO_RUN_SHARE_PROTOCOL,
      share: { id: row.id, runId: RUN, url: `${STUDIO_RUN_SHARE_URL_PREFIX}${token}`, token, expiresAt: row.expiresAt, createdAt: row.createdAt, actor: "local" } });
  }
}) as StudioRoute;

describe.skipIf(url === undefined || url === "")("a keyed share on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  /** One server: its own SQLite file (share table and audit file) in a temporary directory, the run store on `schema`. */
  async function open(label: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-share-commit-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const schema = `omega_share_commit_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
    const devStore = await StudioDevStore.open({
      location: path.join(dir, "studio.sqlite"), runs: external.runs,
      runStore: {
        index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
        writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects,
        interrupts: external.store.interrupts, deletion: external.store.deletion, close: () => external.close()
      }
    });
    const controls: StudioControls = await openStudioControls(devStore);
    cleanups.push(async () => { controls.close(); devStore.close(); await external.close(); });
    const pool: PostgresPool = await openPostgresPool(url!, schema, 2);
    cleanups.push(() => pool.end());
    const liveIds = () => studioRunShares(devStore).page(RUN, new Date().toISOString(), { limit: 100 }).items.map((row) => row.id);
    return { state: { maxBodyBytes: 1_000_000, devStore, controls }, devStore, pool, liveIds };
  }

  /** One keyed share; what its caller was sent (status from the error when the write failed with no answer). */
  async function share(f: Awaited<ReturnType<typeof open>>, key: string) {
    const req = Object.assign(Readable.from([Buffer.from("{}")]), {
      headers: { "idempotency-key": key, "content-type": "application/json" }, rawHeaders: [], method: "POST", url: `/studio/v1/runs/${RUN}/share`
    }) as unknown as IncomingMessage;
    const res = { headersSent: false, setHeader: vi.fn(), getHeader: vi.fn(() => undefined) } as unknown as ServerResponse;
    const reply = { res, json: vi.fn(), head: vi.fn(), html: vi.fn(), error: vi.fn(), stream: vi.fn(() => res), redact: {} };
    const context = { state: f.state, url: new URL(`http://127.0.0.1/studio/v1/runs/${RUN}/share`), params: { runId: RUN }, req, res, reply } as unknown as StudioRouteContext;
    let error: unknown;
    try { await receipted(shareRoute(f.devStore), context); } catch (caught) { error = caught; }
    const sent = reply.json.mock.calls as Array<[number, { share?: { id: string; token: string | null } }]>;
    return {
      status: sent.at(-1)?.[0] ?? (error instanceof StudioProtocolError ? error.status : 0), error,
      delivered: sent.map(([, value]) => value.share).filter((shown) => typeof shown?.token === "string").map((shown) => shown!.id)
    };
  }

  it("A-SHARE-WHOSE-KEY-COMMIT-IS-REFUSED-LEAVES-NO-ORPHAN-LIVE-SHARE", async () => {
    const f = await open("refused");
    // The refusal is deferred, so it is raised by the COMMIT that stores the key's answer, after every statement of it has run.
    await f.pool.query(`CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await f.pool.query(`CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON studio_write_keys DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION refuse_commit()`);
    const first = await share(f, "key-share-refused");
    // Every live share is one whose token its caller holds.
    for (const id of f.liveIds()) expect(first.delivered).toContain(id);

    // The same key once the table accepts the key's answer again: shared, not refused share_exists, and the only live share.
    await f.pool.query("DROP TRIGGER refuse_commit ON studio_write_keys");
    const retried = await share(f, "key-share-refused");
    expect(retried.status).toBe(201);
    expect(f.liveIds()).toHaveLength(1);
    for (const id of f.liveIds()) expect([...first.delivered, ...retried.delivered]).toContain(id);
  });

  it("(guard) a keyed share that commits answers 201 with its token once and its replay keeps no token", async () => {
    const f = await open("commit_ok");
    const first = await share(f, "key-share-ok");
    expect(first.status).toBe(201);
    expect(f.liveIds()).toEqual(first.delivered);
    const replayed = await share(f, "key-share-ok");
    expect(replayed.status).toBe(201);
    expect(replayed.delivered).toEqual([]);
    expect(f.liveIds()).toEqual(first.delivered);
    const stored = (await f.pool.query("SELECT body_json FROM studio_write_keys WHERE key = 'key-share-ok'")).rows[0]?.body_json;
    expect(JSON.stringify(stored)).not.toMatch(/"token":"/);
  });
});
