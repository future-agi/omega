// One duration format: the step page, the map, the story and Runs say the same figure the same way ("0.0 s", "0.7 s",
// "1.2 s"), and a turn's group line says the time it ran, with the time a person took as a note of its own beside it.
import { describe, expect, it } from "vitest";
import type { TurnTotals } from "../run/run-totals.js";
import { seconds as mapSeconds } from "../graph/node-times.js";
import { stepDuration } from "../node-panel/node-record.js";
import { formatDuration } from "../state/lifecycle.js";
import { seconds } from "./run-line.js";
import { groupLine, groupWait } from "./StepsGroup.js";
import type { StepRow } from "./step-rows.js";

const T0 = Date.parse("2026-11-26T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

describe("one duration format", () => {
  it("says a 7 ms step as the map does on the step page", () => {
    expect(stepDuration({ startedAt: at(0), endedAt: at(7) })).toBe(mapSeconds(7));
    expect(stepDuration({ startedAt: at(0), endedAt: at(7) })).toBe("0.0 s");
  });

  it("says a 678 ms run in Runs as the map and the story do", () => {
    expect(formatDuration(678)).toBe(seconds(678));
    expect(formatDuration(678)).toBe("0.7 s");
    expect(formatDuration(undefined)).toBe("");
  });

  it("says times over a second the same way on the step page, Runs and the map", () => {
    expect(stepDuration({ startedAt: at(0), endedAt: at(1_234) })).toBe("1.2 s");
    expect(formatDuration(1_234)).toBe("1.2 s");
    expect(mapSeconds(1_234)).toBe("1.2 s");
  });
});

describe("a turn's group line and its wait", () => {
  const rows = [{ key: "a", kind: "step", nodeId: "a", occurrence: 1, status: "done" }] as unknown as StepRow[];
  const totals = { agentMs: 100, idleMs: 0, humanWaitMs: 17_600 } as unknown as TurnTotals;

  it("says the run time alone in the line", () => {
    expect(groupLine("Support", rows, totals, false)).toBe("Support worked on it · 1 step · 0.1 s");
  });

  it("says the time waiting for you as a separate note", () => {
    expect(groupWait(totals, false)).toBe("17.6 s waiting for you");
    expect(groupWait({ ...totals, humanWaitMs: 0 } as TurnTotals, false)).toBeUndefined();
    expect(groupWait(totals, true)).toBeUndefined();
    expect(groupWait(undefined, false)).toBeUndefined();
  });
});
