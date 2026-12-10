import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runMemoryMaintenanceIfDue } from "./memory-maintenance.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const DAY = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const at = (ms: number) => ({ now: () => new Date(ms).toISOString() });
const REAL = Date.parse("2026-11-21T00:00:00.000Z");

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return new InMemoryMemoryStore();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-future-stamp-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}

describe.each(["in-memory", "file"] as const)("a sweep stamp in the future does not stop the sweeps (%s)", (kind) => {
  it("a stamp written by a clock a year ahead is treated as absent and rewritten", async () => {
    const store = await open(kind);
    expect(await runMemoryMaintenanceIfDue(store, at(REAL + 365 * DAY))).toMatchObject({ ran: true });
    expect(await runMemoryMaintenanceIfDue(store, at(REAL))).toMatchObject({ ran: true }); // the stamp is in the future: absent
    expect(await runMemoryMaintenanceIfDue(store, at(REAL + 1000))).toEqual({ ran: false, reason: "not_due" }); // rewritten to REAL
    expect(await runMemoryMaintenanceIfDue(store, at(REAL + 2 * DAY))).toMatchObject({ ran: true });
  });

  it("a stamp a few minutes ahead (clock skew) still counts", async () => {
    const store = await open(kind);
    expect(await runMemoryMaintenanceIfDue(store, at(REAL + 2 * 60 * 1000))).toMatchObject({ ran: true });
    expect(await runMemoryMaintenanceIfDue(store, at(REAL))).toEqual({ ran: false, reason: "not_due" });
  });
});
