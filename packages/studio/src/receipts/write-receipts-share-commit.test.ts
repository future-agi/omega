// A keyed share or unshare on a run store URL and its commit (write-receipts.ts SEPARATE_COMMITS). The share table is local
// SQLite, outside the run store, so a share written inside the keyed write's run store transaction outlived that transaction's
// rollback: a live share whose token nobody received, and a key that was gone, so a retry was refused 409 share_exists. The
// write goes through receipted() on a real StudioDevStore (its share table, controls and audit file in a temporary directory)
// marked as on a run store URL whose write keys are an in-memory fake that can refuse its COMMIT or fail to store an answer.
// The route is a synthetic shareRun/unshareRun over the real share store (studioRunShares): the real handlers need a finished
// run's trace tree and the whole server state. No Postgres; write-receipts-share-commit.postgres.test.ts is the real store.
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createId, type JsonValue } from "@omega/core";
import { STUDIO_RECEIPT_HEADER, STUDIO_RUN_SHARE_PROTOCOL, STUDIO_RUN_SHARE_URL_PREFIX, StudioProtocolError } from "@omega/studio-protocol";
import { openStudioControls } from "../interrupts/controls.js";
import type { StudioWriteReservation } from "../idempotency/write-keys.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { newShareToken, shareTokenHash, studioRunShares } from "../shares/share-store.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StagedReceipt } from "./receipt-log.js";
import { receipted } from "./write-receipts.js";

const RUN = "run-share-commit";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/**
 * Write keys as a run store keeps them, in memory: `transact` restores the keys and staged receipts it found when its body throws
 * or when `refuseCommit` refuses its COMMIT (after the body ran); `failComplete` makes that many answers fail to be stored.
 */
function fakeWriteKeys() {
  type Row = { fingerprint: string; done?: { status: number; body: JsonValue; receiptId: string | null } };
  let keys = new Map<string, Row>(), staged: StagedReceipt[] = [];
  const control = { refuseCommit: 0, failComplete: 0 };
  const writeKeys = {
    begin: vi.fn(async (key: string, fingerprint: string) => {
      const row = keys.get(key);
      if (row?.done !== undefined) return { kind: "replay" as const, status: row.done.status, body: row.done.body, receiptId: row.done.receiptId };
      keys.set(key, { fingerprint });
      return { kind: "new" as const, reservation: { key, fingerprint, createdAt: new Date().toISOString() } };
    }),
    renew: vi.fn(async () => true),
    complete: vi.fn(async (reservation: StudioWriteReservation, status: number, body: JsonValue, receiptId: string | null) => {
      if (control.failComplete > 0) { control.failComplete -= 1; throw new Error("the answer was not stored"); }
      keys.set(reservation.key, { fingerprint: reservation.fingerprint, done: { status, body, receiptId } });
    }),
    abandon: vi.fn(async (reservation: StudioWriteReservation) => { keys.delete(reservation.key); }),
    transact: vi.fn(async <T>(body: () => Promise<T>): Promise<T> => {
      const keptKeys = new Map(keys), keptStaged = [...staged];
      const rollBack = () => { keys = keptKeys; staged = keptStaged; };
      let result: T;
      try { result = await body(); } catch (error) { rollBack(); throw error; }
      if (control.refuseCommit > 0) { control.refuseCommit -= 1; rollBack(); throw new Error("COMMIT refused"); }
      return result;
    }),
    stageReceipt: vi.fn(async (receipt: StagedReceipt) => { staged.push(receipt); }),
    deliverReceipts: vi.fn(async (deliver: (receipt: StagedReceipt) => Promise<void>, only?: { readonly ids?: readonly string[] }) => {
      const taken = staged.filter((receipt) => only?.ids === undefined || only.ids.includes(receipt.id));
      for (const receipt of taken) await deliver(receipt);
      staged = staged.filter((receipt) => !taken.includes(receipt));
      return taken.length;
    })
  };
  return { writeKeys, control, stored: (key: string) => keys.get(key)?.done };
}

