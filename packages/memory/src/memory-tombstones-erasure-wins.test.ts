import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const SECRET = "ERASED-CANARY-OTTER-9921";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("erasure wins over a restore that waits on the file lock (file store)", () => {
  it("a restore queued behind the lock does not bring an erased record back", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-erasure-wins-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file);
    const parked = await store.put({ scope: "workspace", workspaceId: "w", content: `${SECRET} parked by eviction`, tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });
    await store.tombstone(parked.id, { reason: "decay-eviction" });

    // Hold the restore at its first write (the wait for the file lock); every later write goes straight through.
    const internals = store as unknown as { flush: (apply: () => void, options?: object) => Promise<void> };
    const real = internals.flush;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    internals.flush = function (this: unknown, apply, options) {
      if (!held) { held = true; return gate.then(() => real.call(store, apply, options)); }
      return real.call(store, apply, options);
    };

    const restoring = store.restore(parked.id);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the restore has read the sidecar and now waits
    const receipt = await verifiablyDeleteMemory(store, parked.id, { verifyAttempts: 1 });
    expect(receipt).toMatchObject({ found: true, deleted: true, verified: true, tombstonesErased: 1 });
    release();

    expect(await restoring).toBeUndefined();
    expect((await store.list()).map((record) => record.id)).not.toContain(parked.id);
    expect(await readFile(file, "utf8")).not.toContain(SECRET);
    const reopened = new FileMemoryStore(file);
    expect((await reopened.list()).map((record) => record.id)).not.toContain(parked.id);
    expect(JSON.stringify(await reopened.listOperations())).not.toContain(SECRET);
    expect(await reopened.listTombstones()).toEqual([]);
  });
});
