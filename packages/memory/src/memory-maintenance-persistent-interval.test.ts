import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runMemoryMaintenanceIfDue } from "./memory-maintenance.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const DAY = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const operational = { omegaRetentionClass: "operational" } as const;

describe("the automatic sweep is once per interval per STORE, and bounded", () => {
  it("two store objects on one file sweep once per interval", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sweep-interval-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const first = new FileMemoryStore(file);
    const second = new FileMemoryStore(file);
    const t0 = Date.parse("2026-06-01T00:00:00.000Z");
    expect(await runMemoryMaintenanceIfDue(first, { now: () => new Date(t0).toISOString() })).toMatchObject({ ran: true });
    expect(await runMemoryMaintenanceIfDue(second, { now: () => new Date(t0 + 1000).toISOString() })).toEqual({ ran: false, reason: "not_due" });
    expect(await runMemoryMaintenanceIfDue(new FileMemoryStore(file), { now: () => new Date(t0 + 2 * DAY).toISOString() })).toMatchObject({ ran: true });
  });

  it("evicts at most 200 records per automatic sweep by default", async () => {
    const store = new InMemoryMemoryStore();
    let newest = "";
    for (let i = 0; i < 205; i += 1) newest = (await store.put({ scope: "workspace", workspaceId: "w", content: `stale ${i}`, tags: [], importance: 0.5, metadata: operational })).updatedAt;
    const result = await runMemoryMaintenanceIfDue(store, { now: () => new Date(Date.parse(newest) + 60 * DAY).toISOString() });
    expect(result).toMatchObject({ ran: true });
    if (result.ran) expect(result.result.eviction.evicted).toHaveLength(200);
    expect(await store.list()).toHaveLength(5);
  });
});
