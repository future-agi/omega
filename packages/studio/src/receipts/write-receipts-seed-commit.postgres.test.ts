// A keyed thread seed on a Postgres run store URL whose pending key or completed answer fails to commit. The native
// checkpoint write is outside the run store: a failed pending commit must leave no native state, and a failed answer
// commit must let a retry recover without reseeding. The bridge is the scripted omega-bridge/1 answer of
// fork/bridge-thread-seed-route.test.ts (no child process), NOT LangGraph proof. Runs only when OMEGA_TEST_POSTGRES_URL
// names a database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { STUDIO_RECEIPT_HEADER, StudioClient } from "@omega/studio-protocol";
import { listReceipts } from "@omega/studio-protocol/client";
import { openPostgresPool, type PostgresPool } from "../runs/postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("6".repeat(64), "hex"), deployment: "test-deployment" };
const ENTRY: BridgeDescribedEntry & { stateEdit: "native-update-only-v1" } = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1"
};
const BODY = { supersteps: [{ updates: [{ values: { total: 5 }, asNode: "first" }] }] };
const SEED_SCOPE = { workspace: "ws-a", org: "org-a" };
type SeedCaller = {
  readonly actor: string;
  readonly scope: Readonly<Record<string, string>>;
  readonly stamp?: Readonly<Record<string, string>>;
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function serve(authenticatedServe = false) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-seed-commit-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // The bridge thread's native checkpoints, newest first.
  const native: Array<{ checkpoint_id: string; parent_checkpoint_id: string | null; checkpoint_ns: string; next: string[]; values: unknown }> = [];
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (requestUrl, init) => {
    const route = new URL(requestUrl).pathname;
    const threadId = decodeURIComponent(route.split("/").at(-2)!);
    if (init.method === "DELETE") { native.length = 0; return Response.json({ status: "forgotten" }); }
    if (route.endsWith("/seed")) {
      if (native.length > 0) return Response.json({ status: "not_empty", entryId: "graph", threadId });
      native.unshift({ checkpoint_id: "sdk-1", parent_checkpoint_id: null, checkpoint_ns: "", next: [], values: { total: 5 } });
      return Response.json({ status: "seeded", entryId: "graph", threadId, checkpointId: "sdk-1", next: [], values: { total: 5 } });
    }
    if (route.endsWith("/history")) return Response.json({ entryId: "graph", threadId, checkpoints: native.slice(0, 1) });
    throw new Error(`unexpected bridge request ${route}`);
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: ENTRY, client: bridge, threads, hidden: [], lastLine: () => "" });
  const project = { root, name: "Bridge seeds", source: "manifest" as const, secretValues: [],
    entries: [{ id: ENTRY.id, kind: "bridge" as const, label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id }, body }] };
  const schema = `omega_seed_commit_${String(process.pid)}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const open = async () => {
    const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
    let devStore: StudioDevStore | undefined;
    try {
      devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite"), runs: external.runs, runStore: external.store });
      const server = await startStudioServer({ sharedMasks: external.masks!, devStore, project,
        ...(authenticatedServe ? { identity: { mode: "serve", deployment: null, authHandlers: true } } : {}) });
      return { server, devStore, external };
    } catch (error) {
      try { devStore?.close(); } finally { await external.close(); }
      throw error;
    }
  };
  let active: Awaited<ReturnType<typeof open>> | undefined = await open();
  const close = async () => {
    const previous = active;
    active = undefined;
    if (previous === undefined) return;
    try { await previous.server.close(); } finally {
      try { previous.devStore.close(); } finally { await previous.external.close(); }
    }
  };
  cleanups.push(close);
  const restart = async () => { await close(); active = await open(); };
  const pool = await openPostgresPool(url!, schema, 2);
  cleanups.push(() => pool.end());
  const client = () => new StudioClient({ baseUrl: active!.server.url, token: active!.server.token });
  const metadata = authenticatedServe ? SEED_SCOPE : {};
  const thread = await client().createThread({ entryId: ENTRY.id, metadata });
  // The seed route reads its thread from the dev store's file (threadFromState) and answers it from the run store (threadOfState).
  active.devStore.threads.create({ id: thread.id, entryId: ENTRY.id, name: thread.id, metadata, model: null, createdAt: thread.createdAt, updatedAt: thread.createdAt });
  const seed = async (key: string, caller?: SeedCaller) => {
    const { server } = active!;
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/seed`, {
      method: "POST", body: JSON.stringify(BODY),
      // Simulate the authenticated front's private headers at the token-gated Studio listener.
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", "idempotency-key": key,
        ...(caller === undefined ? {} : { "x-omega-actor": caller.actor, "x-omega-thread-scope": JSON.stringify(caller.scope) }),
        ...(caller?.stamp === undefined ? {} : { "x-omega-thread-stamp": JSON.stringify(caller.stamp) }) }
    });
    return { status: response.status, replayed: response.headers.get("idempotent-replayed"), receiptId: response.headers.get(STUDIO_RECEIPT_HEADER),
      json: await response.json() as Record<string, unknown> };
  };
  // Another keyed write on the thread (a rename) with the same Idempotency-Key.
  const rename = async (key: string) => {
    const { server } = active!;
    const response = await fetch(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}`, {
      method: "PATCH", body: JSON.stringify({ name: "renamed" }),
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", "idempotency-key": key }
    });
    await response.text();
    return response.status;
  };
  const seedReceipts = async () => (await listReceipts(client(), { threadId: thread.id })).receipts.filter((receipt) =>
    receipt.operationId === "seedThread" && receipt.action === "write");
  return { thread, native, pool, seed, rename, seedReceipts, restart };
}

async function refuseSeedAnswerCommit(pool: PostgresPool): Promise<void> {
  // Refuse the answer commit but let the pending INSERT and lease renewals succeed.
  await pool.query(`CREATE FUNCTION refuse_seed_answer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused answer'; END $$`);
  await pool.query(`CREATE CONSTRAINT TRIGGER refuse_seed_answer AFTER UPDATE ON studio_write_keys DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.status IS NULL AND NEW.status IS NOT NULL) EXECUTE FUNCTION refuse_seed_answer()`);
}

