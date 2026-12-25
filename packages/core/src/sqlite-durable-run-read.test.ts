import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteDurableRunStore, type AgentSpec, type DurableRunRecord } from "./index.js";

// A durable run read from SQLite is parsed once from its payload. These pin what the read returns:
// the caller signal stays out, nested data comes back whole, each read owns its objects, and the
// liveness column wins over the payload's updatedAt.

const agent: AgentSpec = {
  id: "sqlite-durable-read-agent",
  name: "SQLite Durable Read Agent",
  instructions: "Complete durable work.",
  model: "echo",
};

const dirs: string[] = [];
const stores: SqliteDurableRunStore[] = [];

async function openStore(): Promise<{ store: SqliteDurableRunStore; dbPath: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-durable-read-"));
  dirs.push(dir);
  const dbPath = path.join(dir, "runs.sqlite");
  const store = await SqliteDurableRunStore.open(dbPath);
  stores.push(store);
  return { store, dbPath };
}

afterEach(async () => {
  while (stores.length > 0) {
    try {
      stores.pop()?.close();
    } catch {
      // already closed by the test
    }
  }
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function nestedRun(store: SqliteDurableRunStore): Promise<DurableRunRecord> {
  const created = await store.create({
    agent,
    input: {
      input: "Summarise the build failures.",
      metadata: { channel: "nightly", tags: ["ci", "lint"] },
    },
    metadata: { source: "test", owner: { team: "release", oncall: ["a", "b"] } },
  });
  const startedAt = new Date().toISOString();
  await store.update(created.id, { status: "running", startedAt });
  return store.checkpoint(created.id, {
    status: "running",
    reason: "step one done",
    metadata: {
      step: 1,
      detail: { files: ["a.ts", "b.ts"], counts: { failed: 2, passed: 40 }, note: null },
    },
  });
}

describe("SqliteDurableRunStore reads", () => {
  it("returns nested records deep-equal to what the writes returned, from get and list", async () => {
    const { store } = await openStore();
    const written = await nestedRun(store);
    expect(await store.get(written.id)).toEqual(written);
    expect(await store.list()).toEqual([written]);
    expect(await store.list("running")).toEqual([written]);
  });

  it("gives every read its own objects, so changing one read leaves the next unchanged", async () => {
    const { store } = await openStore();
    const written = await nestedRun(store);
    const first = await store.get(written.id);
    const second = await store.get(written.id);
    expect(first).not.toBe(second);
    expect(first!.checkpoints[0]!.metadata).not.toBe(second!.checkpoints[0]!.metadata);
    (first!.metadata as Record<string, unknown>)["source"] = "changed";
    (first!.checkpoints[0]!.metadata!["detail"] as Record<string, unknown>)["note"] = "changed";
    (first!.checkpoints as DurableRunRecord["checkpoints"][number][]).push({
      ...first!.checkpoints[0]!,
      id: "extra",
    });
    expect(await store.get(written.id)).toEqual(written);
    const [listed] = await store.list();
    expect(listed).toEqual(written);
  });

  it("drops a caller signal found in a stored payload", async () => {
    const { store, dbPath } = await openStore();
    const written = await nestedRun(store);
    const raw = new DatabaseSync(dbPath);
    try {
      const row = raw
        .prepare("SELECT payload_json FROM omega_durable_runs WHERE id = ?")
        .get(written.id) as { payload_json: string };
      const payload = JSON.parse(row.payload_json) as DurableRunRecord & {
        input: Record<string, unknown>;
      };
      payload.input["signal"] = {};
      raw
        .prepare("UPDATE omega_durable_runs SET payload_json = ? WHERE id = ?")
        .run(JSON.stringify(payload), written.id);
    } finally {
      raw.close();
    }
    const read = await store.get(written.id);
    expect(Object.hasOwn(read!.input, "signal")).toBe(false);
    expect(read).toEqual(written);
    const [listed] = await store.list();
    expect(Object.hasOwn(listed!.input, "signal")).toBe(false);
  });

  it("reports the liveness column as updatedAt after a heartbeat, leaving the payload as written", async () => {
    const { store, dbPath } = await openStore();
    const written = await nestedRun(store);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const beat = await store.heartbeat(written.id, written.startedAt);
    expect(beat.updatedAt > written.updatedAt).toBe(true);
    expect(await store.get(written.id)).toEqual({ ...written, updatedAt: beat.updatedAt });
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = raw
        .prepare("SELECT payload_json, updated_at FROM omega_durable_runs WHERE id = ?")
        .get(written.id) as { payload_json: string; updated_at: string };
      expect(row.updated_at).toBe(beat.updatedAt);
      expect((JSON.parse(row.payload_json) as DurableRunRecord).updatedAt).toBe(written.updatedAt);
    } finally {
      raw.close();
    }
  });
});
