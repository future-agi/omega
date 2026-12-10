// FileOmegaRuntimeAdapterRegistry: the first saves on a new instance whose registry file already exists.
//
// Every save first reads the file. When several first saves race, each one's read can finish after another
// save has already put its record in memory. A read that then replaced what the instance held with the
// file's content alone dropped that record: it was never written, yet its save still resolved. This file
// holds the registry's lock (as another process would) until every one of those reads has finished, so the
// outcome does not depend on how the reads interleave with the writes or on how loaded the machine is.

import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withFileLock } from "./file-lock.js";
import { FileOmegaRuntimeAdapterRegistry, createOmegaRuntimeAdapterInvocation } from "./runtime-adapters.js";

const reads = vi.hoisted(() => ({ path: undefined as string | undefined, inFlight: 0 }));

// Reads of the watched registry file are counted while they run; every read is the real one.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const countedReadFile = async (file: unknown, options?: unknown): Promise<unknown> => {
    const watched = reads.path !== undefined && String(file) === reads.path;
    if (watched) reads.inFlight += 1;
    try {
      return await actual.readFile(file as never, options as never);
    } finally {
      if (watched) reads.inFlight -= 1;
    }
  };
  return { ...actual, readFile: countedReadFile as typeof actual.readFile };
});

const dirs: string[] = [];
afterEach(async () => {
  reads.path = undefined;
  reads.inFlight = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const SAVES = 8;
const invocation = (id: string) =>
  createOmegaRuntimeAdapterInvocation({
    id,
    adapterId: "peer",
    operation: "workflow_run",
    objective: "Run the job.",
    status: "succeeded",
    startedAt: "2026-05-01T00:00:00.000Z",
    completedAt: "2026-05-01T00:00:01.000Z"
  });

describe("first saves on a new registry instance whose file already exists", () => {
  it("keep every record when they race: each save's record is on disk once all of them have resolved", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ra-first-"));
    dirs.push(dir);
    const file = path.join(dir, "ra.json");
    await new FileOmegaRuntimeAdapterRegistry(file).saveInvocation({ invocation: invocation("inv-seed"), source: "test" });

    // Another holder keeps the registry's lock, as another process would, so no write can start before
    // every first read below has finished.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => { markHeld = resolve; });
    const other = withFileLock(`${file}.lock`, async () => { markHeld(); await released; });
    await held;

    const ids = Array.from({ length: SAVES }, (_, n) => `inv-${n}`);
    reads.path = file;
    const registry = new FileOmegaRuntimeAdapterRegistry(file);
    // Each save starts its first read of the file here, before any of those reads has finished.
    const saves = Promise.allSettled(ids.map((id) => registry.saveInvocation({ invocation: invocation(id), source: "test" })));
    try {
      expect(reads.inFlight).toBeGreaterThan(0);
      // Wait for the real condition, not a sleep: each pass stats the file once (not a counted read), until no
      // read of the registry file is running. A read's caller has handled its result before the next pass.
      while (reads.inFlight > 0) await stat(file);
    } finally {
      release();
      await other;
    }

    const outcomes = await saves;
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    const reloaded = await new FileOmegaRuntimeAdapterRegistry(file).listInvocations({ adapterId: "peer" });
    expect(reloaded.map((record) => record.invocation.id).sort()).toEqual(["inv-seed", ...ids].sort());
  });
});