/** A real local store and controls, seen by receipted() as a store on a run store URL whose keys are the fake. */
async function open() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-share-commit-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const controls = await openStudioControls(devStore);
  cleanups.push(() => { controls.close(); devStore.close(); });
  const fake = fakeWriteKeys();
  const external = Object.create(devStore, {
    runStoreExternal: { value: true },
    records: { value: { ...devStore.records, writeKeys: fake.writeKeys } }
  }) as StudioDevStore;
  const shares = studioRunShares(devStore);
  const liveIds = () => shares.page(RUN, new Date().toISOString(), { limit: 100 }).items.map((row) => row.id);
  return { devStore, state: { maxBodyBytes: 1_000_000, devStore: external, controls }, shares, liveIds, ...fake };
}
type F = Awaited<ReturnType<typeof open>>;

/** As shares/routes.ts share(): one live share per run unless rotated, its token shown once, in the 201 answer. */
const shareRoute = (f: F): StudioRoute => ({
  method: "POST", path: "/studio/v1/runs/{runId}/share", group: "api", operationId: "shareRun",
  handle: async (context: StudioRouteContext) => {
    const now = new Date(), token = newShareToken();
    const row = { id: createId("share"), runId: RUN, threadId: null, tokenSha256: shareTokenHash(token), createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), actor: "local", snapshot: "{}" };
    if (f.shares.create(row, false) === "exists") throw new StudioProtocolError("share_exists", "This run already has a live share link.", 409);
    context.reply.json(201, { protocol: STUDIO_RUN_SHARE_PROTOCOL,
      share: { id: row.id, runId: RUN, url: `${STUDIO_RUN_SHARE_URL_PREFIX}${token}`, token, expiresAt: row.expiresAt, createdAt: row.createdAt, actor: "local" } });
  }
}) as StudioRoute;

/** As shares/routes.ts unshare(): revokes the run's live shares, 404 when there are none. */
const unshareRoute = (f: F): StudioRoute => ({
  method: "DELETE", path: "/studio/v1/runs/{runId}/share", group: "api", operationId: "unshareRun",
  handle: async (context: StudioRouteContext) => {
    if (f.shares.revokeRun(RUN, new Date().toISOString()) === 0) throw new StudioProtocolError("not_found", `run ${RUN} has no active share`, 404);
    context.reply.json(200, { protocol: STUDIO_RUN_SHARE_PROTOCOL, runId: RUN, revoked: true });
  }
}) as StudioRoute;

/** One keyed request; what its caller was sent (status 0 and the error when the write failed with no answer). */
async function call(f: F, route: StudioRoute, key: string) {
  const req = Object.assign(Readable.from([Buffer.from(route.method === "POST" ? "{}" : "")]), {
    headers: { "idempotency-key": key, "content-type": "application/json" }, rawHeaders: [], method: route.method, url: `/studio/v1/runs/${RUN}/share`
  }) as unknown as IncomingMessage;
  const res = { headersSent: false, setHeader: vi.fn(), getHeader: vi.fn(() => undefined) } as unknown as ServerResponse;
  const reply = { res, json: vi.fn(), head: vi.fn(), html: vi.fn(), error: vi.fn(), stream: vi.fn(() => res), redact: {} };
  const context = { state: f.state, url: new URL(`http://127.0.0.1/studio/v1/runs/${RUN}/share`), params: { runId: RUN }, req, res, reply } as unknown as StudioRouteContext;
  let error: unknown;
  try { await receipted(route, context); } catch (caught) { error = caught; }
  const sent = reply.json.mock.calls as Array<[number, { share?: { id: string; token: string | null } } & Record<string, unknown>, Record<string, string> | undefined]>;
  const status = sent.at(-1)?.[0] ?? (error instanceof StudioProtocolError ? error.status : 0);
  return { sent, status, answer: sent.at(-1), error };
}
/** The shares whose token a caller was sent. */
const delivered = (...calls: Array<Awaited<ReturnType<typeof call>>>) =>
  calls.flatMap((made) => made.sent.map(([, value]) => value.share).filter((shown) => typeof shown?.token === "string").map((shown) => shown!.id));

