/**
 * D2 + D3 REGRESSION TESTS — the file-backed memory WRITE PATH.
 *
 * Each test below fails on the pre-fix code. Reproduced before fixing:
 *
 *   D2  put() resolved with no importance; the record reached disk; the SAME instance recalled it; a FRESH
 *       instance recalled 0 (load() dropped it via isMemoryRecord); and ONE unrelated later write ERASED it
 *       from disk. Accept-then-erase, silent at every step.
 *   D3  two writers each put() and both resolved, but only the second's record was on disk — the first
 *       writer's taught fact was gone while its tool card said "done". Reproduced across two OS processes
 *       too, so it is not a same-pid artifact.
 *   D3b eight concurrent puts in ONE process: seven threw ENOENT (every writer raced the shared
 *       `${file}.${pid}.tmp` path) and the reporting was inverted in both directions.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { createMemoryRecord } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

async function scratchFile(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-memory-write-integrity-"));
  dirs.push(dir);
  return path.join(dir, name);
}

async function diskContents(filePath: string): Promise<string[]> {
  const raw = JSON.parse(await readFile(filePath, "utf8")) as { records?: { content: string }[] };
  return (raw.records ?? []).map((record) => record.content);
}

afterAll(async () => {
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("D2: the write path rejects exactly what the read path rejects", () => {
  // D2 RESIDUAL. `typeof NaN === "number"` satisfied the original guard, so the real read-path
  // predicate was never `typeof` — it is JSON. `JSON.stringify(NaN)` writes `null`, which
  // `isMemoryRecord` rejects on load, so the record is dropped and the next flush erases it: D2's
  // exact accept-then-erase signature, in D2's own field. Proven reachable through real code —
  // ContinualLearningEngine carried a NaN confidence past a `< minConfidence` gate (NaN makes any
  // comparison false) and through two Math.min/Math.max clamps that propagate NaN rather than
  // clamping it. Each case below fails on the pre-fix guard.
  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY]
  ])("refuses a non-finite importance (%s), which JSON cannot round-trip", async (label, importance) => {
    const file = await scratchFile(`d2-nonfinite-${label}.json`);
    const store = new FileMemoryStore(file, { encryption: false });

    await expect(
      store.put({
        scope: "workspace",
        workspaceId: "ws",
        content: `TAUGHT POLICY carried on ${label}`,
        tags: ["policy"],
        importance
      } as unknown as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">)
    ).rejects.toThrow(/importance must be finite/);

    await expect(readFile(file, "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("refuses a record missing importance instead of accepting it and erasing it later", async () => {
    const file = await scratchFile("d2.json");
    const store = new FileMemoryStore(file, { encryption: false });
    const taught = {
      scope: "workspace",
      workspaceId: "ws",
      content: "TAUGHT POLICY: vendor invoices are net-45",
      tags: ["policy"]
    } as unknown as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

    await expect(store.put(taught)).rejects.toThrow(/importance must be a number/);
    // Nothing was accepted, so nothing can be erased later. Pre-fix this file held the record and the
    // next unrelated write removed it.
    await expect(readFile(file, "utf8")).rejects.toThrow(/ENOENT/);

    // The error names the exact fields the loader would have rejected, so it is actionable.
    await expect(store.put(taught)).rejects.toThrow(/read path would reject/);
  });

  it("names every defective field rather than only the first", () => {
    expect(() =>
      createMemoryRecord({ scope: "workspace", content: 7, tags: "nope" } as unknown as Omit<
        MemoryRecord,
        "id" | "createdAt" | "updatedAt"
      >)
    ).toThrow(/content must be a string; tags must be an array; importance must be a number/);
  });

  it("still accepts and durably persists a well-formed record across a fresh instance", async () => {
    const file = await scratchFile("d2-control.json");
    await new FileMemoryStore(file, { encryption: false }).put({
      scope: "workspace",
      workspaceId: "ws",
      content: "TAUGHT POLICY: vendor invoices are net-45",
      tags: ["policy"],
      importance: 0.9
    });
    const fresh = new FileMemoryStore(file, { encryption: false });
    const hits = await fresh.search({ text: "vendor invoices", scopes: ["workspace"], workspaceId: "ws" });
    expect(hits).toHaveLength(1);
    // A later unrelated write must not disturb it.
    await fresh.put({ scope: "workspace", workspaceId: "ws", content: "an unrelated later note", tags: [], importance: 0.3 });
    expect(await diskContents(file)).toContain("TAUGHT POLICY: vendor invoices are net-45");
  });
});

describe("D3: a concurrent writer cannot erase a taught fact", () => {
  it("keeps BOTH facts when two store instances interleave their writes", async () => {
    const file = await scratchFile("d3.json");
    const a = new FileMemoryStore(file, { encryption: false });
    const b = new FileMemoryStore(file, { encryption: false });
    // Warm both instances so each holds a snapshot taken before the other's write. This is the exact
    // shape that produced the loss: pre-fix, B's flush serialized its stale snapshot over A's record.
    const warm = { text: "warm", scopes: ["workspace" as const], workspaceId: "ws" };
    await a.search(warm);
    await b.search(warm);

    await a.put({ scope: "workspace", workspaceId: "ws", content: "FACT A: our discount ceiling is 15%", tags: [], importance: 0.9 });
    await b.put({ scope: "workspace", workspaceId: "ws", content: "FACT B: our payment terms are net-45", tags: [], importance: 0.9 });

    const disk = await diskContents(file);
    expect(disk).toContain("FACT A: our discount ceiling is 15%");
    expect(disk).toContain("FACT B: our payment terms are net-45");
  });

  it("resolves every concurrent in-process write AND lands every record", async () => {
    const file = await scratchFile("d3b.json");
    const store = new FileMemoryStore(file, { encryption: false });
    await store.search({ text: "warm", scopes: ["workspace"], workspaceId: "ws" });

    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store
          .put({ scope: "workspace", workspaceId: "ws", content: `TAUGHT-${index}`, tags: [], importance: 0.9 })
          .then(() => "resolved" as const)
          .catch((error: Error) => `threw:${error.message}` as const)
      )
    );
    // Pre-fix: seven of eight threw ENOENT from the shared temp path.
    expect(outcomes.filter((outcome) => outcome !== "resolved")).toEqual([]);

    const disk = await diskContents(file);
    for (let index = 0; index < 8; index += 1) {
      expect(disk).toContain(`TAUGHT-${index}`);
    }
    // Reporting matches reality in BOTH directions: nothing resolved-but-absent, nothing threw-but-present.
    expect(disk).toHaveLength(8);
  });

  it("keeps both facts when two OS PROCESSES write concurrently", async () => {
    const file = await scratchFile("d3-cross-process.json");
    // A child process must import the BUILT module — `src/*.ts` is not loadable by bare node. Run
    // `pnpm --filter @omega/memory build` first; a stale dist makes this test meaningless, not green.
    const built = new URL("../dist/stores/memory.js", import.meta.url).href;
    const script = (fact: string): string =>
      [
        `import { FileMemoryStore } from ${JSON.stringify(built)};`,
        `const store = new FileMemoryStore(${JSON.stringify(file)}, { encryption: false });`,
        `await store.search({ text: "warm", scopes: ["workspace"], workspaceId: "ws" });`,
        `await new Promise((r) => setTimeout(r, 120));`,
        `await store.put({ scope: "workspace", workspaceId: "ws", content: ${JSON.stringify(fact)}, tags: [], importance: 0.9 });`
      ].join("\n");

    await Promise.all([
      execFileAsync(process.execPath, ["--input-type=module", "-e", script("FACT-FROM-PROCESS-1")]),
      execFileAsync(process.execPath, ["--input-type=module", "-e", script("FACT-FROM-PROCESS-2")])
    ]);

    const disk = await diskContents(file);
    expect(disk).toContain("FACT-FROM-PROCESS-1");
    expect(disk).toContain("FACT-FROM-PROCESS-2");
  }, 60_000);

  it("does not resurrect a deleted record when merging another writer's document", async () => {
    const file = await scratchFile("d3-forget.json");
    const owner = new FileMemoryStore(file, { encryption: false });
    const stored = await owner.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "FORGET ME: stale policy",
      tags: [],
      importance: 0.9
    });
    // A second instance writes after loading a snapshot that still contains the record.
    const other = new FileMemoryStore(file, { encryption: false });
    await other.search({ text: "warm", scopes: ["workspace"], workspaceId: "ws" });

    expect(await owner.delete(stored.id)).toBe(true);
    await other.put({ scope: "workspace", workspaceId: "ws", content: "a later unrelated note", tags: [], importance: 0.3 });

    const disk = await diskContents(file);
    expect(disk).toContain("a later unrelated note");
    expect(disk).not.toContain("FORGET ME: stale policy");
  });
});
