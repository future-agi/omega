import { describe, expect, it } from "vitest";
import {
  gettingStartedChecklist,
  type GettingStartedProgress,
} from "./getting-started-checklist.js";

describe("getting-started checklist", () => {
  it("shows model progress without claiming future work is complete", () => {
    const checklist = gettingStartedChecklist(true);

    expect(checklist.map((item) => item.label)).toEqual([
      "Connect a model",
      "Run work with a team",
      "Finish and review the unit",
      "Keep lessons for the next project",
    ]);
    expect(checklist.map((item) => item.complete)).toEqual([true, false, false, false]);
    expect(checklist.map((item) => item.command)).toEqual([
      "/login",
      "/delegate · /background",
      "/review",
      "/remember",
    ]);
  });

  it("ticks only the rows this chat has done", () => {
    const ticks = (progress: GettingStartedProgress) =>
      gettingStartedChecklist(false, progress).map((item) => item.complete);

    expect(ticks({ team: true })).toEqual([false, true, false, false]);
    expect(ticks({ review: true })).toEqual([false, false, true, false]);
    expect(ticks({ lessons: true })).toEqual([false, false, false, true]);
  });

  it("keeps every item pending when setup has no model", () => {
    expect(gettingStartedChecklist(false).every((item) => !item.complete)).toBe(true);
  });
});
