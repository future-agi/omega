// The Rerun from this step plan under Try this call (the verifier's round-2 finding 3): the step the try is for is said
// to run again with new settings, never "(unchanged)", and every other line is the fork preview's.

import { describe, expect, it } from "vitest";
import type { StudioForkPlan } from "@omega/studio-protocol/client";
import { previewLines } from "../fork/fork-words.js";
import { tryPlanLines } from "./try-plan.js";

const NAMES: Record<string, string> = { writer: "Writer", final: "Answer", numbers: "Numbers researcher", policies: "Policy researcher", input: "Input", notes: "Notes" };
const nameOf = (id: string) => NAMES[id] ?? id;
const text = (lines: ReturnType<typeof tryPlanLines>) => lines.map((line) => line.pieces.map((piece) => piece.text).join(""));

function plan(frontier: string[], wasFrontier = frontier): StudioForkPlan {
  return {
    frontier, wasFrontier, inheritedNodeIds: ["input", "numbers", "policies"], inheritedDecisions: [], droppedDecisions: [], nowUnreachable: [],
    willRun: [...frontier, "final"], drift: { status: "same", nodeIds: [] }
  } as unknown as StudioForkPlan;
}

describe("tryPlanLines", () => {
  it("says the tried step runs again with new settings where the dry run said unchanged; the other lines are the preview's", () => {
    const lines = tryPlanLines(plan(["writer"]), "writer", nameOf);
    expect(text(previewLines(plan(["writer"]), nameOf))[0]).toBe("Next: Writer (unchanged)");
    expect(text(lines)[0]).toBe("Runs again with new settings: Writer");
    expect(lines[0]!.pieces.find((piece) => piece.code === true)).toEqual({ text: "Writer", code: true, strong: true });
    expect(text(lines).slice(1)).toEqual(text(previewLines(plan(["writer"]), nameOf)).slice(1));
    expect(text(lines).join("\n")).not.toContain("unchanged");
    expect(text(lines)).toContain("Reused from this turn: Input, Numbers researcher, Policy researcher");
  });

  it("names a step that runs next beside it, and leaves a plan whose next steps do not include the tried step as it was", () => {
    expect(text(tryPlanLines(plan(["writer", "notes"]), "writer", nameOf))[0]).toBe("Runs again with new settings: Writer. Runs next beside it: Notes");
    expect(tryPlanLines(plan(["notes"]), "writer", nameOf)).toEqual(previewLines(plan(["notes"]), nameOf));
  });
});