describe("a keyed share on a run store URL commits its share on its own", () => {
  // This and the unshare test below refuse the run store transaction's COMMIT: they fail while share and unshare run inside it,
  // and pass once those writes keep their own commits (SEPARATE_COMMITS), which do not use the transaction. The test after
  // this one fails the stored answer on the separate-commit path itself.
  it("A-SHARE-WHOSE-KEYED-TRANSACTION-ROLLS-BACK-LEAVES-NO-ORPHAN-LIVE-SHARE", async () => {
    const f = await open();
    f.control.refuseCommit = 1;
    const first = await call(f, shareRoute(f), "key-share-refused");
    // Every live share is one whose token its caller holds: none was made behind a refused answer.
    for (const id of f.liveIds()) expect(delivered(first)).toContain(id);
    const retried = await call(f, shareRoute(f), "key-share-refused");
    expect(retried.status).toBe(201);
    for (const id of f.liveIds()) expect(delivered(first, retried)).toContain(id);
    expect(f.liveIds()).toHaveLength(1);
  });

  it("A-SHARE-WHOSE-KEYED-ANSWER-IS-NOT-STORED-IS-REVOKED", async () => {
    const f = await open();
    f.control.failComplete = 1;
    const first = await call(f, shareRoute(f), "key-share-unstored");
    expect(first.error).toBeInstanceOf(Error);
    expect(first.sent).toEqual([]);
    expect(f.liveIds()).toEqual([]);
    // The key was abandoned: the retry shares again, and its share is the only live one.
    const retried = await call(f, shareRoute(f), "key-share-unstored");
    expect(retried.status).toBe(201);
    expect(f.liveIds()).toEqual(delivered(retried));
  });

  it("AN-UNSHARE-WHOSE-KEYED-TRANSACTION-ROLLS-BACK-IS-ANSWERED-ON-RETRY-NOT-404", async () => {
    const f = await open();
    const made = await call(f, shareRoute(f), "key-share-before-unshare");
    expect(made.status).toBe(201);
    f.control.refuseCommit = 1;
    await call(f, unshareRoute(f), "key-unshare-refused");
    // The revoke is kept whatever the run store does: the caller who asked for it, retrying with the key, is told it was done.
    expect(f.liveIds()).toEqual([]);
    const retried = await call(f, unshareRoute(f), "key-unshare-refused");
    expect(retried.status).toBe(200);
    expect(retried.answer?.[1]).toMatchObject({ runId: RUN, revoked: true });
  });

  it("(guard) a keyed share that succeeds answers 201 with its token once and keeps the answer without it", async () => {
    const f = await open();
    const first = await call(f, shareRoute(f), "key-share-ok");
    expect(first.error).toBeUndefined();
    expect(first.sent).toHaveLength(1);
    expect(first.status).toBe(201);
    const shown = first.answer![1].share!;
    expect(shown.token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(f.liveIds()).toEqual([shown.id]);
    const receiptId = first.answer![2]?.[STUDIO_RECEIPT_HEADER];
    expect(typeof receiptId).toBe("string");
    expect(f.stored("key-share-ok")).toEqual({
      status: 201, receiptId, body: { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...shown, token: null, url: null } }
    });
    const replayed = await call(f, shareRoute(f), "key-share-ok");
    expect(replayed.status).toBe(201);
    expect(replayed.answer?.[1].share).toMatchObject({ id: shown.id, token: null, url: null });
    expect(replayed.answer?.[2]).toMatchObject({ "idempotent-replayed": "true", [STUDIO_RECEIPT_HEADER]: receiptId });
    expect(f.liveIds()).toEqual([shown.id]);
  });
});
