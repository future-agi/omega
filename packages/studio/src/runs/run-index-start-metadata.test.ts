// A run's start metadata through the dev store's own run index (a real SQLite file, no server, no model): it is the
// metadata the run was started with. A resume's input replaces the stored input but not this record, and a run started
// before the record existed takes the metadata of its stored start when it is first resumed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioRunOwner, StudioRunStart } from "./run-index.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(at?: string): Promise<{ store: StudioDevStore; location: string }> {
  const dir = at === undefined ? await mkdtemp(path.join(tmpdir(), "omega-studio-start-metadata-")) : undefined;
  if (dir !== undefined) dirs.push(dir);
  const location = at ?? path.join(dir!, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  stores.push(store);
  return { store, location };
}

const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const start = (id: string, metadata?: Record<string, unknown>, extra: Partial<StudioRunStart> = {}): StudioRunStart => ({
  id, workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: id, createdAt: "2026-10-13T00:00:00.000Z",
  startedAt: "2026-10-13T00:00:00.100Z", workflow, input: { input: "hi", ...(metadata === undefined ? {} : { metadata }) } as StudioRunStart["input"],
  steps: [], checkpoints: [], ...extra
});
const owner = (attempt: string): StudioRunOwner => ({ pid: process.pid, server: "live-server", attempt });

describe("run index start metadata", () => {
  it("keeps the metadata a run started with when a resume starts it again with other metadata", async () => {
    const { store } = await open();
    store.index.start(start("a", { user: "a" }), owner("1"));
    store.index.start(start("a", { note: "x" }), owner("2"));
    expect(store.index.get("a")?.startMetadata).toEqual({ user: "a" });
  });

  it("gives a run started before the record existed the start metadata of its stored start when it is resumed", async () => {
    const { store } = await open();
    store.index.start(start("old", { user: "a" }), owner("1"));
    // The state an older file leaves: the row exists and the column is empty.
    (store.index as unknown as { db: { exec(sql: string): void } }).db.exec("UPDATE studio_runs SET start_metadata_json = NULL WHERE id = 'old'");
    expect(store.index.get("old")?.startMetadata).toBeUndefined();
    store.index.start(start("old", { note: "x" }, { startMetadata: { user: "a" } }), owner("2"));
    expect(store.index.get("old")?.startMetadata).toEqual({ user: "a" });
    store.index.start(start("old", { other: "y" }, { startMetadata: { user: "z" } }), owner("3"));
    expect(store.index.get("old")?.startMetadata).toEqual({ user: "a" });
  });

  it("opens the record on two stores of one file, each adding the column once", async () => {
    const first = await open();
    const second = await open(first.location);
    first.store.index.start(start("one", { user: "a" }), owner("1"));
    second.store.index.start(start("two", { user: "b" }), owner("2"));
    first.store.index.queue({ ...start("three", { user: "c" }) });
    expect(second.store.index.get("one")?.startMetadata).toEqual({ user: "a" });
    expect(first.store.index.get("two")?.startMetadata).toEqual({ user: "b" });
    expect(second.store.index.get("three")?.startMetadata).toEqual({ user: "c" });
  });

  it("adds the column to a file that has none, once, on the first write", async () => {
    const first = await open();
    (first.store.index as unknown as { db: { exec(sql: string): void } }).db.exec("ALTER TABLE studio_runs DROP COLUMN start_metadata_json");
    first.store.index.start(start("a", { user: "a" }), owner("1"));
    first.store.index.start(start("b", { user: "b" }), owner("2"));
    expect(first.store.index.get("a")?.startMetadata).toEqual({ user: "a" });
    expect(first.store.index.get("b")?.startMetadata).toEqual({ user: "b" });
  });
});
