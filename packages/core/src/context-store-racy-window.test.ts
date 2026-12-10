// The file stores' 2 s racy window (readContextStoreFileIfChanged, CONTEXT_STORE_RACY_MS): a file that changed
// less than 2 s before a read gets no signature, so a rewrite in the same clock tick, with the same size and a
// reused inode, is still read on the next call. A coarse file-system clock is simulated by a statSync that
// gives every write of the store's file the same device, inode, size and times; the file's bytes are real.
// Control: outside the window the same signature is trusted and the file is not read again, so the re-read
// in the first case is the window's work and nothing else's.
// Deterministic: temp-dir files, scripted records; no network.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const clock = vi.hoisted(() => ({ coarse: undefined as undefined | { readonly path: string; readonly changedAtMs: number } }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    const real = actual.statSync(...args);
    const coarse = clock.coarse;
    if (coarse === undefined || real === undefined || String(args[0]) !== coarse.path) return real;
    // Every write of this file stats the same: a coarse clock tick and an inode the file system reused.
    const ms = BigInt(coarse.changedAtMs);
    return Object.assign(Object.create(Object.getPrototypeOf(real) as object) as object, real, {
      dev: 1n, ino: 7n, size: 4096n, mtimeNs: ms * 1_000_000n, ctimeNs: ms * 1_000_000n, mtimeMs: ms, ctimeMs: ms
    });
  }) as typeof actual.statSync;
  return { ...actual, statSync, default: { ...actual, statSync } };
});

const { FileContextVersionRegistry } = await import("./contexts.js");
const { agent } = await import("./framework.js");
const { buildContextPack } = await import("./index.js");

type Registry = InstanceType<typeof FileContextVersionRegistry>;
const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [] });

/** Captures a context record of run `runId` through a fresh registry instance, as another process would. */
async function captureElsewhere(file: string, runId: string): Promise<void> {
  await new FileContextVersionRegistry(file).capture({
    pack: buildContextPack([], { query: runId }),
    agent: support.spec,
    context: { runId, traceId: `trace_${runId}`, agent: support.spec, sessionId: "session_racy" },
    source: "manual"
  });
}

async function runIds(registry: Registry): Promise<string[]> {
  return (await registry.list()).map((record) => record.runId ?? "").sort();
}

describe("a file store's racy window", () => {
  afterEach(() => {
    clock.coarse = undefined;
  });

  it("a rewrite within 2 s of the holder's read, with the same stat signature, is read on its next call", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "omega-racy-window-")), "contexts.json");
    await captureElsewhere(file, "run_first");
    clock.coarse = { path: file, changedAtMs: Date.now() };
    const holder = new FileContextVersionRegistry(file);
    expect(await runIds(holder)).toEqual(["run_first"]);
    // Another instance (another process, as the CLI is) writes in the same tick: the stat signature does not change.
    await captureElsewhere(file, "run_second");
    expect(await runIds(holder)).toEqual(["run_first", "run_second"]);
  });

  it("control: outside the window an unchanged signature is trusted, so the holder keeps the copy it read", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "omega-racy-window-")), "contexts.json");
    await captureElsewhere(file, "run_first");
    clock.coarse = { path: file, changedAtMs: Date.now() - 60_000 };
    const holder = new FileContextVersionRegistry(file);
    expect(await runIds(holder)).toEqual(["run_first"]);
    await captureElsewhere(file, "run_second");
    expect(await runIds(holder)).toEqual(["run_first"]);
    // A store that has no signature yet reads the file, so the write did land.
    expect(await runIds(new FileContextVersionRegistry(file))).toEqual(["run_first", "run_second"]);
  });
});
