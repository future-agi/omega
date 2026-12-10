import { describe, expect, it } from "vitest";
import { createWiredBench } from "./adapters/index.js";
import { BENCH_REGISTRY, benchListStatusNote, wiredBenches } from "./registry.js";

/**
 * True status: a `planned` bench says so in neutral words wherever it shows, and the
 * behaviour matches the status: a wired bench builds an adapter, a planned one is refused with a reason that names its
 * status, and `bench list` says what the two words mean.
 */
const PLANNING = /\byet\b|coming soon|roadmap|later|follow-up|\bsoon\b/iu;

describe("true status: agent-harness benches state their status, and run only when wired", () => {
  it("every planned bench is refused, and the refusal says it is planned with no adapter in this release", () => {
    const planned = BENCH_REGISTRY.filter((entry) => entry.status === "planned");
    expect(planned.length).toBeGreaterThan(0);
    for (const entry of planned) {
      let message = "";
      try {
        createWiredBench(entry.id);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, entry.id).toBe(`No adapter wired for bench "${entry.id}": it is planned, and no adapter for it ships in this release, so it cannot run. \`agent-harness bench list\` marks the wired benches.`);
      expect(message.replace("planned", ""), entry.id).not.toMatch(PLANNING);
    }
    expect(() => createWiredBench("no-such-bench")).toThrow('No adapter wired for bench "no-such-bench": no bench has that id.');
  });

  it("every wired bench builds an adapter", () => {
    for (const entry of wiredBenches()) expect(createWiredBench(entry.id).adapter.id).toBe(entry.id);
  });

  it("bench list's note states both counts and what each status does, in neutral words", () => {
    const note = benchListStatusNote();
    const planned = BENCH_REGISTRY.length - wiredBenches().length;
    expect(note).toBe(`\n${wiredBenches().length} wired: \`bench run <id>\` runs them. ${planned} planned: each is listed with its integration note, no adapter for it ships in this release, and \`bench run\` refuses it.\n`);
    expect(note.replaceAll("planned", "")).not.toMatch(PLANNING);
  });
});
