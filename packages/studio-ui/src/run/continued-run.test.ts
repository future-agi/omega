import { describe, expect, it } from "vitest";
import { continuedRun, runFromView } from "./run-model.js";
import { checkpoint, runView, step } from "../graph/map-test-runs.js";

const steps = [step("input", "input", 0, "hi")];
const cps = [checkpoint(0, ["input"], [], ["route"])];

describe("a paused fork's node statuses", () => {
  it("shows the node its last saved point is about to run when the pause names none", () => {
    const view = runView("paused", steps, cps, { pause: { nextNodeIds: [], before: [], after: [] } } as never);
    expect(runFromView(view).nodes["route"]).toBe("paused");
  });
});

describe("Continue on a paused run", () => {
  it("reads running at once, never the paused status it left", () => {
    const paused = runFromView(runView("paused", steps, cps));
    const next = continuedRun(paused);
    expect(next.status).toBe("running");
    expect(next.nodes["route"]).toBe("running");
    expect(next.nodes["input"]).toBe("done");
  });
  it("leaves a run that is not stopped as it is", () => {
    const done = runFromView(runView("succeeded", steps, cps));
    expect(continuedRun(done)).toBe(done);
  });
});