describe.skipIf(url === undefined || url === "")("a keyed seed whose commit fails, on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  it("STUDIO-SEED-SEPARATE-COMMITS-FAILED-COMMIT-RETRY: a seed whose key commit fails leaves no native state, and its keyed retry seeds once and is not 409", async () => {
    const { thread, native, pool, seed } = await serve();
    // The refusal is deferred, so the COMMIT that carries the key raises it, after every statement before it has run.
    await pool.query(`CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await pool.query(`CREATE CONSTRAINT TRIGGER refuse_commit AFTER INSERT OR UPDATE ON studio_write_keys DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION refuse_commit()`);
    const failed = await seed("seed-commit-fails");
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const left = native.map((checkpoint) => checkpoint.checkpoint_id);
    expect(Number((await pool.query("SELECT count(*)::int AS n FROM studio_write_keys")).rows[0]?.n)).toBe(0);

    await pool.query("DROP TRIGGER refuse_commit ON studio_write_keys");
    const retried = await seed("seed-commit-fails");
    // Both outcomes at once: no native state behind the failed seed, and a retry that seeds (not 409 invalid_run on that state).
    expect({ left, retried: retried.status }).toEqual({ left: [], retried: 200 });
    expect(retried.json).toMatchObject({ id: thread.id, entryId: ENTRY.id });
    expect(native.map((checkpoint) => checkpoint.checkpoint_id)).toEqual(["sdk-1"]);
    // The key now holds that answer: the same key again replays it and seeds nothing.
    const replayed = await seed("seed-commit-fails");
    expect([replayed.status, replayed.replayed]).toEqual([200, "true"]);
    expect(native).toHaveLength(1);
  });

  it("STUDIO-SEED-SEPARATE-COMMITS-ANSWER-COMMIT-RETRY: recovers a seed and its receipt after restarting Studio", async () => {
    const { thread, native, pool, seed, rename, seedReceipts, restart } = await serve();
    await refuseSeedAnswerCommit(pool);
    const key = "seed-answer-commit-fails";
    const nativeIds = () => native.map((checkpoint) => checkpoint.checkpoint_id);
    const failed = await seed(key);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(nativeIds()).toEqual(["sdk-1"]);
    expect((await pool.query("SELECT status FROM studio_write_keys WHERE key = $1 AND status IS NOT NULL", [key])).rows).toEqual([]);
    const firstReceiptId = (await seedReceipts())[0]?.id;

    await pool.query("DROP TRIGGER refuse_seed_answer ON studio_write_keys");
    await restart();
    // The kept outcome still holds the key for the seed: another request with it is refused and does not take the key over.
    expect(await rename(key)).toBe(422);
    const retried = await seed(key);
    // The retry must recover the answer, not meet the surviving native history and refuse 409 invalid_run.
    expect({ status: retried.status, native: nativeIds() }).toEqual({ status: 200, native: ["sdk-1"] });
    expect(retried.json).toMatchObject({ id: thread.id, entryId: ENTRY.id });
    const receipts = await seedReceipts();
    expect(receipts).toHaveLength(1);
    const receiptId = receipts[0]!.id;
    if (firstReceiptId !== undefined) expect(receiptId).toBe(firstReceiptId);
    if (retried.receiptId !== null) expect(retried.receiptId).toBe(receiptId);

    const replayed = await seed(key);
    expect([replayed.status, replayed.replayed]).toEqual([200, "true"]);
    expect(replayed.json).toEqual(retried.json);
    expect(native).toHaveLength(1);
    expect((await seedReceipts()).map((receipt) => receipt.id)).toEqual([receiptId]);
  });

  it("STUDIO-SEED-KEPT-FINGERPRINT: refuses the same keyed seed from a different principal or scope", async () => {
    const { thread, native, pool, seed } = await serve(true);
    const key = "seed-kept-fingerprint";
    const owner = { actor: "user:alice", scope: SEED_SCOPE };
    await refuseSeedAnswerCommit(pool);
    expect((await seed(key, owner)).status).toBeGreaterThanOrEqual(500);
    expect(native.map((checkpoint) => checkpoint.checkpoint_id)).toEqual(["sdk-1"]);
    expect((await pool.query("SELECT key FROM studio_write_keys WHERE key = $1", [key])).rows).toEqual([]);
    expect((await pool.query("SELECT status FROM studio_write_outcomes WHERE key = $1", [key])).rows).toEqual([{ status: 200 }]);
    await pool.query("DROP TRIGGER refuse_seed_answer ON studio_write_keys");

    // Only one trusted input changes at a time; the key, method, path and body stay identical.
    for (const [changed, caller] of [
      ["principal", { ...owner, actor: "user:bob" }],
      ["scope", { ...owner, scope: { ...SEED_SCOPE, workspace: "ws-b" } }]
    ] as const) {
      const refused = await seed(key, caller);
      expect(refused.status, `changed ${changed}`).toBe(422);
      expect(refused.json).not.toHaveProperty("id", thread.id);
      expect(refused.receiptId).toBeNull();
    }
    const recovered = await seed(key, owner);
    expect(recovered.status).toBe(200);
    expect(recovered.json).toMatchObject({ id: thread.id, entryId: ENTRY.id });
    expect(native).toHaveLength(1);
  });

  it("STUDIO-SEED-KEPT-STAMP: refuses the same keyed seed when only the authorization stamp changes", async () => {
    const { thread, native, pool, seed } = await serve(true);
    const key = "seed-kept-stamp";
    const owner = { actor: "user:alice", scope: SEED_SCOPE, stamp: { workspace: "ws-a" } };
    await refuseSeedAnswerCommit(pool);
    expect((await seed(key, owner)).status).toBeGreaterThanOrEqual(500);
    expect((await pool.query("SELECT key FROM studio_write_keys WHERE key = $1", [key])).rows).toEqual([]);
    expect((await pool.query("SELECT status FROM studio_write_outcomes WHERE key = $1", [key])).rows).toEqual([{ status: 200 }]);
    await pool.query("DROP TRIGGER refuse_seed_answer ON studio_write_keys");

    const refused = await seed(key, { ...owner, stamp: { workspace: "ws-b" } });
    expect(refused.status).toBe(422);
    expect(refused.json).toMatchObject({ error: { code: "idempotency_conflict" } });
    expect(refused.json).not.toHaveProperty("id", thread.id);
    expect(refused.receiptId).toBeNull();
    expect(refused.replayed).toBeNull();

    const recovered = await seed(key, owner);
    expect(recovered.status).toBe(200);
    expect(recovered.json).toMatchObject({ id: thread.id, entryId: ENTRY.id });
    expect(native.map((checkpoint) => checkpoint.checkpoint_id)).toEqual(["sdk-1"]);
  });
});
