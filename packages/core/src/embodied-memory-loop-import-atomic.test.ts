/**
 * A loop import is all or nothing: a tombstone that is not well formed rejects the whole state, and the loop
 * keeps its live entries, tombstones, consolidation time and episode index as they were.
 */
import { describe, expect, it } from "vitest";
import { EmbodiedMemoryLoop, type EmbodiedMemoryLoopState } from "./embodied-memory-loop.js";

const START = Date.parse("2026-01-01T00:00:00.000Z");

async function loopWith(contents: readonly string[]): Promise<EmbodiedMemoryLoop> {
  const now = (): number => START;
  const loop = new EmbodiedMemoryLoop({ now, lifecycle: { now, backend: { now } } } as ConstructorParameters<typeof EmbodiedMemoryLoop>[0]);
  for (const content of contents) await loop.remember({ content, tags: ["synthetic"], importance: 0.5 });
  return loop;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("EmbodiedMemoryLoop.import is all or nothing", () => {
  const corruptions: ReadonlyArray<readonly [string, (state: Record<string, any>) => void]> = [
    ["a tag that is a number", (state) => { state.record.tags = [7]; }],
    ["a strength that is not finite", (state) => { state.strength = null; }],
    ["a tier that is not a tier", (state) => { state.tier = "procedural"; }]
  ];
  for (const [name, corrupt] of corruptions) {
    it(`a tombstone with ${name} leaves the loop as it was`, async () => {
      const source = await loopWith(["synthetic source note one", "synthetic source note two"]);
      const saved = clone(source.export()) as EmbodiedMemoryLoopState & { lastConsolidatedAt: number };
      const donor = saved.backendState.entries[0]!;
      const tombstoneState = clone(donor) as unknown as Record<string, any>;
      tombstoneState.record.id = "tombstoned-synthetic";
      corrupt(tombstoneState);
      saved.tombstones = [{ state: tombstoneState as never, tombstonedAt: START, reason: "synthetic" }];
      saved.lastConsolidatedAt = START + 99;

      const target = await loopWith(["synthetic target note"]);
      const before = JSON.stringify(target.export());
      expect(() => target.import(saved)).toThrow(TypeError);
      expect(JSON.stringify(target.export())).toBe(before);
    });
  }

  it("a malformed tombstone for a record the same state holds live is skipped, as importTombstones skips it", async () => {
    const source = await loopWith(["synthetic source note one"]);
    const saved = clone(source.export()) as EmbodiedMemoryLoopState;
    const tombstoneState = clone(saved.backendState.entries[0]!) as unknown as Record<string, any>;
    tombstoneState.record.tags = [7];
    saved.tombstones = [{ state: tombstoneState as never, tombstonedAt: START, reason: "synthetic" }];
    const target = await loopWith(["synthetic target note"]);
    target.import(saved);
    expect(target.export().backendState.entries.map((entry) => entry.record.content)).toEqual(["synthetic source note one"]);
    expect(target.export().tombstones).toEqual([]);
  });
});
