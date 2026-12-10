import { describe, expect, it } from "vitest";

import type { ActionLesson } from "./action-lesson.js";
import { proposeForgeCandidates } from "./forge-candidates.js";

function lesson(key: string, commands: string[]): ActionLesson {
  return { key, title: key, summary: "", commands, tags: [key, "action-lesson"] };
}

describe("forge-candidates — per-agent tool-forging decision layer", () => {
  it("proposes a candidate for a key that recurs with a STABLE approach", () => {
    const lessons = [
      lesson("export-revenue-report", ["psql -c q", "python chart.py"]),
      lesson("export-revenue-report", ["psql -c q", "python chart.py"]),
      lesson("export-revenue-report", ["psql -c q", "python chart.py"])
    ];
    const [candidate] = proposeForgeCandidates(lessons, { minOccurrences: 3 });
    expect(candidate).toBeDefined();
    expect(candidate!.key).toBe("export-revenue-report");
    expect(candidate!.occurrences).toBe(3);
    expect(candidate!.stability).toBe(1);
    expect(candidate!.exemplarCommands).toEqual(["psql -c q", "python chart.py"]);
    expect(candidate!.gap.capability).toBe("agent-forged:export-revenue-report");
    expect(candidate!.gap.taskContext).toMatchObject({ occurrences: 3 });
  });

  it("does NOT propose below the occurrence threshold (a one-off is not worth a tool)", () => {
    const lessons = [lesson("k", ["a"]), lesson("k", ["a"])];
    expect(proposeForgeCandidates(lessons, { minOccurrences: 3 })).toEqual([]);
  });

  it("does NOT propose when the approach is UNSTABLE (solved too many different ways)", () => {
    const lessons = [
      lesson("flaky", ["a"]), lesson("flaky", ["b"]), lesson("flaky", ["c"]), lesson("flaky", ["d"])
    ];
    expect(proposeForgeCandidates(lessons, { minOccurrences: 3, minStability: 0.6 })).toEqual([]);
  });

  it("picks the DOMINANT approach when most runs agree (stability = majority fraction)", () => {
    const lessons = [
      lesson("k", ["x", "y"]), lesson("k", ["x", "y"]), lesson("k", ["x", "y"]), lesson("k", ["z"])
    ];
    const [c] = proposeForgeCandidates(lessons, { minOccurrences: 3, minStability: 0.6 });
    expect(c!.exemplarCommands).toEqual(["x", "y"]);
    expect(c!.stability).toBeCloseTo(0.75);
  });

  it("ranks candidates most-recurring first (deterministic)", () => {
    const lessons = [
      ...Array.from({ length: 5 }, () => lesson("big", ["a"])),
      ...Array.from({ length: 3 }, () => lesson("small", ["b"]))
    ];
    const out = proposeForgeCandidates(lessons, { minOccurrences: 3 });
    expect(out.map((c) => c.key)).toEqual(["big", "small"]);
  });
});
