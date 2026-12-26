import type { JsonObject } from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AT, checkpoint, owner, snapshot, started } from "../../fixtures/run-store-contract-support.js";
import { postgresAdmin, type PostgresClient, type PostgresPool, type PostgresRows } from "./postgres-connection.js";
import { PostgresStudioRunIndexStore } from "./postgres-run-index.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import type { StudioRunProgress } from "./run-index.js";

const id = "checkpoint-run";
const attemptOwner = owner("checkpoint-attempt");
const at = "2026-11-18T00:00:05.000Z";
const next = { ...checkpoint("c2"), superstep: 2, createdAt: at };
const event: JsonObject = { kind: "workflow.checkpointed", timestamp: at, workflowRunId: id, checkpoint: { id: next.id } };
const progress: StudioRunProgress = {
  steps: [{ nodeId: "input", kind: "input", status: "succeeded", superstep: 1, startedAt: AT, endedAt: at, input: {}, output: { value: "kept" } }],
  checkpoints: [checkpoint("c1"), next], at
};

const begin = "BEGIN ISOLATION LEVEL READ COMMITTED";
const logLock = "SELECT pg_advisory_xact_lock(hashtext($1))";
const ownerFence = "SELECT 1 FROM studio_runs WHERE id = $1 AND owner_attempt = $2 AND owner_runtime IS NOT DISTINCT FROM $3 FOR UPDATE";
const insertEvent = "INSERT INTO studio_run_events (run_id, seq, kind, event_json) SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3 FROM studio_run_events WHERE run_id = $1 RETURNING seq";
const updateIndex = "UPDATE studio_runs SET last_checkpoint_id = $1, steps_json = $2, checkpoints_json = $3, updated_at = $4 WHERE id = $5 AND owner_attempt = $6 AND owner_runtime IS NOT DISTINCT FROM $7 RETURNING EXISTS (SELECT 1 FROM studio_run_checkpoints AS c WHERE c.run_id = studio_runs.id) AS has_checkpoint_rows";
const normalize = (text: string) => text.trim().replace(/\s+/gu, " ");

function fakeStore(failIndex = false, ownsRuntime = true) {
  const client = {
    query: vi.fn(async (text: string, _values?: readonly unknown[]): Promise<PostgresRows> => {
      switch (normalize(text)) {
        case begin: case logLock: case "COMMIT": case "ROLLBACK": return { rows: [], rowCount: 0 };
        case ownerFence: return ownsRuntime ? { rows: [{ found: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
        case insertEvent: return { rows: [{ seq: 7 }], rowCount: 1 };
        case updateIndex:
          if (failIndex) throw Object.assign(new Error("checkpoint check constraint failed"), { code: "23514" });
          return { rows: [], rowCount: 1 };
        default: throw new Error(`Unexpected client statement: ${text}`);
      }
    }),
    release: vi.fn(),
    on: vi.fn(),
    off: vi.fn()
  } satisfies PostgresClient;
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async () => { throw new Error("Checkpoint writes must not use pool.query"); }),
    end: vi.fn(async () => undefined),
    on: vi.fn()
  } satisfies PostgresPool;

  function expectTransaction(end: "COMMIT" | "ROLLBACK") {
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
    expect(client.query.mock.calls.map(([text, values]) => [normalize(text), values ?? []])).toEqual([
      [begin, []],
      [logLock, [`omega-studio-run-events:${id}`]],
      [ownerFence, [id, attemptOwner.attempt, null]],
      ...(ownsRuntime ? [
        [insertEvent, [id, event.kind, JSON.stringify(event)]],
        [updateIndex, [next.id, JSON.stringify(progress.steps), JSON.stringify(progress.checkpoints), at, id, attemptOwner.attempt, null]]
      ] : []),
      [end, []]
    ]);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(false);
  }

  return { index: new PostgresStudioRunIndexStore(pool), expectTransaction };
}

describe("Postgres checkpointed event writes", () => {
  it("commits the event and its index progress on one client and returns the event sequence", async () => {
    const { index, expectTransaction } = fakeStore();
    await expect(index.appendCheckpoint(id, attemptOwner, event, progress)).resolves.toBe(7);
    expectTransaction("COMMIT");
  });

  it("rejects the wrong owner runtime at the event fence before appending", async () => {
    const { index, expectTransaction } = fakeStore(false, false);
    await expect(index.appendCheckpoint(id, attemptOwner, event, progress)).rejects.toMatchObject({ name: "StudioRunOwnershipLost" });
    expectTransaction("ROLLBACK");
  });

  it("rolls back the event on the same client if the checkpoint update fails", async () => {
    const { index, expectTransaction } = fakeStore(true);
    await expect(index.appendCheckpoint(id, attemptOwner, event, progress)).rejects.toMatchObject({
      name: "PostgresStudioRunStoreError", sqlState: "23514"
    });
    expectTransaction("ROLLBACK");
  });
});

/** The opt-in fixture is local only; do not resolve hostnames or fall back to another URL. */
function localTestUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === "postgres:" || url.protocol === "postgresql:") &&
        (url.hostname === "127.0.0.1" || url.hostname === "[::1]")) return value;
  } catch { /* Missing or invalid test URL: skip. */ }
  return undefined;
}

const url = localTestUrl(process.env.OMEGA_TEST_POSTGRES_URL);
describe.skipIf(url === undefined)("Postgres checkpointed event writes (loopback OMEGA_TEST_POSTGRES_URL)", () => {
  const schema = `omega_checkpoint_event_write_${String(process.pid)}`;
  afterAll(async () => { await dropPostgresStudioRunStoreSchema(url!, schema); });

  it("leaves the existing log and checkpoint unchanged when the database rejects the index update", async () => {
    const store = await createPostgresStudioRunStore(url!, { schema });
    try {
      await store.index.start(started(id), attemptOwner);
      expect(await store.events.append(id, attemptOwner.attempt, { kind: "workflow.started" })).toBe(1);
      const before = await snapshot(store, id);
      expect(before.entry?.lastCheckpointId).toBe("c1");
      await postgresAdmin(url!, `ALTER TABLE "${schema}".studio_runs ADD CONSTRAINT refuse_next_checkpoint CHECK (last_checkpoint_id IS DISTINCT FROM 'c2')`,
        "install the checkpoint test constraint");

      await expect(store.index.appendCheckpoint(id, attemptOwner, event, progress)).rejects.toMatchObject({
        name: "PostgresStudioRunStoreError", sqlState: "23514"
      });
      expect(await snapshot(store, id)).toEqual(before);
    } finally {
      await store.close();
    }
  });
});
