// The header's turn crumb names the turn the story shows: with no run in the address that is the latest turn, even when
// the newest run is a fork of an earlier turn (Turn 1, Turn 2, then a fork of Turn 1 still shows Turn 2).
import { describe, expect, it } from "vitest";
import { turnsOf } from "../story/turn-model.js";
import { crumbTurn } from "./turn-crumb.js";

const runs = [
  { id: "run-1", createdMs: Number.NaN },
  { id: "run-2", createdMs: Number.NaN },
  { id: "run-1b", createdMs: Number.NaN, parentRunId: "run-1", relation: "fork" as const }
];

describe("the header's turn crumb", () => {
  it("names the latest turn when the address has no run, after a fork of an earlier turn", () => {
    expect(crumbTurn(turnsOf(runs), undefined)?.number).toBe(2);
  });
  it("names the turn of the run in the address", () => {
    expect(crumbTurn(turnsOf(runs), "run-1b")?.number).toBe(1);
  });
  it("names no turn while the conversation has one", () => {
    expect(crumbTurn(turnsOf(runs.slice(0, 1)), undefined)).toBeUndefined();
  });
});
